import { createHash, createPublicKey, sign, X509Certificate, type KeyObject } from "node:crypto";
import { bits, ECDSA_SHA256, explicit, extension, oid, seq, set, spki, tlv } from "@yourcanvas/protocol/der";
import { httpsRequest } from "./https.ts";

export const LETS_ENCRYPT = "https://acme-v02.api.letsencrypt.org/directory";

const REQUEST_MS = 20_000;
const MAX_BYTES = 256 * 1024;
const ERROR = "urn:ietf:params:acme:error:";

export class AcmeFailed extends Error {
  readonly type: string | undefined;
  constructor(message: string, type?: string) {
    super(message);
    this.type = type;
  }
}

interface RenewalWindow {
  start: number;
  end: number;
}

export interface Acme {
  certificate(o: { host: string; certificateKey: KeyObject; replaces?: string; setTxt: (value: string) => Promise<void>; clearTxt: () => Promise<void>; signal: AbortSignal }): Promise<string>;
  renewalInfo(cert: X509Certificate, signal: AbortSignal): Promise<RenewalWindow | undefined>;
  revoke(cert: X509Certificate, signal: AbortSignal): Promise<void>;
}

const b64 = (bytes: Buffer | string) => Buffer.from(bytes).toString("base64url");

/** The public key's JWK and its thumbprint (RFC 7638). */
function jwkOf(key: KeyObject): { jwk: Record<string, string>; thumbprint: string } {
  const { crv, x, y } = key.export({ format: "jwk" });
  const jwk = { crv: crv!, kty: "EC", x: x!, y: y! };
  return { jwk, thumbprint: b64(createHash("sha256").update(JSON.stringify(jwk)).digest()) };
}

function csrFor(host: string, key: KeyObject): Buffer {
  const names = extension("2.5.29.17", false, seq(tlv(0x82, Buffer.from(host))));
  const asked = seq(oid("1.2.840.113549.1.9.14"), set(seq(names)));
  const info = seq(tlv(0x02, Buffer.from([0])), seq(), spki(createPublicKey(key)), explicit(0, asked));
  return seq(info, ECDSA_SHA256, bits(sign("sha256", info, { key, dsaEncoding: "der" })));
}

function element(der: Buffer, at: number): { tag: number; start: number; end: number } {
  const tag = der[at]!;
  let length = der[at + 1]!;
  let start = at + 2;
  if (length & 0x80) {
    const n = length & 0x7f;
    if (n < 1 || n > 3) throw new AcmeFailed("The certificate's encoding is not one this host reads.");
    length = 0;
    for (let i = 0; i < n; i++) length = length * 256 + der[start + i]!;
    start += n;
  }
  if (start + length > der.length) throw new AcmeFailed("The certificate's encoding is cut short.");
  return { tag, start, end: start + length };
}

function inside(der: Buffer, outer: { start: number; end: number }) {
  const out = [];
  for (let at = outer.start; at < outer.end;) {
    const e = element(der, at);
    out.push(e);
    at = e.end;
  }
  return out;
}

/** RFC 9773 4.1: the authority key identifier and the serial number's bytes, each base64url, joined by a dot. */
export function ariId(cert: X509Certificate): string | undefined {
  const der = cert.raw;
  const tbs = inside(der, element(der, 0))[0]!;
  const fields = inside(der, tbs);
  const serial = fields[fields[0]!.tag === 0xa0 ? 1 : 0]!;
  const extensions = fields.find((f) => f.tag === 0xa3);
  if (!extensions) return undefined;
  const AKI = oid("2.5.29.35");
  for (const ext of inside(der, inside(der, extensions)[0]!)) {
    const parts = inside(der, ext);
    if (!der.subarray(parts[0]!.start - 2, parts[0]!.end).equals(AKI)) continue;
    const value = parts.at(-1)!;
    const keyId = inside(der, inside(der, value)[0]!).find((p) => p.tag === 0x80);
    if (!keyId) return undefined;
    return `${b64(der.subarray(keyId.start, keyId.end))}.${b64(der.subarray(serial.start, serial.end))}`;
  }
  return undefined;
}

export function acme({ directory, accountKey, ca, pollMs = 1_000, waitMs = 120_000 }: {
  directory: string;
  accountKey: KeyObject;
  ca?: string;
  pollMs?: number;
  waitMs?: number;
}): Acme {
  const { jwk, thumbprint } = jwkOf(accountKey);
  let urls: Record<string, string> | undefined;
  let kid: string | undefined;
  const nonces: string[] = [];

  async function request(url: string, signal: AbortSignal, o: { method?: string; body?: Buffer; accept?: string } = {}) {
    const headers: Record<string, string> = { accept: o.accept ?? "application/json" };
    if (o.body) headers["content-type"] = "application/jose+json";
    let answer;
    try {
      answer = await httpsRequest(new URL(url), { method: o.method ?? "GET", headers, body: o.body, ca, max: MAX_BYTES, signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_MS)]) });
    } catch (error) {
      if (signal.aborted) throw error;
      throw new AcmeFailed(`the certificate authority at ${new URL(url).host} could not be reached`);
    }
    const nonce = answer.headers["replay-nonce"];
    if (typeof nonce === "string" && /^[A-Za-z0-9_-]{1,512}$/.test(nonce)) nonces.push(nonce);
    return answer;
  }

  async function directoryUrls(signal: AbortSignal): Promise<Record<string, string>> {
    if (urls) return urls;
    const answer = await request(directory, signal);
    let body: any;
    try {
      body = JSON.parse(answer.body.toString("utf8"));
    } catch {}
    const need = ["newNonce", "newAccount", "newOrder", "revokeCert"];
    if (answer.status !== 200 || !need.every((k) => typeof body?.[k] === "string")) throw new AcmeFailed(`${directory} is not an ACME directory`);
    urls = body as Record<string, string>;
    return urls;
  }

  async function nonce(signal: AbortSignal): Promise<string> {
    const kept = nonces.pop();
    if (kept) return kept;
    await request((await directoryUrls(signal)).newNonce!, signal, { method: "HEAD" });
    const got = nonces.pop();
    if (!got) throw new AcmeFailed("the certificate authority gave no nonce");
    return got;
  }

  async function post(url: string, payload: unknown, signal: AbortSignal, o: { useJwk?: boolean; accept?: string } = {}) {
    for (let tries = 0; ; tries++) {
      const head = { alg: "ES256", nonce: await nonce(signal), url, ...(o.useJwk ? { jwk } : { kid: kid! }) };
      const protectedPart = b64(JSON.stringify(head));
      const payloadPart = payload === undefined ? "" : b64(JSON.stringify(payload));
      const signature = sign("sha256", Buffer.from(`${protectedPart}.${payloadPart}`), { key: accountKey, dsaEncoding: "ieee-p1363" });
      const body = Buffer.from(JSON.stringify({ protected: protectedPart, payload: payloadPart, signature: b64(signature) }));
      const answer = await request(url, signal, { method: "POST", body, accept: o.accept });
      if (answer.status < 400) return answer;
      const problem = problemOf(answer.body);
      if (problem.type === `${ERROR}badNonce` && tries < 2) continue;
      throw new AcmeFailed(`the certificate authority refused (${answer.status}${problem.type ? ` ${problem.type.replace(ERROR, "")}` : ""})`, problem.type);
    }
  }

  function problemOf(body: Buffer): { type?: string } {
    try {
      const p = JSON.parse(body.toString("utf8"));
      return { type: typeof p?.type === "string" && /^[a-z0-9:.-]{1,100}$/i.test(p.type) ? p.type : undefined };
    } catch {
      return {};
    }
  }

  const json = (answer: { body: Buffer }): any => {
    try {
      return JSON.parse(answer.body.toString("utf8"));
    } catch {
      throw new AcmeFailed("the certificate authority's answer was not JSON");
    }
  };

  async function account(signal: AbortSignal): Promise<void> {
    if (kid) return;
    const answer = await post((await directoryUrls(signal)).newAccount!, { termsOfServiceAgreed: true }, signal, { useJwk: true });
    const location = answer.headers.location;
    if (typeof location !== "string" || !URL.canParse(location)) throw new AcmeFailed("the certificate authority named no account");
    kid = location;
  }

  const pause = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => (clearTimeout(timer), reject(signal.reason)), { once: true });
  });

  async function until(url: string, waiting: string[], end: number, signal: AbortSignal): Promise<any> {
    for (;;) {
      const answer = await post(url, undefined, signal);
      const body = json(answer);
      if (!waiting.includes(body?.status)) return body;
      if (Date.now() > end) throw new AcmeFailed("the certificate authority took too long");
      const after = Number(answer.headers["retry-after"]);
      await pause(Number.isFinite(after) && after > 0 ? Math.min(after * 1000, 10_000) : pollMs, signal);
    }
  }

  async function order(host: string, replaces: string | undefined, signal: AbortSignal) {
    const identifiers = [{ type: "dns", value: host }];
    try {
      return await post(urls!.newOrder!, { identifiers, ...(replaces ? { replaces } : {}) }, signal);
    } catch (error) {
      if (replaces && error instanceof AcmeFailed && error.type === `${ERROR}alreadyReplaced`) return post(urls!.newOrder!, { identifiers }, signal);
      throw error;
    }
  }

  return {
    async certificate({ host, certificateKey, replaces, setTxt, clearTxt, signal }) {
      const end = Date.now() + waitMs;
      await directoryUrls(signal);
      await account(signal);
      const made = await order(host, replaces, signal);
      const orderUrl = made.headers.location;
      let body = json(made);
      if (typeof orderUrl !== "string" || !Array.isArray(body?.authorizations) || typeof body?.finalize !== "string") throw new AcmeFailed("the certificate authority's order was not as RFC 8555 has it");
      for (const url of body.authorizations as unknown[]) {
        if (typeof url !== "string") throw new AcmeFailed("the certificate authority's order was not as RFC 8555 has it");
        const authz = json(await post(url, undefined, signal));
        if (authz?.status === "valid") continue;
        const challenge = Array.isArray(authz?.challenges) ? authz.challenges.find((c: any) => c?.type === "dns-01") : undefined;
        if (authz?.status !== "pending" || typeof challenge?.url !== "string" || typeof challenge?.token !== "string" || !/^[A-Za-z0-9_-]{16,256}$/.test(challenge.token)) {
          throw new AcmeFailed(`the certificate authority gave no DNS challenge for ${host}`);
        }
        const value = b64(createHash("sha256").update(`${challenge.token}.${thumbprint}`).digest());
        try {
          await setTxt(value);
          await post(challenge.url, {}, signal);
          const done = await until(url, ["pending", "processing"], end, signal);
          if (done?.status !== "valid") {
            const why = done?.challenges?.find((c: any) => c?.type === "dns-01")?.error;
            const type = typeof why?.type === "string" && /^[a-z0-9:.-]{1,100}$/i.test(why.type) ? why.type : undefined;
            throw new AcmeFailed(`the certificate authority did not find the DNS challenge for ${host}${type ? ` (${type.replace(ERROR, "")})` : ""}`, type);
          }
        } finally {
          await clearTxt().catch(() => {});
        }
      }
      // Every authorization valid: the order turns ready, maybe a moment later, and only then takes the request.
      body = await until(orderUrl, ["pending"], end, signal);
      if (body?.status !== "ready") throw new AcmeFailed(`the certificate authority's order for ${host} is ${String(body?.status).slice(0, 20)}, not ready`);
      body = json(await post(body.finalize, { csr: b64(csrFor(host, certificateKey)) }, signal));
      if (body?.status !== "valid") body = await until(orderUrl, ["pending", "ready", "processing"], end, signal);
      if (body?.status !== "valid" || typeof body?.certificate !== "string") throw new AcmeFailed(`the certificate authority did not issue the certificate for ${host} (the order is ${String(body?.status).slice(0, 20)})`);
      const chain = (await post(body.certificate, undefined, signal, { accept: "application/pem-certificate-chain" })).body.toString("utf8");
      if (!chain.includes("-----BEGIN CERTIFICATE-----")) throw new AcmeFailed("the certificate authority's certificate was not PEM");
      return chain;
    },

    async renewalInfo(cert, signal) {
      const id = ariId(cert);
      const base = (await directoryUrls(signal)).renewalInfo;
      if (!id || typeof base !== "string") return undefined;
      const answer = await request(`${base.replace(/\/$/, "")}/${id}`, signal);
      if (answer.status !== 200) return undefined;
      const window = json(answer)?.suggestedWindow;
      const start = Date.parse(window?.start);
      const end = Date.parse(window?.end);
      return Number.isFinite(start) && Number.isFinite(end) && end >= start ? { start, end } : undefined;
    },

    async revoke(cert, signal) {
      await account(signal);
      try {
        await post(urls!.revokeCert!, { certificate: b64(cert.raw) }, signal);
      } catch (error) {
        if (error instanceof AcmeFailed && error.type === `${ERROR}alreadyRevoked`) return;
        throw error;
      }
    },
  };
}
