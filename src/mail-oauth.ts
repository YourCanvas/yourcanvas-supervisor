import https from "node:https";
import { Refused } from "./signing.ts";
import type { Fetch } from "./mcp-oauth.ts";

export interface KeptOAuth {
  id: string;
  token: string;
  clientId: string;
  scopes: string[];
  access?: string;
  refresh?: string;
  expiresAt?: number;
}

export interface MailOAuthConfig {
  authorize: string;
  token: string;
  clientId: string;
  scopes: string[];
}

const invalid = (why: string) => new Refused(422, why, { code: "mail config invalid" });

function endpoint(what: string, v: unknown): string {
  const url = typeof v === "string" && v.length <= 300 ? URL.parse(v) : null;
  if (!url || url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw invalid(`The ${what} endpoint is an https address with no query, hash or credentials.`);
  }
  return url.href;
}

export function oauthConfig(input: Record<string, unknown>): MailOAuthConfig {
  const scopes = input.scopes;
  if (!Array.isArray(scopes) || !scopes.length || scopes.length > 20 || !scopes.every((s) => typeof s === "string" && /^[\x21\x23-\x5b\x5d-\x7e]{1,200}$/.test(s))) {
    throw invalid("scopes are 1 to 20 OAuth scope tokens.");
  }
  const clientId = input.clientId;
  if (typeof clientId !== "string" || !/^[\x21-\x7e]{1,512}$/.test(clientId)) throw invalid("A client id is one word of at most 512 characters.");
  return { authorize: endpoint("authorize", input.authorize), token: endpoint("token", input.token), clientId, scopes: [...new Set(scopes as string[])] };
}

export type BearerMech = "OAUTHBEARER" | "XOAUTH2";

export const bearerMech = (offered: Set<string>): BearerMech | undefined =>
  offered.has("OAUTHBEARER") ? "OAUTHBEARER" : offered.has("XOAUTH2") ? "XOAUTH2" : undefined;

/** The SASL initial response, base64: RFC 7628 §3.1 for OAUTHBEARER, the de facto XOAUTH2 form otherwise. */
export function bearerResponse(mech: BearerMech, o: { user: string; token: string; host: string; port: number }): string {
  const text = mech === "OAUTHBEARER"
    ? `n,a=${o.user.replace(/=/g, "=3D").replace(/,/g, "=2C")},\x01host=${o.host}\x01port=${o.port}\x01auth=Bearer ${o.token}\x01\x01`
    : `user=${o.user}\x01auth=Bearer ${o.token}\x01\x01`;
  return Buffer.from(text, "utf8").toString("base64");
}

/** What the client answers a server's error challenge with, so the server ends the exchange (RFC 7628 §3.2.3). */
export const bearerAbort = (mech: BearerMech): string => (mech === "OAUTHBEARER" ? "AQ==" : "");

const ANSWER_MS = 15_000;
const MAX_ANSWER = 64 * 1024;

export function pinnedFetch(resolve: (host: string) => Promise<string>, ca?: string): Fetch {
  return async (url, init) => {
    if (url.protocol !== "https:") throw new Error("A token endpoint is https.");
    const ip = await resolve(url.hostname);
    const body = init.body === undefined ? undefined : Buffer.from(init.body, "utf8");
    const headers = { "user-agent": "yourcanvas", ...init.headers, ...(body ? { "content-length": String(body.length) } : {}) };
    return new Promise((done, fail) => {
      const req = https.request(url, {
        method: init.method, headers, agent: false, timeout: ANSWER_MS, ...(ca ? { ca } : {}),
        lookup: (_host, options, cb) => {
          const family = ip.includes(":") ? 6 : 4;
          if ((options as { all?: boolean }).all) (cb as unknown as (e: null, a: Array<{ address: string; family: number }>) => void)(null, [{ address: ip, family }]);
          else cb(null, ip, family);
        },
      }, (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (c: Buffer) => {
          size += c.length;
          if (size > MAX_ANSWER) req.destroy(new Error("The provider's answer was larger than allowed."));
          else chunks.push(c);
        });
        res.on("end", () => done({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
        res.on("error", fail);
      });
      req.on("timeout", () => req.destroy(new Error("The provider did not answer in time.")));
      req.on("error", fail);
      req.end(body);
    });
  };
}
