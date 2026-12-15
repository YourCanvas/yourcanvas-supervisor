import { createHash, randomBytes } from "node:crypto";
import { Refused } from "./signing.ts";

export const RETURN_ADDRESS = "https://yourcanvas.ai/oauth/return";
export const CLIENT_DOCUMENT = "https://yourcanvas.ai/oauth/client.json";
export const COPY_PREFIX = "yc-oauth-1:";
export const SIGN_IN_MS = 15 * 60_000;

export type Fetch = (url: URL, init: { method: "GET" | "POST"; headers: Record<string, string>; body?: string }) => Promise<{ status: number; body: string; headers?: Record<string, string> }>;

/** An MCP start: a server that wants a token answers it with 401. */
const START = JSON.stringify({ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "YourCanvas", version: "1" } } });

/** The address of the protected-resource metadata a 401's `WWW-Authenticate` names (RFC 9728 §5.1), if it names one. */
export function namedMetadata(header: string | undefined): string | undefined {
  const found = header ? /(?:^|[\s,])resource_metadata\s*=\s*(?:"([^"]*)"|([^\s,]+))/i.exec(header) : null;
  return address(found?.[1] ?? found?.[2]);
}

const unsupported = (why: string) => new Refused(422, `This server names no way to sign in with its provider (${why}). Give it a key instead.`, { code: "mcp sign-in unsupported" });

export interface Discovered {
  issuer: string;
  resource: string;
  authorize: string;
  token: string;
  registration?: string;
  revocation?: string;
  document: boolean;
  /** The issuer says it puts `iss` on its answer (RFC 9207). */
  iss: boolean;
  scopes: string[];
  secretBy: "basic" | "post";
  openid: boolean;
}

/** Google's protected-resource metadata names its issuer with a trailing slash. */
export const withoutSlash = (s: string) => s.replace(/\/+$/, "");

async function json(fetch: Fetch, url: URL): Promise<Record<string, unknown> | undefined> {
  const answer = await fetch(url, { method: "GET", headers: { accept: "application/json" } });
  if (answer.status !== 200) return undefined;
  try {
    const value = JSON.parse(answer.body);
    return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

const within = (path: string, base: string) => {
  const b = withoutSlash(base);
  return withoutSlash(path) === b || path.startsWith(`${b}/`);
};

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : []);

function address(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  try {
    const url = new URL(v);
    return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password && !url.hash ? url.href : undefined;
  } catch {
    return undefined;
  }
}

/** `path` on `origin`, never read as an address of its own (a path of "//elsewhere" stays a path). */
function on(origin: string, path: string): URL {
  const url = new URL(origin);
  url.pathname = path;
  return url;
}

export async function discover(fetch: Fetch, server: URL): Promise<Discovered> {
  const path = server.pathname === "/" ? "" : server.pathname;
  let resource: string | undefined;
  let issuer: string | undefined;
  let serverScopes: string[] = [];
  const challenge = await fetch(server, { method: "POST", headers: { accept: "application/json, text/event-stream", "content-type": "application/json" }, body: START });
  const named = challenge.status === 401 ? namedMetadata(challenge.headers?.["www-authenticate"]) : undefined;
  const wellKnown = (path ? [`/.well-known/oauth-protected-resource${path}`, "/.well-known/oauth-protected-resource"] : ["/.well-known/oauth-protected-resource"]).map((where) => on(server.origin, where));
  for (const where of [...(named ? [new URL(named)] : []), ...wellKnown]) {
    const prm = await json(fetch, where);
    if (!prm) continue;
    const named = address(prm.resource);
    if (!named || new URL(named).origin !== server.origin || !within(server.pathname, new URL(named).pathname) || (new URL(named).search && new URL(named).search !== server.search)) continue;
    issuer = address(strings(prm.authorization_servers)[0]);
    if (!issuer) throw unsupported("its metadata names no authorization server");
    resource = named;
    serverScopes = strings(prm.scopes_supported);
    break;
  }
  if (!issuer) {
    // The MCP spec's older rule: the server's own origin is its authorization server.
    issuer = server.origin;
    resource = server.href;
  }
  const base = new URL(issuer);
  const issuerPath = withoutSlash(base.pathname);
  const oauthPlace = issuerPath ? `/.well-known/oauth-authorization-server${issuerPath}` : "/.well-known/oauth-authorization-server";
  const oidcPlaces = issuerPath
    ? [`/.well-known/openid-configuration${issuerPath}`, `${issuerPath}/.well-known/openid-configuration`]
    : ["/.well-known/openid-configuration"];
  let meta: Record<string, unknown> | undefined;
  let oidc = false;
  for (const where of [oauthPlace, ...oidcPlaces]) {
    const found = await json(fetch, on(base.origin, where));
    if (found && typeof found.issuer === "string" && withoutSlash(found.issuer) === withoutSlash(issuer)) {
      meta = found;
      oidc = where !== oauthPlace;
      break;
    }
  }
  if (!meta) throw unsupported("no metadata of its authorization server");
  const authorize = address(meta.authorization_endpoint);
  const token = address(meta.token_endpoint);
  if (!authorize || !token) throw unsupported("its authorization server names no address to sign in at");
  if (!strings(meta.code_challenge_methods_supported).includes("S256")) throw unsupported("its authorization server does not take S256 PKCE");
  const methods = strings(meta.token_endpoint_auth_methods_supported);
  const asScopes = strings(meta.scopes_supported);
  const scopes = [...serverScopes];
  if (asScopes.includes("offline_access") && !scopes.includes("offline_access")) scopes.push("offline_access");
  let openid = oidc || asScopes.includes("openid") || strings(meta.id_token_signing_alg_values_supported).some(Boolean);
  if (!openid) {
    for (const where of oidcPlaces) {
      let found: Record<string, unknown> | undefined;
      try {
        found = await json(fetch, on(base.origin, where));
      } catch {
        continue;
      }
      if (found && found.issuer === meta.issuer) {
        openid = true;
        break;
      }
    }
  }
  return {
    issuer: meta.issuer as string, resource: resource!, authorize, token,
    ...(address(meta.registration_endpoint) ? { registration: address(meta.registration_endpoint) } : {}),
    ...(address(meta.revocation_endpoint) ? { revocation: address(meta.revocation_endpoint) } : {}),
    document: meta.client_id_metadata_document_supported === true,
    iss: meta.authorization_response_iss_parameter_supported === true,
    scopes, openid,
    secretBy: methods.length && !methods.includes("client_secret_post") && methods.includes("client_secret_basic") ? "basic" : "post",
  };
}

export function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

export const newState = (app: boolean) => `${app ? "a" : "w"}${randomBytes(24).toString("base64url")}`;

export const OWN_PARAMETERS = ["response_type", "client_id", "redirect_uri", "state", "scope", "code_challenge", "code_challenge_method", "resource", "nonce"];

export function authorizeAddress(d: Discovered, o: { clientId: string; state: string; challenge: string; more?: Record<string, string> }): string {
  const url = new URL(d.authorize);
  const set = (k: string, v: string) => url.searchParams.set(k, v);
  set("response_type", "code");
  set("client_id", o.clientId);
  set("redirect_uri", RETURN_ADDRESS);
  set("state", o.state);
  set("code_challenge", o.challenge);
  set("code_challenge_method", "S256");
  set("resource", d.resource);
  if (d.scopes.length) set("scope", d.scopes.join(" "));
  for (const [k, v] of Object.entries(o.more ?? {})) if (!OWN_PARAMETERS.includes(k)) set(k, v);
  return url.href;
}

export interface Returned {
  state: string;
  code?: string;
  iss?: string;
  error?: string;
}

export function parseReturned(text: unknown): Returned | undefined {
  if (typeof text !== "string" || text.length > 8192) return undefined;
  const given = text.trim();
  let params: URLSearchParams | undefined;
  if (given.startsWith(COPY_PREFIX)) {
    try {
      const value = JSON.parse(Buffer.from(given.slice(COPY_PREFIX.length), "base64url").toString("utf8"));
      if (value && typeof value === "object" && !Array.isArray(value)) {
        params = new URLSearchParams();
        for (const k of ["code", "state", "iss", "error"]) if (typeof value[k] === "string") params.set(k, value[k]);
      }
    } catch {}
  } else {
    try {
      const url = new URL(given);
      params = new URLSearchParams(url.hash.slice(1));
      if (!params.has("state")) params = url.searchParams;
    } catch {}
  }
  const state = params?.get("state");
  if (!params || !state) return undefined;
  const code = params.get("code") ?? undefined;
  const error = params.get("error") ?? undefined;
  if (!code && !error) return undefined;
  const iss = params.get("iss") ?? undefined;
  return { state, ...(code ? { code } : {}), ...(iss ? { iss } : {}), ...(error ? { error } : {}) };
}

export const errorCode = (v: unknown) => (typeof v === "string" && /^[\x21\x23-\x5b\x5d-\x7e]{1,64}$/.test(v) ? v : undefined);

export interface Client {
  id: string;
  secret?: string;
}

export interface Tokens {
  access: string;
  refresh?: string;
  expiresAt?: number;
  idToken?: string;
}

export class TokenRefused extends Error {
  readonly error: string | undefined;
  readonly status: number;
  constructor(status: number, error: string | undefined) {
    super(`The provider refused: ${error ?? `HTTP ${status}`}.`);
    this.status = status;
    this.error = error;
  }
}

export async function tokenRequest(fetch: Fetch, o: { token: string; secretBy: "basic" | "post"; client: Client; form: Record<string, string>; now: number }): Promise<Tokens> {
  const form = new URLSearchParams(o.form);
  const headers: Record<string, string> = { accept: "application/json", "content-type": "application/x-www-form-urlencoded" };
  if (o.client.secret !== undefined && o.secretBy === "basic") {
    headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(o.client.id)}:${encodeURIComponent(o.client.secret)}`).toString("base64")}`;
  } else {
    form.set("client_id", o.client.id);
    if (o.client.secret !== undefined) form.set("client_secret", o.client.secret);
  }
  const answer = await fetch(new URL(o.token), { method: "POST", headers, body: form.toString() });
  let value: Record<string, unknown> | undefined;
  try {
    const parsed = JSON.parse(answer.body);
    value = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : undefined;
  } catch {}
  // GitHub answers an error with 200 and the error in the body.
  if (!value || typeof value.error === "string" || answer.status !== 200) throw new TokenRefused(answer.status, errorCode(value?.error));
  const access = value.access_token;
  const type = value.token_type;
  if (typeof access !== "string" || !access || access.length > 16384 || /[\s\p{Cc}]/u.test(access) || (typeof type === "string" && type.toLowerCase() !== "bearer")) {
    throw new TokenRefused(answer.status, undefined);
  }
  const refresh = typeof value.refresh_token === "string" && value.refresh_token && value.refresh_token.length <= 16384 ? value.refresh_token : undefined;
  const expiresIn = Number(value.expires_in);
  const idToken = typeof value.id_token === "string" && value.id_token && value.id_token.length <= 16384 ? value.id_token : undefined;
  return {
    access, ...(refresh ? { refresh } : {}), ...(idToken ? { idToken } : {}),
    ...(Number.isFinite(expiresIn) && expiresIn > 0 ? { expiresAt: o.now + expiresIn * 1000 } : {}),
  };
}

/**
 * The verified email an ID token names, lowercased, if it is one this sign-in may take. The token came straight from the
 * token endpoint over https, so TLS vouches for it and its signature is not checked (OpenID Connect Core 3.1.3.7).
 */
export function claimedEmail(idToken: string | undefined, o: { issuer: string; clientId: string; now: number }): string | undefined {
  let claims: Record<string, unknown> | undefined;
  try {
    const parts = idToken?.split(".") ?? [];
    const parsed = parts.length === 3 ? JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) : undefined;
    claims = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : undefined;
  } catch {}
  if (!claims) return undefined;
  // Exactly the issuer its metadata names (OpenID Connect Core 3.1.3.7).
  if (claims.iss !== o.issuer) return undefined;
  const aud = claims.aud;
  const azp = claims.azp;
  const audOk = aud === o.clientId ? azp === undefined || azp === o.clientId : Array.isArray(aud) && aud.includes(o.clientId) && azp === o.clientId;
  if (!audOk || typeof claims.exp !== "number" || claims.exp * 1000 <= o.now || claims.email_verified !== true) return undefined;
  const email = claims.email;
  if (typeof email !== "string" || !email || email.length > 320 || /[\s\p{Cc}]/u.test(email)) return undefined;
  return email.toLowerCase();
}

export async function register(fetch: Fetch, registration: string): Promise<Client & { expiresAt?: number }> {
  const body = JSON.stringify({
    client_name: "Your Canvas", client_uri: "https://yourcanvas.ai", redirect_uris: [RETURN_ADDRESS],
    grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none",
  });
  const answer = await fetch(new URL(registration), { method: "POST", headers: { accept: "application/json", "content-type": "application/json" }, body });
  let value: Record<string, unknown> | undefined;
  try {
    value = JSON.parse(answer.body);
  } catch {}
  const id = value?.client_id;
  if ((answer.status !== 201 && answer.status !== 200) || typeof id !== "string" || !id || id.length > 512) {
    throw new Refused(502, "The provider did not register Your Canvas.", { code: "mcp sign-in refused", ...(errorCode(value?.error) ? { error: errorCode(value?.error) } : {}) });
  }
  const secret = typeof value!.client_secret === "string" && value!.client_secret && value!.client_secret.length <= 4096 ? value!.client_secret : undefined;
  // 0 or absent: its secret does not end.
  const ends = Number(value!.client_secret_expires_at);
  return { id, ...(secret ? { secret } : {}), ...(secret && Number.isFinite(ends) && ends > 0 ? { expiresAt: ends * 1000 } : {}) };
}

export async function revoke(fetch: Fetch, o: { revocation: string; secretBy: "basic" | "post"; client: Client; token: string; hint: "refresh_token" | "access_token" }): Promise<boolean> {
  try {
    const form = new URLSearchParams({ token: o.token, token_type_hint: o.hint });
    const headers: Record<string, string> = { accept: "application/json", "content-type": "application/x-www-form-urlencoded" };
    if (o.client.secret !== undefined && o.secretBy === "basic") {
      headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(o.client.id)}:${encodeURIComponent(o.client.secret)}`).toString("base64")}`;
    } else {
      form.set("client_id", o.client.id);
      if (o.client.secret !== undefined) form.set("client_secret", o.client.secret);
    }
    const answer = await fetch(new URL(o.revocation), { method: "POST", headers, body: form.toString() });
    return answer.status === 200;
  } catch {
    return false;
  }
}
