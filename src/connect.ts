import type { Coded } from "@yourcanvas/protocol/codes";
import {
  challengeClearedProofBytes, challengeSetProofBytes, connectNameIn, DATA_ALPN, encodeDataLine, encodeHomeMessage, FrameReader, isConnectName, isToken, nameFreedProofBytes, nameGivenProofBytes,
  PING_INTERVAL_MS, PING_TIMEOUT_MS, readPhoneLine, readRelayMessage, ticketClaims, ticketProofBytes, tunnelGreetingBytes, TUNNEL_ALPN,
  TUNNEL_EXPORTER_BYTES, TUNNEL_EXPORTER_LABEL, WAITING_AT_MOST, WAITING_MS, type RelayMessage, type TicketClaims,
} from "@yourcanvas/protocol/connect";
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, X509Certificate, type KeyObject } from "node:crypto";
import { UNREACHABLE } from "./account.ts";
import { acme, AcmeFailed, ariId, type Acme } from "./acme.ts";
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import net from "node:net";
import tls from "node:tls";
import { setTimeout as sleep } from "node:timers/promises";
import { homePaths } from "./home.ts";
import { httpsRequest } from "./https.ts";
import type { Wait } from "./kept.ts";
import { writeWhole } from "@yourcanvas/protocol/sealed";
import { day, Refused } from "./signing.ts";

const FORMAT = 1;
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_ANSWER_BYTES = 64 * 1024;
const HANDSHAKE_MS = 10_000;
const CHALLENGE_TIMEOUT_MS = 90_000;
const REVOKE_MS = 30_000;
/** Let's Encrypt allows five failures an hour. */
const TRIES = 3;
const SHORT_LIVED_MS = 1_000;

const RELAY_UNREACHABLE: Coded = { code: "connect relay unreachable" };

class ServiceRefused extends Error {
  readonly coded: Coded;
  constructor(coded: Coded) {
    super(coded.code);
    this.coded = coded;
  }
}

export interface ConnectView {
  state: "off" | "setting up" | "on";
  address: string | null;
  certificateEnds: string | null;
  reason: Coded | null;
}

export interface ConnectSide {
  hostname: string;
  host: string;
  cert: string;
  key: string;
}

type HandOver = (socket: net.Socket, phone: string) => void;

export interface ConnectTiming {
  pauseMs: [number, number];
  livedMs: number;
  offMs: number;
  tickMs: number;
  wakeMs: number;
  pingMs: number;
  pongMs: number;
  waitingMs: number;
  certificateMs: number;
  ariMs: number;
  retryMs: number;
  hourMs: number;
  acmePollMs: number;
}

const TIMING: ConnectTiming = {
  pauseMs: [1_000, 60_000], livedMs: 60_000, offMs: 15 * 60_000, tickMs: 5_000, wakeMs: 20_000,
  pingMs: PING_INTERVAL_MS, pongMs: PING_TIMEOUT_MS, waitingMs: WAITING_MS + 5_000, certificateMs: 60_000,
  ariMs: 12 * 3_600_000, retryMs: 10 * 60_000, hourMs: 3_600_000, acmePollMs: 1_000,
};

export interface Connect {
  view(): ConnectView;
  on(where: string): Promise<ConnectView>;
  off(where: string): Promise<ConnectView>;
  shown(): { address: string; keys: string[] } | null;
  side(): ConnectSide | undefined;
  start(handOver: HandOver): void;
  stop(): void;
}

export const keyHash = (key: KeyObject) => createHash("sha256").update(key.export({ type: "spki", format: "der" })).digest("hex");

interface Kept {
  name: string;
  address: string;
  acmeKey: KeyObject;
}

function readKept(file: string): Kept | undefined {
  if (!existsSync(file)) return undefined;
  let kept: Record<string, unknown> | undefined;
  let acmeKey: KeyObject | undefined;
  try {
    kept = JSON.parse(readFileSync(file, "utf8"));
    acmeKey = createPrivateKey({ key: kept!.acmeKey as any, format: "jwk" });
  } catch {}
  const name = kept?.name;
  const address = kept?.address;
  if (kept?.format !== FORMAT || !isConnectName(name) || !isConnectAddress(address, name) || acmeKey?.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
    throw new Error(`${file} is not as the supervisor writes it. Remove it and turn Connect on again.`);
  }
  return { name, address, acmeKey };
}

function isConnectAddress(address: unknown, name: string): address is string {
  if (typeof address !== "string" || !URL.canParse(address)) return false;
  const url = new URL(address);
  return url.protocol === "https:" && url.origin === address && connectNameIn(url.host) === name;
}

function connectKey(file: string, make: boolean): KeyObject | undefined {
  if (existsSync(file)) {
    const kept = JSON.parse(readFileSync(file, "utf8"));
    if (kept?.format !== FORMAT) throw new Error(`${file} is not as the supervisor writes it.`);
    return createPrivateKey({ key: kept.privateKey, format: "jwk" });
  }
  if (!make) return undefined;
  const { privateKey } = generateKeyPairSync("ed25519");
  writeWhole(file, `${JSON.stringify({ format: FORMAT, privateKey: privateKey.export({ format: "jwk" }) })}\n`);
  return privateKey;
}

const unrefWait: Wait = (ms, signal) => sleep(ms, undefined, { signal, ref: false });

export function connect({ home, account, acme: authority, log, ca, timing: given = {}, now = Date.now, wait = unrefWait }: {
  home: string;
  account: { address: string; token: () => string | undefined };
  acme: { directory: string; ca?: string };
  log: (line: string) => void;
  ca?: string;
  timing?: Partial<ConnectTiming>;
  now?: () => number;
  wait?: Wait;
}): Connect {
  const timing = { ...TIMING, ...given };
  const paths = homePaths(home);
  const origin = new URL(account.address).origin;
  let kept = readKept(paths.connect);
  let key = kept ? connectKey(paths.connectKey, false) : undefined;
  if (kept && !key) throw new Error(`${paths.connect} names a Connect home, but ${paths.connectKey} is gone. Remove ${paths.connect} and turn Connect on again.`);
  let offset = 0;
  let reason: Coded | null = null;
  let changing = false;
  let handOver: HandOver | undefined;

  const publicKey = () => createPublicKey(key!).export({ format: "jwk" }).x!;
  const proof = (bytes: Uint8Array) => sign(null, bytes, key!).toString("base64url");

  async function call(method: string, route: string, body: Record<string, unknown>, bearer?: string, timeoutMs = REQUEST_TIMEOUT_MS): Promise<{ status: number; body: any } | undefined> {
    const headers: Record<string, string> = { accept: "application/json", "content-type": "application/json" };
    if (bearer) headers.authorization = `Bearer ${bearer}`;
    try {
      const answer = await httpsRequest(new URL(route, origin), { method, headers, body: Buffer.from(JSON.stringify(body)), ca, max: MAX_ANSWER_BYTES, signal: AbortSignal.timeout(timeoutMs) });
      let parsed: unknown;
      try {
        parsed = answer.body.length ? JSON.parse(answer.body.toString("utf8")) : undefined;
      } catch {}
      return { status: answer.status, body: parsed };
    } catch {
      return undefined;
    }
  }

  async function signedCall(method: string, route: string, make: (at: number) => { fields: Record<string, unknown>; bytes: Uint8Array }, bearer?: string, timeoutMs?: number) {
    for (let tries = 0; ; tries++) {
      const at = now() + offset;
      const { fields, bytes } = make(at);
      const answer = await call(method, route, { ...fields, at, proof: proof(bytes) }, bearer, timeoutMs);
      const said = answer?.body?.now;
      if (tries === 0 && answer?.status === 400 && answer.body?.code === "connect clock differs" && Number.isSafeInteger(said)) {
        offset = said - now();
        log("The account service's clock differs from this host's: Connect goes by the service's time.");
        continue;
      }
      return answer;
    }
  }

  let certificate: { side: ConnectSide; x509: X509Certificate; starts: number; ends: string; hash: string; id: string | undefined } | undefined;
  let stamp = "";
  const stampOf = () => [paths.connectCertificate, paths.connectCertificateKey].map((file) => {
    try {
      const s = statSync(file);
      return `${s.ino}:${s.size}:${s.mtimeMs}`;
    } catch {
      return "none";
    }
  }).join(" ");

  function usable(cert: string, pem: string, hostname: string): X509Certificate {
    const x509 = new X509Certificate(cert);
    if (!createPublicKey(createPrivateKey(pem)).equals(x509.publicKey)) throw new Error("its key does not belong to it");
    if (!x509.checkHost(hostname)) throw new Error(`it is not for ${hostname}`);
    return x509;
  }

  function readCertificate(): void {
    const seen = stampOf();
    if (seen === stamp) return;
    stamp = seen;
    if (!kept || seen.includes("none")) return;
    const url = new URL(kept.address);
    try {
      const cert = readFileSync(paths.connectCertificate, "utf8");
      const pem = readFileSync(paths.connectCertificateKey, "utf8");
      const x509 = usable(cert, pem, url.hostname);
      const had = certificate;
      let id: string | undefined;
      try {
        id = ariId(x509);
      } catch {}
      certificate = {
        side: { hostname: url.hostname, host: url.host, cert, key: pem }, x509, starts: Date.parse(x509.validFrom),
        ends: new Date(x509.validTo).toISOString(), hash: keyHash(x509.publicKey), id,
      };
      log(`The Connect certificate ${had ? "changed" : "is in place"}: it ends on ${day(certificate.ends)}.`);
      startTunnel();
    } catch (error) {
      log(`The Connect certificate's files cannot be used${certificate ? ", so the door keeps the one it had" : ""}: ${error instanceof Error ? error.message : String(error)}.`);
    }
  }

  let authorityClient: Acme | undefined;
  const client = () => (authorityClient ??= acme({ directory: authority.directory, accountKey: kept!.acmeKey, ca: authority.ca, pollMs: timing.acmePollMs }));
  let run: AbortController | undefined;
  let nextTry = 0;
  let failures = 0;
  let renewal: { id: string | undefined; asked: number; at: number | undefined } | undefined;
  let certificateReason: Coded | null = null;

  function pinnedCertificateKey(): KeyObject {
    if (existsSync(paths.connectCertificateKey)) return createPrivateKey(readFileSync(paths.connectCertificateKey, "utf8"));
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    writeWhole(paths.connectCertificateKey, privateKey.export({ type: "pkcs8", format: "pem" }) as string);
    return privateKey;
  }

  async function challenge(name: string, value: string | undefined): Promise<void> {
    if (!key) return;
    const route = `/api/connect/homes/${name}/challenge`;
    const answer = value === undefined
      ? await signedCall("DELETE", route, (at) => ({ fields: {}, bytes: challengeClearedProofBytes(name, at) }))
      : await signedCall("PUT", route, (at) => ({ fields: { value }, bytes: challengeSetProofBytes(name, at, value) }), undefined, CHALLENGE_TIMEOUT_MS);
    if (answer?.status === 204) return;
    const known = ["connect off", "connect name gone", "connect proof refused", "connect challenge too often", "connect clock differs"];
    throw new ServiceRefused(!answer ? UNREACHABLE : known.includes(answer.body?.code) ? { code: answer.body.code } as Coded : { code: "account service error", status: answer.status });
  }

  const dueAt = (c: NonNullable<typeof certificate>) => {
    const at = renewal?.id === c.id ? renewal?.at : undefined;
    return at ?? c.starts + ((Date.parse(c.ends) - c.starts) * 2) / 3;
  };

  async function certificateLook(): Promise<void> {
    readCertificate();
    if (!kept || run || now() < nextTry) return;
    const step = new AbortController();
    run = step;
    try {
      const c = certificate;
      if (c && c.id && (renewal?.id !== c.id || now() - renewal.asked >= timing.ariMs)) {
        let window;
        try {
          window = await client().renewalInfo(c.x509, step.signal);
        } catch {}
        if (step.signal.aborted) return;
        // A time in the window, by chance, so not every home asks at once (RFC 9773 4.2).
        renewal = { id: c.id, asked: now(), at: window ? window.start + Math.random() * (window.end - window.start) : undefined };
      }
      if (c && now() < dueAt(c)) return;
      await obtain(step.signal, c);
    } finally {
      if (run === step) run = undefined;
    }
  }

  async function obtain(signal: AbortSignal, had: typeof certificate): Promise<void> {
    const { name, address } = kept!;
    const hostname = new URL(address).hostname;
    try {
      const certificateKeyNow = pinnedCertificateKey();
      const chain = await client().certificate({
        host: hostname, certificateKey: certificateKeyNow, replaces: had?.id, signal,
        setTxt: (value) => challenge(name, value), clearTxt: () => challenge(name, undefined),
      });
      if (signal.aborted) return;
      usable(chain, certificateKeyNow.export({ type: "pkcs8", format: "pem" }) as string, hostname);
      writeWhole(paths.connectCertificate, chain);
      failures = 0;
      nextTry = 0;
      certificateReason = null;
      log(had ? "The Connect certificate was renewed by ACME, with the same key." : "Connect got its certificate by ACME.");
      readCertificate();
    } catch (error) {
      if (signal.aborted) return;
      const code = error instanceof ServiceRefused ? error.coded : undefined;
      const why = error instanceof ServiceRefused ? `the account service did not set the challenge (${code!.code})` : error instanceof AcmeFailed ? error.message : `the certificate is not usable: ${error instanceof Error ? error.message : String(error)}`;
      failures++;
      const wait = code?.code === "connect name gone" ? Infinity : failures >= TRIES ? timing.hourMs : timing.retryMs;
      if (failures >= TRIES) failures = 0;
      nextTry = now() + wait;
      const again = wait === Infinity ? "it is not tried again until Connect is turned off and on" : `it is tried again in ${Math.round(wait / 60_000)} minutes`;
      if (had) {
        certificateReason = { code: "connect certificate not renewed" };
        log(`The Connect certificate was not renewed (connect certificate not renewed): ${why}. The door keeps the one it has, which ends on ${day(had.ends)}; ${again}.`);
      } else {
        certificateReason = code ?? null;
        log(`Connect has no certificate yet, so it stays at setting up: ${why}; ${again}.`);
      }
    }
  }

  const certificateLooks = setInterval(() => void certificateLook(), timing.certificateMs);
  certificateLooks.unref();

  let running = false;
  let generation = 0;
  let pauses = 0;
  let pausing: AbortController | undefined;
  let control: tls.TLSSocket | undefined;
  let failing = false;
  const waiting = new Set<net.Socket>();

  function startTunnel(): void {
    if (running || !kept || !certificate || !handOver) return;
    running = true;
    pauses = 0;
    void dial();
  }

  function stopTunnel(): void {
    running = false;
    generation++;
    pausing?.abort();
    control?.destroy();
    control = undefined;
    for (const s of waiting) s.destroy();
    waiting.clear();
  }

  const pause = () => {
    const [first, longest] = timing.pauseMs;
    return Math.min(longest, first * 2 ** pauses++) * (0.8 + 0.4 * Math.random());
  };
  function later(ms: number): void {
    pausing?.abort();
    const step = (pausing = new AbortController());
    wait(ms, step.signal).then(() => {
      if (!step.signal.aborted) void dial();
    }, () => {});
  }

  let lastTick = now();
  let woke = false;
  const ticker = setInterval(() => {
    const t = now();
    const slept = t - lastTick > timing.wakeMs;
    lastTick = t;
    if (!slept || !running) return;
    pauses = 0;
    if (control) {
      woke = true;
      control.destroy();
    } else later(0);
  }, timing.tickMs);
  ticker.unref();

  interface Ticket { ticket: string; claims: TicketClaims; relay: { host: string; port: number; keys: string[] } }

  async function askTicket(name: string): Promise<Ticket | Coded> {
    const answer = await signedCall("POST", "/api/connect/ticket", (at) => ({ fields: { name }, bytes: ticketProofBytes(name, at) }));
    if (!answer) return UNREACHABLE;
    const { status, body } = answer;
    if (status === 403 && ["connect off", "connect name gone", "connect proof refused"].includes(body?.code)) return { code: body.code } as Coded;
    if (status !== 200) return { code: "account service error", status };
    const relay = body?.relay;
    let claims: TicketClaims | undefined;
    try {
      claims = ticketClaims(JSON.parse(Buffer.from(String(body?.ticket).split(".")[1] ?? "", "base64url").toString("utf8")));
    } catch {}
    const good = typeof body?.ticket === "string" && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(body.ticket) && claims?.sub === name && claims.cnf === publicKey()
      && typeof relay?.host === "string" && /^[a-z0-9.-]{1,253}$/i.test(relay.host) && Number.isInteger(relay?.port) && relay.port > 0 && relay.port < 65536
      && Array.isArray(relay?.keys) && relay.keys.length > 0 && relay.keys.length <= 8 && relay.keys.every((k: unknown) => typeof k === "string" && /^[0-9a-f]{64}$/.test(k));
    if (!good) return { code: "account service error" };
    return { ticket: body.ticket, claims: claims!, relay: { host: relay.host, port: relay.port, keys: [...relay.keys] } };
  }

  function notOpen(why: Coded, line: string): void {
    if (!failing || reason?.code !== why.code) log(line);
    failing = true;
    reason = why;
  }

  async function dial(): Promise<void> {
    const g = ++generation;
    if (!running || !kept) return;
    const got = await askTicket(kept.name);
    if (g !== generation || !running) return;
    if ("code" in got) {
      if (got.code === "connect name gone") {
        running = false;
        reason = got;
        return log(`The account service no longer knows the name of this home (${kept.name}): Connect stopped. Turn Connect off and on again to set it up anew.`);
      }
      if (got.code === "connect off") {
        notOpen(got, `The account service has Connect off for this host's account: the tunnel stays closed, and a ticket is asked for every ${Math.round(timing.offMs / 60_000)} minutes.`);
        return later(timing.offMs);
      }
      notOpen(got, `No ticket for the tunnel from the account service (${got.code}): it is asked again ever more slowly.`);
      return later(pause());
    }
    openControl(got, g);
  }

  function dialRelay(relay: Ticket["relay"], alpn: string, pinned: () => void, refused: () => void = () => {}): tls.TLSSocket {
    const sock = tls.connect({
      host: relay.host, port: relay.port, servername: net.isIP(relay.host) ? undefined : relay.host,
      ALPNProtocols: [alpn], minVersion: "TLSv1.3",
      rejectUnauthorized: false,
    });
    sock.once("secureConnect", () => {
      const peer = sock.getPeerX509Certificate();
      if (peer !== undefined && relay.keys.includes(keyHash(peer.publicKey)) && sock.alpnProtocol === alpn) return pinned();
      refused();
      sock.destroy();
    });
    return sock;
  }

  function openControl(first: Ticket, g: number): void {
    const { relay } = first;
    const sock = dialRelay(relay, TUNNEL_ALPN, () => {
      clearTimeout(handshake);
      // No context: in TLS 1.3 an absent context and an empty one give the same bytes.
      exporter = sock.exportKeyingMaterial(TUNNEL_EXPORTER_BYTES, TUNNEL_EXPORTER_LABEL, Buffer.alloc(0));
      greeting(first.ticket);
    }, () => {
      clearTimeout(handshake);
      notOpen(RELAY_UNREACHABLE, `The relay at ${relay.host}:${relay.port} is not the one the account service named: nothing was sent to it.`);
    });
    control = sock;
    sock.setKeepAlive(true, 30_000);
    const handshake = setTimeout(() => sock.destroy(), HANDSHAKE_MS);
    const reader = new FrameReader();
    let greeted = false;
    let openedAt = 0;
    let exporter: Buffer | undefined;
    let ping: NodeJS.Timeout | undefined;
    let pong: NodeJS.Timeout | undefined;
    let renew: NodeJS.Timeout | undefined;
    let bye: string | undefined;
    const send = (m: Parameters<typeof encodeHomeMessage>[0]) => {
      if (!sock.destroyed) sock.write(encodeHomeMessage(m));
    };
    const greeting = (ticket: string) => send({ type: "ticket", ticket, proof: proof(tunnelGreetingBytes(exporter!)) });

    function renewIn(claims: TicketClaims, after = ((claims.exp - claims.iat) * 1000 * 2) / 3): void {
      const life = (claims.exp - claims.iat) * 1000;
      renew = setTimeout(async () => {
        const got = await askTicket(kept!.name);
        if (sock.destroyed || control !== sock) return;
        if ("code" in got) {
          log(`No new ticket for the tunnel (${got.code}): it ends with the one it has, unless one comes in time.`);
          if (got.code === "connect off" || got.code === "connect name gone") reason = got;
          else if (claims.exp * 1000 - (now() + offset) > life / 6) renewIn(claims, life / 12);
          return;
        }
        greeting(got.ticket);
        renewIn(got.claims);
      }, after);
      renew.unref();
    }

    const more = (count: number) => {
      const n = Math.min(count, WAITING_AT_MOST - waiting.size);
      if (greeted && n > 0) send({ type: "more", count: n });
    };

    function onMessage(m: RelayMessage): void {
      switch (m.type) {
        case "ok":
          if (greeted) return;
          greeted = true;
          openedAt = now();
          failing = false;
          reason = null;
          log("The tunnel to the relay is open: this home is reachable through Connect.");
          for (const token of m.tokens.slice(0, WAITING_AT_MOST - waiting.size)) dialData(relay, token, true);
          more(WAITING_AT_MOST - waiting.size);
          ping = setInterval(() => {
            send({ type: "ping" });
            pong ??= setTimeout(() => sock.destroy(), timing.pongMs);
          }, timing.pingMs);
          renewIn(first.claims);
          return;
        case "refused":
          if (!greeted) notOpen({ code: m.code }, `The relay refused the tunnel (${m.code}): it is dialled again ever more slowly.`);
          else log(`The relay refused the new ticket (${m.code}): the tunnel ends with the one it has.`);
          return;
        case "tokens":
          if (!greeted) return;
          for (const token of m.tokens.slice(0, WAITING_AT_MOST - waiting.size)) dialData(relay, token, true);
          return;
        case "want":
          if (!greeted) return;
          return dialData(relay, m.token, false);
        case "bye":
          bye = m.code;
          if (m.code === "replaced") log("The relay replaced this tunnel with a newer one for the same name: another host may hold this home's Connect key. It is dialled again.");
          else log("The tunnel's ticket ended at the relay: it is dialled again with a new one.");
          return;
        case "ping":
          return send({ type: "pong" });
        case "pong":
          clearTimeout(pong);
          pong = undefined;
      }
    }

    sock.on("data", (chunk: Buffer) => {
      try {
        for (const frame of reader.push(chunk)) onMessage(readRelayMessage(frame));
      } catch {
        sock.destroy();
      }
    });
    sock.on("error", () => {});
    sock.on("close", () => {
      clearTimeout(handshake);
      clearInterval(ping);
      clearTimeout(pong);
      clearTimeout(renew);
      if (control === sock) control = undefined;
      for (const s of waiting) s.destroy();
      waiting.clear();
      if (g !== generation || !running) return;
      if (greeted) {
        if (now() - openedAt >= timing.livedMs) pauses = 0;
        reason = bye ? { code: bye } as Coded : RELAY_UNREACHABLE;
        failing = true;
        if (!bye) log("The tunnel to the relay was lost: it is dialled again.");
      } else if (!failing || reason === null) notOpen(RELAY_UNREACHABLE, `The relay at ${relay.host}:${relay.port} cannot be reached: it is dialled again ever more slowly.`);
      const at = woke ? 0 : pause();
      woke = false;
      later(at);
    });

    function dialData(to: Ticket["relay"], token: string, counted: boolean): void {
      if (!isToken(token) || !handOver) return;
      const s = dialRelay(to, DATA_ALPN, () => {
        s.write(encodeDataLine(token));
        s.on("readable", onReadable);
      });
      const born = now();
      if (counted) waiting.add(s);
      s.setKeepAlive(true, 30_000);
      s.on("error", () => {});
      const limit = setTimeout(() => s.destroy(), timing.waitingMs);
      let handed = false;
      let head = Buffer.alloc(0);
      // Read with read() in 'readable', never 'data': nothing past the relay's line is taken, and that rest goes back.
      const onReadable = () => {
        let chunk: Buffer | null;
        while ((chunk = s.read()) !== null) {
          head = Buffer.concat([head, chunk]);
          let line;
          try {
            line = readPhoneLine(head);
          } catch {
            return void s.destroy();
          }
          if (!line) continue;
          s.off("readable", onReadable);
          clearTimeout(limit);
          handed = true;
          if (waiting.delete(s)) more(1);
          const rest = head.subarray(line.size);
          if (rest.length) s.unshift(rest);
          handOver!(s, line.address);
          return;
        }
      };
      s.on("close", () => {
        clearTimeout(limit);
        if (handed || !waiting.delete(s)) return;
        if (now() - born < SHORT_LIVED_MS) setTimeout(() => control === sock && more(1), SHORT_LIVED_MS).unref();
        else more(1);
      });
    }
  }

  function view(): ConnectView {
    if (!kept) return { state: "off", address: null, certificateEnds: null, reason: null };
    if (!certificate) return { state: "setting up", address: kept.address, certificateEnds: null, reason: certificateReason ?? reason };
    const expired = Date.parse(certificate.ends) <= now();
    return { state: "on", address: kept.address, certificateEnds: certificate.ends, reason: expired ? { code: "connect certificate not renewed" } : certificateReason ?? reason };
  }

  async function oneChange(work: () => Promise<void>): Promise<ConnectView> {
    if (changing) throw new Refused(409, "Connect is being changed on this host already. Try again in a moment.");
    changing = true;
    try {
      await work();
    } finally {
      changing = false;
    }
    return view();
  }

  function refusal(answer: { status: number; body: any } | undefined, what: string): Refused {
    if (!answer) return new Refused(502, `The account service could not be reached, so ${what}. Try again.`, UNREACHABLE);
    const known = ["connect off", "connect busy", "connect homes at most", "connect proof refused", "connect clock differs"];
    if (answer.status === 401) return new Refused(409, `The account service no longer knows this host's sign-in, so ${what}. Sign in again.`, { code: "account gone" });
    if (known.includes(answer.body?.code)) return new Refused(409, `The account service refused (${answer.body.code}), so ${what}.`, { ...answer.body } as Coded);
    return new Refused(502, `The account service answered ${answer.status}, so ${what}. Try again.`, { code: "account service error", status: answer.status });
  }

  return {
    view,
    on: (where) => oneChange(async () => {
      if (!kept) {
        const token = account.token();
        if (!token) throw new Refused(409, "This host is not signed in to a Your Canvas account: sign it in first, Connect needs it.", { code: "account not signed in" });
        key = connectKey(paths.connectKey, true);
        const pub = publicKey();
        const answer = await signedCall("POST", "/api/connect/homes", (at) => ({ fields: { key: pub }, bytes: nameGivenProofBytes(pub, at) }), token);
        if (answer?.status !== 200) throw refusal(answer, "Connect stays off");
        const { name, address } = answer.body ?? {};
        if (!isConnectName(name) || !isConnectAddress(address, name)) throw new Refused(502, "The account service's answer was not as the contract says, so Connect stays off.", { code: "account service error" });
        const { privateKey: acmeKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
        writeWhole(paths.connect, `${JSON.stringify({ format: FORMAT, name, address, acmeKey: acmeKey.export({ format: "jwk" }) })}\n`);
        kept = { name, address, acmeKey };
        log(`Connect was turned on ${where}: this home's address on Connect is ${address}.`);
      }
      stamp = "";
      nextTry = 0;
      void certificateLook();
      startTunnel();
    }),
    off: (where) => oneChange(async () => {
      if (!kept) return;
      const { name } = kept;
      const answer = await signedCall("DELETE", `/api/connect/homes/${name}`, (at) => ({ fields: {}, bytes: nameFreedProofBytes(name, at) }));
      if (!(answer?.status === 204 || (answer?.status === 403 && answer.body?.code === "connect name gone"))) throw refusal(answer, "Connect stays on");
      stopTunnel();
      run?.abort();
      const held = new AbortController();
      held.abort();
      run = held;
      if (certificate) {
        try {
          await client().revoke(certificate.x509, AbortSignal.timeout(REVOKE_MS));
          log(`The Connect certificate for ${name} was revoked.`);
        } catch (error) {
          log(`The Connect certificate for ${name} could not be revoked (${error instanceof Error ? error.message : String(error)}): it runs out by itself, and the name points at nothing of this home.`);
        }
      }
      for (const file of [paths.connect, paths.connectKey, paths.connectCertificate, paths.connectCertificateKey]) rmSync(file, { force: true });
      kept = undefined;
      key = undefined;
      certificate = undefined;
      authorityClient = undefined;
      run = undefined;
      renewal = undefined;
      certificateReason = null;
      failures = 0;
      nextTry = 0;
      stamp = "";
      reason = null;
      failing = false;
      log(`Connect was turned off ${where}: the name ${name} is freed, and Connect's files are removed.`);
    }),
    shown: () => (kept && certificate ? { address: kept.address, keys: [certificate.hash] } : null),
    side: () => certificate?.side,
    start(given) {
      handOver = given;
      void certificateLook();
      startTunnel();
    },
    stop() {
      clearInterval(ticker);
      clearInterval(certificateLooks);
      run?.abort();
      stopTunnel();
    },
  };
}
