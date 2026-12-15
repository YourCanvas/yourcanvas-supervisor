import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import dns from "node:dns/promises";
import http, { type IncomingMessage } from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { secretInAddress } from "@yourcanvas/protocol/format/origins";
import { asIPv4, notInternet } from "@yourcanvas/protocol/not-internet";
import { authorizeAddress, claimedEmail, CLIENT_DOCUMENT, discover, errorCode, newState, OWN_PARAMETERS, parseReturned, pkce, register, RETURN_ADDRESS, revoke, SIGN_IN_MS, tokenRequest, TokenRefused, withoutSlash, type Client, type Discovered, type Fetch, type Tokens } from "./mcp-oauth.ts";
import { readSealed, sealedPath, writeSealed, writeWhole } from "@yourcanvas/protocol/sealed";
import type { LoginsForm } from "./logins.ts";
import { Refused } from "./signing.ts";

export const mcpFile = (home: string) => path.join(home, "mcp.json");

interface Grant {
  id: string;
  issuer: string;
  resource: string;
  token: string;
  revocation?: string;
  secretBy: "basic" | "post";
  client: "own" | "document" | "registered";
  clientId: string;
  access?: string;
  refresh?: string;
  expiresAt?: number;
  ended?: true;
  email?: string;
  signedInAt: string;
}

interface Kept {
  url: string;
  key?: string;
  signIn?: Grant;
  home?: true;
  savedAt: string;
}

interface KeptClient {
  id: string;
  secret?: string;
  servers?: string[];
  expiresAt?: number;
  savedAt: string;
}

interface McpFile {
  format: 2;
  servers: Record<string, Kept>;
  clients: Record<string, KeptClient>;
  registered: Record<string, KeptClient>;
}

export interface ShownServer {
  account: string;
  url: string;
  key: boolean;
  home: boolean;
  signIn?: { issuer: string; client: Grant["client"]; signedIn: boolean; expiresAt?: string; email?: string; signedInAt: string };
  savedAt: string;
}

export interface ShownClient {
  issuer: string;
  clientId: string;
  secret: boolean;
  servers: string[];
  savedAt: string;
}

interface Pending {
  account: string;
  device: string;
  url: string;
  found: Discovered;
  client: { kind: Grant["client"]; id: string };
  verifier: string;
  until: number;
  generation: number;
  claim?: { name?: string };
}

const MAX_PENDING = 32;
const MAX_PAUSED = 8;
const PAUSED_MS = 5 * 60_000;
const REFRESH_BEFORE_END_MS = 60_000;
const MAX_SIGN_IN_ANSWER = 256 * 1024;
const SIGN_IN_REQUEST_MS = 15_000;

const MAX_KEY = 4096;
const MAX_URL = 2048;
export const MAX_MCP_BODY = 1024 * 1024;
const MAX_ANSWER = 4 * 1024 * 1024;
export const MCP_TIMEOUT_MS = 60_000;
const PASSED = ["accept", "content-type", "mcp-session-id", "mcp-protocol-version", "mcp-method", "mcp-name"];

export function serverUrl(typed: unknown): URL {
  let url: URL | undefined;
  try {
    url = typeof typed === "string" && typed.length <= MAX_URL ? new URL(typed) : undefined;
  } catch {}
  if (url && secretInAddress(url.href)) {
    throw new Refused(422, "Give the server's address without a key or password in it: a key goes on the app's own screen.", { code: "mcp address secret" });
  }
  // Port 0 would be sent to the scheme's own port: not the address a person set.
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:") || !url.hostname || url.username || url.password || url.hash || url.port === "0") {
    throw new Refused(422, "Give the server's address, starting with https://.", { code: "mcp address invalid" });
  }
  return url;
}

const hostPort = (url: URL) => `${url.hostname}:${url.port || (url.protocol === "https:" ? "443" : "80")}`;

function keyOf(typed: unknown): string {
  if (typeof typed !== "string" || !typed.trim()) throw new Refused(422, "The key cannot be empty.", { code: "mcp key empty" });
  if (typed.length > MAX_KEY || /[\s\p{Cc}\u2028\u2029]/u.test(typed)) {
    throw new Refused(422, "The key must be one word, without spaces or control characters.", { code: "mcp key invalid" });
  }
  return typed;
}

export class NotSent extends Error {
  readonly code: string;
  readonly sent: boolean;
  constructor(code: string, message: string, sent = false) {
    super(message);
    this.code = code;
    this.sent = sent;
  }
}

interface Stream {
  status: number;
  headers: Record<string, string>;
  id: unknown;
  events: boolean;
  chunks: AsyncIterator<Buffer>;
  decoder: TextDecoder;
  text: string;
  scanFrom: number;
  returnedTo: number;
  size: number;
  max: number;
  timer?: NodeJS.Timeout;
  close: (error?: Error) => void;
}

interface Held {
  account: string;
  stream: Stream;
  email?: string;
}

const timedOut = () => Object.assign(new Error("The server did not answer in time."), { name: "TimeoutError" });

function arm(s: Stream, ms: number, fire: () => void): void {
  clearTimeout(s.timer);
  s.timer = setTimeout(fire, Math.max(1, ms));
  s.timer.unref();
}

function nextEvent(s: Stream, pause: boolean): "answer" | "ask" | undefined {
  const boundary = /\r?\n\r?\n/g;
  for (;;) {
    boundary.lastIndex = s.scanFrom;
    const found = boundary.exec(s.text);
    if (!found) return undefined;
    const event = s.text.slice(s.scanFrom, found.index);
    s.scanFrom = found.index + found[0].length;
    let message: any;
    try {
      message = JSON.parse(event.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, "")).join("\n"));
    } catch {}
    if (message?.id === s.id && ("result" in message || "error" in message)) return "answer";
    if (pause && typeof message?.method === "string" && message.id !== undefined && message.id !== null) return "ask";
  }
}

async function readOn(s: Stream, pause: boolean): Promise<{ body: string; paused?: true }> {
  for (;;) {
    if (s.events && s.id !== undefined) {
      const found = nextEvent(s, pause);
      // A stream stays open after the answer to this request: it is taken once the answer is in.
      if (found === "answer") {
        s.close();
        return { body: s.text.slice(s.returnedTo) + s.decoder.decode() };
      }
      if (found === "ask") {
        const body = s.text.slice(s.returnedTo, s.scanFrom);
        s.returnedTo = s.scanFrom;
        return { body, paused: true };
      }
    }
    const next = await s.chunks.next();
    if (next.done) {
      clearTimeout(s.timer);
      return { body: s.text.slice(s.returnedTo) + s.decoder.decode() };
    }
    s.size += next.value.length;
    s.text += s.decoder.decode(next.value, { stream: true });
    if (s.size > s.max) {
      s.close();
      throw new NotSent("mcp too large", "The server's answer is too large.", true);
    }
  }
}

export interface McpOptions {
  home: string;
  form: () => LoginsForm;
  log: (line: string) => void;
  now?: () => number;
  lookup?: (host: string) => Promise<string[]>;
  kindOf?: (ip: string, name: string) => "this-machine" | "elsewhere" | undefined;
  ca?: string;
  limits?: { answerMs?: number; pausedMs?: number };
}

function addressKind(ip: string): "this-machine" | "elsewhere" | undefined {
  const plain = (a: string) => {
    const bare = a.replace(/%.*$/, "");
    return asIPv4(bare) ?? bare.toLowerCase();
  };
  const own = Object.values(os.networkInterfaces()).flatMap((list) => (list ?? []).map((a) => plain(a.address)));
  return own.includes(plain(ip)) ? "this-machine" : notInternet(ip);
}

export function mcpServers({ home, form, log, now = Date.now, lookup, kindOf = addressKind, ca, limits = {} }: McpOptions) {
  const { answerMs = MCP_TIMEOUT_MS, pausedMs = PAUSED_MS } = limits;
  const moreMs = pausedMs + answerMs;
  const file = mcpFile(home);
  const pending = new Map<string, Pending>();
  const signInGenerations = new Map<string, number>();
  const paused = new Map<string, Held>();
  /** One refresh at a time per server, so a rotated refresh token is used once. */
  const refreshing = new Map<string, Promise<void>>();

  function read(): McpFile {
    const f = form();
    if (f === "locked") throw new Refused(423, "Your home is locked. Unlock it with your password.", { code: "home locked" });
    const text = f.sealed && existsSync(sealedPath(file)) ? readSealed(file, f.key) : existsSync(file) ? readFileSync(file, "utf8") : undefined;
    if (text === undefined) return { format: 2, servers: {}, clients: {}, registered: {} };
    try {
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed.servers !== "object" || parsed.servers === null) throw new Error();
      if (parsed.format !== 2 || !parsed.clients || typeof parsed.clients !== "object" || !parsed.registered || typeof parsed.registered !== "object") throw new Error();
      return parsed;
    } catch {
      throw new Error(`${path.basename(file)} is not as the supervisor writes it.`);
    }
  }

  function write(all: McpFile): void {
    const f = form();
    if (f === "locked") throw new Refused(423, "Your home is locked. Unlock it with your password.", { code: "home locked" });
    const text = `${JSON.stringify({ format: 2, servers: all.servers, clients: all.clients, registered: all.registered })}\n`;
    if (f.sealed) {
      writeSealed(file, f.key, text);
      rmSync(file, { force: true });
    } else {
      writeWhole(file, text);
      rmSync(sealedPath(file), { force: true });
    }
  }

  const iso = (ms: number) => new Date(ms).toISOString();
  const signedIn = (g: Grant) => g.ended !== true && g.access !== undefined;
  const shown = (account: string, k: Kept): ShownServer => ({
    account, url: k.url, key: k.key !== undefined, home: k.home === true,
    ...(k.signIn ? { signIn: { issuer: k.signIn.issuer, client: k.signIn.client, signedIn: signedIn(k.signIn), ...(k.signIn.expiresAt !== undefined && signedIn(k.signIn) ? { expiresAt: iso(k.signIn.expiresAt) } : {}), ...(k.signIn.email !== undefined ? { email: k.signIn.email } : {}), signedInAt: k.signIn.signedInAt } } : {}),
    savedAt: k.savedAt,
  });
  const shownClient = (issuer: string, c: KeptClient): ShownClient => ({ issuer, clientId: c.id, secret: c.secret !== undefined, servers: c.servers ?? [], savedAt: c.savedAt });

  async function addresses(url: URL): Promise<string[]> {
    const name = url.hostname.replace(/^\[|\]$/g, "");
    if (net.isIP(name)) return [name];
    try {
      return lookup ? await lookup(name) : (await dns.lookup(name, { all: true, verbatim: true })).map((a) => a.address);
    } catch {
      return [];
    }
  }

  const homeAllowed = (kept: Kept | undefined, url: URL) =>
    kept?.home === true && serverUrl(kept.url).protocol === url.protocol && hostPort(serverUrl(kept.url)) === hostPort(url);

  async function dial(url: URL, home: boolean): Promise<string> {
    const found = await addresses(url);
    if (!found.length) throw new NotSent("mcp unreachable", "The server's address could not be found.");
    const ip = found[0]!;
    const kind = kindOf(ip, url.hostname);
    if (kind === "this-machine") throw new NotSent("mcp this machine", "The server's address is this machine: your home does not send there.");
    const onHomeNetwork = kind === "elsewhere";
    if (onHomeNetwork && !home) throw new NotSent("mcp home network", "The server's address is on your home network. Allow it for this server first.");
    if (url.protocol === "http:" && !(onHomeNetwork && home)) throw new NotSent("mcp not https", "Your home reaches a server on the internet only over https.");
    return ip;
  }

  function oauthFetch(kept: Kept | undefined, deadline = Date.now() + SIGN_IN_REQUEST_MS * 4): Fetch {
    return async (url, init) => {
      if (url.protocol !== "https:" && url.protocol !== "http:") throw new NotSent("mcp request refused", "A sign-in's address is https://.");
      const ip = await dial(url, homeAllowed(kept, url));
      const ms = Math.min(SIGN_IN_REQUEST_MS, deadline - Date.now());
      if (ms <= 0) throw new NotSent("mcp unreachable", "The server's provider did not answer in time.");
      const headers: Record<string, string> = { "user-agent": "yourcanvas", ...init.headers };
      if (init.method === "POST") headers["content-length"] = String(Buffer.byteLength(init.body ?? ""));
      try {
        const answer = await exchange(url, { method: init.method, headers, body: init.body ?? "", ip, id: requestId(init.body ?? ""), ms, max: MAX_SIGN_IN_ANSWER, challenge: true });
        return { status: answer.status, body: answer.body, headers: answer.headers };
      } catch (error) {
        if (error instanceof NotSent) throw error;
        throw new NotSent("mcp unreachable", "The server's provider could not be reached.", true);
      }
    };
  }

  const needsSignIn = () => new NotSent("mcp needs sign-in", "Sign in to this server with its provider again.");
  const otherAccount = () => new NotSent("mcp other account", "This server is signed in to with another account than this one. Add it as a new account.");

  /** The refresh token first: revoking it ends the access tokens of the grant too, at most providers. */
  async function revokeBoth(fetch: Fetch, g: { revocation: string; secretBy: Grant["secretBy"] }, client: Client, tokens: { access?: string; refresh?: string }): Promise<boolean> {
    let revoked = false;
    for (const [token, hint] of [[tokens.refresh, "refresh_token"], [tokens.access, "access_token"]] as const) {
      if (token !== undefined) revoked = (await revoke(fetch, { revocation: g.revocation, secretBy: g.secretBy, client, token, hint })) || revoked;
    }
    return revoked;
  }

  function clientOf(all: McpFile, g: { issuer: string; client: Grant["client"]; clientId: string }): Client {
    const kept = g.client === "own" ? all.clients[withoutSlash(g.issuer)] : g.client === "registered" ? all.registered[withoutSlash(g.issuer)] : undefined;
    return kept && kept.id === g.clientId && kept.secret !== undefined ? { id: g.clientId, secret: kept.secret } : { id: g.clientId };
  }

  function endGrant(account: string, grant: Grant): void {
    const all = read();
    const kept = all.servers[account];
    if (!kept?.signIn || kept.signIn.id !== grant.id) return;
    const { access: _a, refresh: _r, expiresAt: _e, ...rest } = kept.signIn;
    kept.signIn = { ...rest, ended: true };
    write(all);
    log(`The sign-in to the MCP server ${account} ended: its provider no longer takes it.`);
  }

  async function refreshGrant(account: string, grant: Grant, deadline: number): Promise<void> {
    const before = read();
    let tokens: Tokens;
    try {
      tokens = await tokenRequest(oauthFetch(before.servers[account], deadline), {
        token: grant.token, secretBy: grant.secretBy, client: clientOf(before, grant), now: now(),
        form: { grant_type: "refresh_token", refresh_token: grant.refresh!, resource: grant.resource },
      });
    } catch (error) {
      if (error instanceof TokenRefused && ["invalid_grant", "invalid_client", "unauthorized_client"].includes(error.error ?? "")) {
        if (error.error === "invalid_client" && grant.client === "registered") dropRegistration(grant.issuer, grant.clientId);
        endGrant(account, grant);
        throw needsSignIn();
      }
      throw new NotSent("mcp unreachable", "Your home could not refresh the sign-in with the server's provider.");
    }
    const all = read();
    const kept = all.servers[account];
    // Kept when signed in again: a newer sign-in may share these tokens at a provider that hands out the same ones
    // again.
    if (!kept?.signIn || kept.signIn.id !== grant.id || kept.signIn.refresh !== grant.refresh) {
      if (grant.revocation && !kept?.signIn) await revokeBoth(oauthFetch(kept), { revocation: grant.revocation, secretBy: grant.secretBy }, clientOf(all, grant), tokens);
      return;
    }
    const { expiresAt: _e, ...rest } = kept.signIn;
    kept.signIn = { ...rest, access: tokens.access, refresh: tokens.refresh ?? grant.refresh, ...(tokens.expiresAt !== undefined ? { expiresAt: tokens.expiresAt } : {}) };
    write(all);
  }

  async function accessFor(account: string, bound: { url: string; id: string }, deadline: number, refused?: string): Promise<string> {
    let refreshed = false;
    for (;;) {
      const busy = refreshing.get(account);
      if (busy) {
        await busy.catch(() => {});
        continue;
      }
      const kept = read().servers[account];
      const grant = kept?.signIn;
      if (!grant || kept!.url !== bound.url || grant.id !== bound.id || !signedIn(grant)) throw needsSignIn();
      const fresh = refused === undefined ? grant.expiresAt === undefined || grant.expiresAt - now() > REFRESH_BEFORE_END_MS : grant.access !== refused;
      if (fresh || refreshed) return grant.access!;
      const stillGood = refused === undefined && grant.expiresAt! > now();
      if (grant.refresh === undefined) {
        if (stillGood) return grant.access!;
        endGrant(account, grant);
        throw needsSignIn();
      }
      const run = refreshGrant(account, grant, deadline).finally(() => refreshing.delete(account));
      refreshing.set(account, run);
      try {
        await run;
      } catch (error) {
        if (stillGood && error instanceof NotSent && error.code === "mcp unreachable") return grant.access!;
        throw error;
      }
      refused = undefined;
      refreshed = true;
    }
  }

  function dropRegistration(issuer: string, id: string): void {
    const all = read();
    if (all.registered[withoutSlash(issuer)]?.id !== id) return;
    delete all.registered[withoutSlash(issuer)];
    write(all);
  }

  async function send(account: string, request: Record<string, unknown>): Promise<Record<string, unknown>> {
    const url = serverUrl(request.url);
    const method = request.method === "DELETE" ? "DELETE" : request.method === "POST" ? "POST" : undefined;
    if (!method) throw new NotSent("mcp request refused", "Your home sends on only POST and DELETE to an MCP server.");
    const body = typeof request.body === "string" ? request.body : "";
    if (Buffer.byteLength(body) > MAX_MCP_BODY) throw new NotSent("mcp request refused", "The request is too large to send.");
    const claim = claimOf(request);
    const deadline = Date.now() + answerMs;
    const kept = read().servers[account];
    const same = kept !== undefined && kept.url === url.href;
    if (claim) {
      const g = same ? kept!.signIn : undefined;
      if (!g || !signedIn(g) || g.email === undefined) throw needsSignIn();
      if (claim.name !== undefined && claim.name !== g.email) {
        log(`A request to the MCP server ${account} was not sent: the server is signed in to with another account than the account's email says.`);
        throw otherAccount();
      }
    }
    const ip = await dial(url, homeAllowed(kept, url));
    const headers: Record<string, string> = { "user-agent": "yourcanvas" };
    const given = (request.headers ?? {}) as Record<string, unknown>;
    for (const name of PASSED) if (typeof given[name] === "string" && !/[\r\n]/.test(given[name] as string)) headers[name] = given[name] as string;
    if (method === "POST") headers["content-length"] = String(Buffer.byteLength(body));
    const id = requestId(body);
    const grant = same ? kept!.signIn : undefined;
    const bound = grant ? { url: url.href, id: grant.id } : undefined;
    let bearer = bound ? await accessFor(account, bound, deadline) : same ? kept!.key : undefined;
    const go = (b: string | undefined) => exchange(url, { method, headers: b === undefined ? headers : { ...headers, authorization: `Bearer ${b}` }, body, ip, id, ms: deadline - Date.now(), max: MAX_ANSWER, pause: true });
    try {
      let answer = await go(bearer);
      // The provider may have ended the token before its time; a 401 ran nothing, so it is sent again.
      if (bound && answer.status === 401) {
        bearer = await accessFor(account, bound, deadline, bearer);
        answer = await go(bearer);
        if (answer.status === 401) {
          endGrant(account, grant!);
          throw needsSignIn();
        }
      }
      const email = claim ? grant!.email : undefined;
      const { stream, ...given } = answer;
      return { ...given, keyed: bearer !== undefined, ...(email !== undefined ? { email } : {}), ...(stream ? { paused: hold(account, stream, email) } : {}) };
    } catch (error) {
      if (error instanceof NotSent || error instanceof Refused) throw error;
      throw new NotSent("mcp unreachable", (error as Error).name === "TimeoutError" ? "The server did not answer in time." : "The server could not be reached.", true);
    }
  }

  function exchange(url: URL, o: { method: string; headers: Record<string, string>; body: string; ip: string; id: unknown; ms: number; max: number; challenge?: true; pause?: true }): Promise<{ status: number; headers: Record<string, string>; body: string; stream?: Stream }> {
    const family = net.isIPv6(o.ip) ? 6 : 4;
    const options = {
      method: o.method, headers: o.headers, agent: false as const,
      lookup: (_host: string, opts: { all?: boolean }, done: (...args: any[]) => void) =>
        opts?.all ? done(null, [{ address: o.ip, family }]) : done(null, o.ip, family),
      ...(url.protocol === "https:" ? { servername: net.isIP(url.hostname) ? undefined : url.hostname, ca } : {}),
    };
    return new Promise((resolve, reject) => {
      let res: IncomingMessage | undefined;
      const close = (error?: Error) => {
        clearTimeout(timer);
        req.destroy(error);
        res?.destroy(error);
      };
      const req = (url.protocol === "https:" ? https : http).request(url, options, (r) => {
        res = r;
        const headers: Record<string, string> = {};
        const rate = r.statusCode === 429 || r.statusCode === 503;
        const challenge = o.challenge || r.statusCode === 403;
        for (const name of ["content-type", "mcp-session-id", ...(rate ? ["retry-after", "date"] : []), ...(challenge ? ["www-authenticate"] : [])]) if (typeof r.headers[name] === "string") headers[name] = r.headers[name] as string;
        const s: Stream = {
          status: r.statusCode ?? 0, headers, id: o.id, events: String(r.headers["content-type"] ?? "").startsWith("text/event-stream"),
          chunks: r[Symbol.asyncIterator](), decoder: new TextDecoder(), text: "", scanFrom: 0, returnedTo: 0, size: 0, max: o.max, timer,
          close: (error) => (clearTimeout(s.timer), close(error)),
        };
        readOn(s, o.pause === true && s.status === 200).then(({ body, paused }) => resolve({ status: s.status, headers, body, ...(paused ? { stream: s } : {}) }), reject);
      });
      const timer = setTimeout(() => close(timedOut()), Math.max(1, o.ms));
      req.on("error", reject);
      req.end(o.method === "POST" ? o.body : undefined);
    });
  }

  function hold(account: string, stream: Stream, email: string | undefined, handle: string = randomUUID()): string {
    closePaused(account);
    while (paused.size >= MAX_PAUSED) {
      const [oldest, p] = paused.entries().next().value!;
      paused.delete(oldest);
      p.stream.close();
    }
    paused.set(handle, { account, stream, ...(email !== undefined ? { email } : {}) });
    arm(stream, pausedMs, () => {
      if (paused.get(handle)?.stream === stream) paused.delete(handle);
      stream.close();
    });
    return handle;
  }

  function closePaused(account: string): void {
    for (const [handle, p] of paused) {
      if (p.account !== account) continue;
      paused.delete(handle);
      p.stream.close();
    }
  }

  async function asRoute<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof NotSent) throw new Refused(502, error.message, { code: error.code } as Refused["coded"]);
      throw error;
    }
  }

  async function clientFor(found: Discovered, fetch: Fetch, account: string, share: boolean): Promise<Pending["client"]> {
    const issuer = withoutSlash(found.issuer);
    const all = read();
    const own = all.clients[issuer];
    if (own && !own.servers?.includes(account)) {
      if (!share) throw new Refused(409, "Your own app at this provider was given for another of your servers. Say that this server may use it too.", { code: "mcp client of another server", issuer });
      own.servers = [...(own.servers ?? []), account];
      write(all);
      log(`Your client at ${issuer} signs in for the MCP server ${account} too, as you said.`);
    }
    if (own) return { kind: "own", id: own.id };
    if (found.document) return { kind: "document", id: CLIENT_DOCUMENT };
    if (!found.registration) {
      throw new Refused(422, "This provider lets only an app registered with it sign in: give the client id of one of your own.", { code: "mcp sign-in needs client", issuer });
    }
    const had = all.registered[issuer];
    if (had && !(had.expiresAt !== undefined && had.expiresAt <= now())) return { kind: "registered", id: had.id };
    const made = await register(fetch, found.registration);
    const fresh = read();
    fresh.registered[issuer] = { id: made.id, ...(made.secret !== undefined ? { secret: made.secret } : {}), ...(made.expiresAt !== undefined ? { expiresAt: made.expiresAt } : {}), savedAt: iso(now()) };
    write(fresh);
    log(`Your Canvas registered itself at ${issuer} to sign in to MCP servers there.`);
    return { kind: "registered", id: made.id };
  }

  function dropPending(account: string): void {
    closePaused(account);
    signInGenerations.set(account, (signInGenerations.get(account) ?? 0) + 1);
    for (const [state, p] of pending) if (p.account === account) pending.delete(state);
  }

  function tidyPending(): void {
    for (const [state, p] of pending) if (p.until <= now()) pending.delete(state);
    while (pending.size >= MAX_PENDING) pending.delete(pending.keys().next().value!);
  }

  function revokeLater(kept: Kept | undefined, client: Client | undefined): void {
    const grant = kept?.signIn;
    if (!grant?.revocation || grant.ended || !client) return;
    void revokeBoth(oauthFetch(kept), { revocation: grant.revocation, secretBy: grant.secretBy }, client, grant).catch(() => {});
  }

  return {
    answerMs, moreMs,

    list: (): { servers: ShownServer[]; clients: ShownClient[] } => {
      const all = read();
      return {
        servers: Object.entries(all.servers).map(([account, k]) => shown(account, k)).sort((a, b) => a.account.localeCompare(b.account)),
        clients: Object.entries(all.clients).map(([issuer, c]) => shownClient(issuer, c)).sort((a, b) => a.issuer.localeCompare(b.issuer)),
      };
    },

    set(account: string, input: Record<string, unknown>): ShownServer {
      const url = serverUrl(input.url);
      if (input.home !== undefined && typeof input.home !== "boolean") throw new Refused(422, "home is true or false.");
      const all = read();
      const before = all.servers[account];
      const same = before?.url === url.href;
      const key = input.key === null ? undefined : input.key !== undefined ? keyOf(input.key) : same ? before?.key : undefined;
      const signIn = same && typeof input.key !== "string" ? before?.signIn : undefined;
      const homeOn = input.home === undefined ? same && before?.home === true : input.home;
      const kept: Kept = { url: url.href, ...(key !== undefined ? { key } : {}), ...(signIn ? { signIn } : {}), ...(homeOn ? { home: true as const } : {}), savedAt: iso(now()) };
      all.servers[account] = kept;
      write(all);
      dropPending(account);
      return shown(account, kept);
    },

    remove(account: string): void {
      const all = read();
      if (!Object.hasOwn(all.servers, account)) throw new Refused(404, "Your home keeps nothing for this server.", { code: "no mcp server kept" });
      const kept = all.servers[account];
      const client = kept?.signIn ? clientOf(all, kept.signIn) : undefined;
      delete all.servers[account];
      write(all);
      dropPending(account);
      revokeLater(kept, client);
    },

    forget(account: string): boolean {
      dropPending(account);
      const all = read();
      if (!Object.hasOwn(all.servers, account)) return false;
      const kept = all.servers[account];
      const client = kept?.signIn ? clientOf(all, kept.signIn) : undefined;
      delete all.servers[account];
      write(all);
      dropPending(account);
      log(`What your home kept for the MCP server ${account} was forgotten: the connection engine removed it.`);
      revokeLater(kept, client);
      return true;
    },

    keepOnly(accounts: string[], before: number): string[] {
      if (!existsSync(file) && !existsSync(sealedPath(file))) return [];
      const all = read();
      const gone = Object.keys(all.servers).filter((a) => !accounts.includes(a) && Date.parse(all.servers[a]!.savedAt) < before);
      if (!gone.length) return [];
      const snap = gone.map((a) => {
        const kept = all.servers[a];
        return [kept, kept?.signIn ? clientOf(all, kept.signIn) : undefined] as const;
      });
      for (const a of gone) delete all.servers[a];
      write(all);
      for (const a of gone) dropPending(a);
      for (const [kept, client] of snap) revokeLater(kept, client);
      return gone;
    },

    async ask(account: string, request: Record<string, unknown>): Promise<Record<string, unknown>> {
      try {
        return await send(account, request);
      } catch (error) {
        if (error instanceof NotSent) return { error: error.message, code: error.code, ...(error.sent ? { sent: true } : {}) };
        if (error instanceof Refused) return { error: error.message, code: error.coded?.code ?? "mcp request refused" };
        log(`A request to the MCP server ${account} could not be sent on: ${error instanceof Error ? error.name : "an error"}.`);
        return { error: "Your home could not send the request on.", code: "mcp unreachable" };
      }
    },

    async more(account: string, request: Record<string, unknown>): Promise<Record<string, unknown>> {
      const handle = request.handle;
      const p = typeof handle === "string" ? paused.get(handle) : undefined;
      if (!p || p.account !== account) return { error: "This answer is no longer open. Send the request again.", code: "mcp request refused" };
      paused.delete(handle as string);
      const s = p.stream;
      arm(s, moreMs, () => s.close(timedOut()));
      try {
        const read = await readOn(s, true);
        return { status: s.status, headers: s.headers, body: read.body, ...(p.email !== undefined ? { email: p.email } : {}), ...(read.paused ? { paused: hold(account, s, p.email, handle as string) } : {}) };
      } catch (error) {
        s.close();
        if (error instanceof NotSent) return { error: error.message, code: error.code, sent: true };
        return { error: (error as Error).name === "TimeoutError" ? "The server did not answer in time." : "The server could not be reached.", code: "mcp unreachable", sent: true };
      }
    },

    discover: (input: Record<string, unknown>, account?: string, kept?: Kept) => asRoute(async () => {
      const url = serverUrl(input.url);
      const found = await discover(oauthFetch(kept?.url === url.href ? kept : undefined), url);
      const issuer = withoutSlash(found.issuer);
      const own = read().clients[issuer];
      const client = own ? (account !== undefined && own.servers?.includes(account) ? "own" : "own elsewhere") : found.document ? "document" : found.registration ? "registered" : "needed";
      return { url: url.href, issuer, client, scopes: found.scopes, ...(client === "own elsewhere" ? { servers: own!.servers ?? [] } : {}) };
    }),

    record: (account: string): Kept | undefined => read().servers[account],

    signIn: (account: string, device: string, input: Record<string, unknown>) => asRoute(async () => {
      const url = serverUrl(input.url);
      if (input.app !== undefined && typeof input.app !== "boolean") throw new Refused(422, "app is true or false.");
      if (input.shareClient !== undefined && typeof input.shareClient !== "boolean") throw new Refused(422, "shareClient is true or false.");
      const claim = claimOf(input, (why) => new Refused(422, why));
      const scopes = input.scopes === undefined ? undefined : scopesOf(input.scopes);
      if (scopes && !claim) throw new Refused(422, "scopes are given only for an account's sign-in.");
      const more = input.authorize === undefined ? undefined : parametersOf(input.authorize);
      const generation = signInGenerations.get(account) ?? 0;
      const before = read().servers[account];
      const kept = before?.url === url.href ? before : undefined;
      const fetch = oauthFetch(kept);
      const found = await discover(fetch, url);
      if (claim && !found.openid) {
        throw new Refused(422, "This provider does not say which account signs in: Your Canvas cannot check it.", { code: "mcp sign-in refused" });
      }
      if (claim && new URL(found.token).protocol !== "https:") {
        throw new Refused(422, "This provider does not hand out its sign-ins over https: Your Canvas cannot check which account signs in.", { code: "mcp sign-in refused" });
      }
      const authorize = new URL(found.authorize);
      await dial(authorize, homeAllowed(kept, authorize));
      const client = await clientFor(found, fetch, account, input.shareClient === true);
      if ((signInGenerations.get(account) ?? 0) !== generation) throw new Refused(409, "The server's settings changed during the sign-in. Start it again.", { code: "mcp sign-in unknown" });
      const { verifier, challenge } = pkce();
      const state = newState(input.app === true);
      tidyPending();
      const until = now() + SIGN_IN_MS;
      pending.set(state, { account, device, url: url.href, found, client, verifier, until, generation, ...(claim ? { claim } : {}) });
      const asked = claim ? { ...found, scopes: [...new Set([...(scopes ?? found.scopes), "openid", "email"])] } : found;
      return { account, issuer: withoutSlash(found.issuer), authorize: authorizeAddress(asked, { clientId: client.id, state, challenge, ...(more ? { more } : {}) }), until: iso(until) };
    }),

    finish: (device: string, input: Record<string, unknown>) => asRoute(async () => {
      const returned = parseReturned(input.text);
      if (!returned) throw new Refused(422, "This is not a code from Your Canvas's sign-in page.", { code: "mcp sign-in code invalid" });
      tidyPending();
      const p = pending.get(returned.state);
      if (!p || p.device !== device) throw new Refused(409, "This code belongs to no sign-in this device started that is still open. Start the sign-in again.", { code: "mcp sign-in unknown" });
      pending.delete(returned.state);
      if (returned.error !== undefined || returned.code === undefined) {
        const error = errorCode(returned.error);
        throw new Refused(422, "The provider did not sign you in.", { code: "mcp sign-in refused", ...(error ? { error } : {}) });
      }
      // The answer is from the provider the sign-in went to (RFC 9207), where it says so.
      if (returned.iss !== undefined ? withoutSlash(returned.iss) !== withoutSlash(p.found.issuer) : p.found.iss) {
        throw new Refused(422, "The answer did not come from the provider this sign-in went to.", { code: "mcp sign-in refused" });
      }
      if ((signInGenerations.get(p.account) ?? 0) !== p.generation) throw new Refused(409, "The server's settings changed during the sign-in. Start it again.", { code: "mcp sign-in unknown" });
      const before = read();
      const was = before.servers[p.account];
      const fetch = oauthFetch(was?.url === p.url ? was : undefined);
      const client = clientOf(before, { issuer: p.found.issuer, client: p.client.kind, clientId: p.client.id });
      let tokens: Tokens;
      try {
        tokens = await tokenRequest(fetch, {
          token: p.found.token, secretBy: p.found.secretBy, now: now(), client,
          form: { grant_type: "authorization_code", code: returned.code, redirect_uri: RETURN_ADDRESS, code_verifier: p.verifier, resource: p.found.resource },
        });
      } catch (error) {
        if (!(error instanceof TokenRefused)) throw error;
        if (error.error === "invalid_client" && p.client.kind === "registered") dropRegistration(p.found.issuer, p.client.id);
        throw new Refused(422, "The provider did not take the code.", { code: "mcp sign-in refused", ...(error.error ? { error: error.error } : {}) });
      }
      const email = p.claim ? claimedEmail(tokens.idToken, { issuer: p.found.issuer, clientId: p.client.id, now: now() }) : undefined;
      if (p.claim && (email === undefined || (p.claim.name !== undefined && p.claim.name !== email))) {
        if (p.found.revocation) await revokeBoth(fetch, { revocation: p.found.revocation, secretBy: p.found.secretBy }, client, tokens);
        if (email === undefined) {
          log(`A sign-in to the MCP server ${p.account} was refused: its provider named no verified email for the account.`);
          throw new Refused(422, "The provider did not say which account signed in.", { code: "mcp sign-in refused" });
        }
        log(`A sign-in to the MCP server ${p.account} was refused: it is of another account than the account's email says.`);
        throw new Refused(422, "This is another account. Add it as a new one.", { code: "mcp other account" });
      }
      const all = read();
      const now_ = all.servers[p.account];
      if ((signInGenerations.get(p.account) ?? 0) !== p.generation) throw new Refused(409, "The server's settings changed during the sign-in. Start it again.", { code: "mcp sign-in unknown" });
      const grant: Grant = {
        issuer: withoutSlash(p.found.issuer), resource: p.found.resource, token: p.found.token,
        ...(p.found.revocation ? { revocation: p.found.revocation } : {}), secretBy: p.found.secretBy,
        client: p.client.kind, clientId: p.client.id, access: tokens.access,
        ...(tokens.refresh !== undefined ? { refresh: tokens.refresh } : {}), ...(tokens.expiresAt !== undefined ? { expiresAt: tokens.expiresAt } : {}),
        ...(email !== undefined ? { email } : {}), id: randomUUID(), signedInAt: iso(now()),
      };
      const kept: Kept = { url: p.url, signIn: grant, ...(now_?.url === p.url && now_.home ? { home: true as const } : {}), savedAt: iso(now()) };
      all.servers[p.account] = kept;
      write(all);
      dropPending(p.account);
      log(`The MCP server ${p.account} was signed in to at ${grant.issuer} from the device ${device}${email !== undefined ? ", with the account's email checked" : ""}.`);
      return shown(p.account, kept);
    }),

    signOut: (account: string) => asRoute(async () => {
      await refreshing.get(account)?.catch(() => {});
      dropPending(account);
      const all = read();
      const kept = all.servers[account];
      if (!kept?.signIn) throw new Refused(409, "This server is not signed in to.", { code: "mcp needs sign-in" });
      const grant = kept.signIn;
      delete kept.signIn;
      kept.savedAt = iso(now());
      write(all);
      const revoked = grant.revocation && !grant.ended ? await revokeBoth(oauthFetch(kept), { revocation: grant.revocation, secretBy: grant.secretBy }, clientOf(all, grant), grant) : false;
      return { ...shown(account, kept), revoked };
    }),

    setClient(account: string, input: Record<string, unknown>): ShownClient {
      const issuer = issuerOf(input.issuer);
      const id = input.clientId;
      const secret = input.clientSecret;
      const word = (v: unknown, max: number) => typeof v === "string" && v.length > 0 && v.length <= max && !/[\s\p{Cc}\u2028\u2029]/u.test(v);
      if (!word(id, 512) || (secret !== undefined && secret !== null && !word(secret, 4096))) {
        throw new Refused(422, "A client id is one word of at most 512 characters, a secret one of at most 4096.", { code: "mcp client invalid" });
      }
      const all = read();
      const had = all.clients[issuer];
      const servers = had?.id === id ? [...new Set([...(had.servers ?? []), account])] : [account];
      all.clients[issuer] = { id: id as string, ...(typeof secret === "string" ? { secret } : {}), servers, savedAt: iso(now()) };
      write(all);
      return shownClient(issuer, all.clients[issuer]!);
    },

    removeClient(input: Record<string, unknown>): { issuer: string } {
      const issuer = issuerOf(input.issuer);
      const all = read();
      if (!Object.hasOwn(all.clients, issuer)) throw new Refused(404, "Your home keeps no client of yours for this provider.", { code: "no mcp client kept" });
      delete all.clients[issuer];
      write(all);
      return { issuer };
    },
  };
}

function issuerOf(typed: unknown): string {
  let url: URL | undefined;
  try {
    url = typeof typed === "string" && typed.length <= MAX_URL ? new URL(typed) : undefined;
  } catch {}
  if (!url || url.protocol !== "https:" || url.username || url.password || url.hash || url.search) {
    throw new Refused(422, "Give the provider as its address, starting with https://.", { code: "mcp address invalid" });
  }
  return withoutSlash(url.href);
}

export type McpServers = ReturnType<typeof mcpServers>;

function parametersOf(typed: unknown): Record<string, string> {
  const entries = typed && typeof typed === "object" && !Array.isArray(typed) ? Object.entries(typed) : undefined;
  if (!entries || entries.length > 10 || !entries.every(([k, v]) => /^[a-z][a-z0-9_]{0,39}$/.test(k) && !OWN_PARAMETERS.includes(k) && typeof v === "string" && v.length <= 200)) {
    throw new Refused(422, "authorize is at most 10 of the provider's own parameters, each a word and a text of at most 200 characters.");
  }
  return Object.fromEntries(entries) as Record<string, string>;
}

function scopesOf(typed: unknown): string[] {
  if (!Array.isArray(typed) || typed.length > 20 || !typed.every((s) => typeof s === "string" && s.length > 0 && s.length <= 200 && !/[\s\p{Cc}]/u.test(s))) {
    throw new Refused(422, "scopes are at most 20 words of at most 200 characters.");
  }
  return typed;
}

function claimOf(input: Record<string, unknown>, refuse = (why: string): Error => new NotSent("mcp request refused", why)): { name?: string } | undefined {
  if (input.claim === undefined) return undefined;
  if (input.claim !== "email") throw refuse("claim is \"email\".");
  const name = input.name ?? undefined;
  if (name === undefined) return {};
  if (typeof name !== "string" || !name || name.length > 320) throw refuse("name is the account's name.");
  return { name: name.toLowerCase() };
}

function requestId(body: string): unknown {
  try {
    const message = JSON.parse(body);
    return message && typeof message === "object" && !Array.isArray(message) && "method" in message ? message.id : undefined;
  } catch {
    return undefined;
  }
}
