import { createReadStream, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import http, { type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import https from "node:https";
import net, { type AddressInfo } from "node:net";
import tls, { type SecureContext } from "node:tls";
import path from "node:path";
import { pipeline, type Duplex } from "node:stream";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import type { Field } from "./logins.ts";
import type { AddressList } from "./home-addresses.ts";
import { FEEDBACK } from "@yourcanvas/protocol/diagnosis";
import { mayConnect } from "@yourcanvas/protocol/socket-folder";
import { HEADERS, PROTOCOL_HEADER, protocolDiffers } from "@yourcanvas/protocol/signing";
import type { ConnectSide, ConnectView } from "./connect.ts";
import type { Device, ShownDevice } from "./devices.ts";
import { checkPersonSignature, Refused, refuseOtherProtocol } from "./signing.ts";

interface FrontDoorParts {
  cert: string;
  key: string;
  port: number;
  network: boolean;
  hosts: (fresh?: boolean) => readonly string[];
  client: string | null;
  connectionEngine: () => string | undefined;
  assistantSocket: string;
  find: (id: string) => Device | undefined;
  devices: {
    pair: (input: Record<string, unknown>, way: ReturnType<typeof wayOf>["way"]) => Promise<ShownDevice>;
    list: () => DevicesAnswer;
    code: (device: string) => { code: string; expiresAt: string };
    revoke: (device: string, id: string) => Promise<ShownDevice>;
  };
  state: (device: string) => Promise<unknown>;
  addresses: (device: string, local: boolean, input?: Record<string, unknown>) => Promise<AddressList>;
  locked: () => boolean;
  encryption: EncryptionRoutes;
  fillAsked: (device: string, account: string, field: Field) => void;
  logins: {
    list: () => unknown;
    save: LoginRoute;
    replace: LoginRoute;
    remove: LoginRoute;
  };
  mail?: { list: () => unknown } & Record<(typeof MAIL_ROUTES)[number], LoginRoute>;
  mcp: { list: () => unknown } & Record<(typeof MCP_ROUTES)[number], LoginRoute>;
  account: {
    view: () => Promise<unknown>;
    start: (device: string) => Promise<unknown>;
    signOut: (device: string) => Promise<unknown>;
  };
  galleryIndex: () => Promise<{ body: Buffer; gzip: Buffer; etag: string }>;
  galleryIcon: (id: string, v: string) => Promise<{ bytes: Buffer; type: string } | undefined>;
  galleryLikes: {
    likes: () => Promise<unknown>;
    like: LoginRoute;
    report: LoginRoute;
  };
  feedback: (device: string, input: { text: string; diagnosis?: string; app?: string; platform?: string }) => Promise<void>;
  updates: {
    update: (device: string) => Promise<unknown>;
    check: () => Promise<{ outcome: LookOutcome }>;
    restore: (device: string, input: Record<string, unknown>, answered: Promise<void>) => Promise<unknown>;
    restart: (device: string, input: Record<string, unknown>, answered: Promise<void>) => Promise<unknown>;
    log: () => unknown;
  };
  connect: {
    side: () => ConnectSide | undefined;
    view: () => ConnectView;
    on: (device: string) => Promise<ConnectView>;
    off: (device: string) => Promise<ConnectView>;
  };
  startedAt: number;
  log: (line: string) => void;
}

export interface DevicesAnswer {
  devices: ShownDevice[];
  resetAt: string | null;
  keysChanged: { at: string; reason: string } | null;
}

type EncryptionRoutes = Record<string, (device: string, input: Record<string, unknown>, progress: Progress) => Promise<unknown>>;
export type LookOutcome = "ok" | "failed" | "unavailable";

export type Progress = (type: string, data?: Record<string, unknown>) => void;
type LoginRoute = (device: string, input: Record<string, unknown>) => Promise<unknown>;

const MAIL_ROUTES = ["check", "save", "replace", "remove", "oauth/start", "oauth/finish"] as const;
const MCP_ROUTES = ["set", "remove", "discover", "sign-in", "sign-in/finish", "sign-out", "client", "client/remove"] as const;

interface EngineRoute { method: string; path: string; pattern: RegExp; open: boolean; types: ReadonlySet<string> }

interface OpenApi {
  security?: unknown[];
  paths: Record<string, Record<string, { security?: unknown[]; responses?: Record<string, { $ref?: string; content?: Record<string, unknown> }> }>>;
  "x-supervisor": { paths: Record<string, Record<string, { security?: unknown[]; "x-upgrade"?: true; "x-core"?: true }>> };
  components?: { responses?: Record<string, { content?: Record<string, unknown> }> };
}

function engineRoutes(contract: OpenApi): EngineRoute[] {
  const routes: EngineRoute[] = [];
  for (const [route, operations] of Object.entries(contract.paths)) {
    if (/^\/(host|view)(\/|$)/.test(route)) continue;
    const pattern = new RegExp(`^${route.split("/").map((part) => /^\{[^}]+\}$/.test(part) ? "[^/]+" : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("/")}$`);
    for (const [method, operation] of Object.entries(operations)) {
      const types = new Set<string>();
      for (const answer of Object.values(operation.responses ?? {})) {
        const shown = answer.$ref ? contract.components?.responses?.[answer.$ref.split("/").pop()!] : answer;
        for (const type of Object.keys(shown?.content ?? {})) types.add(type);
      }
      routes.push({ method: method.toUpperCase(), path: route, pattern, open: (operation.security ?? contract.security ?? []).length === 0, types });
    }
  }
  return routes;
}

const CONTRACT: OpenApi = createRequire(import.meta.url)("@yourcanvas/protocol/contracts/openapi.json");

export const ENGINE_ROUTES = engineRoutes(CONTRACT);

function engineRoute(method: string, pathname: string): EngineRoute | "no path" | "no method" {
  const there = ENGINE_ROUTES.filter((r) => r.pattern.test(pathname));
  return there.find((r) => r.method === method) ?? (there.length ? "no method" : "no path");
}

const UPGRADE_HEADERS = ["upgrade", "connection", "sec-websocket-accept", "sec-websocket-protocol", "sec-websocket-extensions"];

export interface Route {
  method: string;
  path: string;
  open?: true;
  upgrade?: true;
  core?: true;
}

export const ROUTES: readonly Route[] = Object.entries(CONTRACT["x-supervisor"].paths).flatMap(([route, operations]) =>
  Object.entries(operations).map(([method, op]) => ({
    method: method.toUpperCase(), path: route,
    ...((op.security ?? CONTRACT.security ?? []).length === 0 ? { open: true as const } : {}),
    ...(op["x-upgrade"] ? { upgrade: true as const } : {}),
    ...(op["x-core"] ? { core: true as const } : {}),
  })));

const ROUTE_PATTERNS = new Map(ROUTES.map((r) => [r, new RegExp(`^${r.path.split("/").map((part) =>
  /^\{\w+\+\}$/.test(part) ? ".+" : /^\{\w+\}$/.test(part) ? "[^/]+" : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("/")}$`)]));

export function doorRoute(method: string, pathname: string, upgrade = false): Route | "no path" | "no method" {
  const there = ROUTES.filter((r) => !r.upgrade === !upgrade && ROUTE_PATTERNS.get(r)!.test(pathname));
  return there.find((r) => r.method === method) ?? (there.length ? "no method" : "no path");
}

const FILL = /^\/sign-ins\/[^/]+\/fill$/;

const homeOlder = (status: 404 | 405, method: string | undefined, pathname: string) => new Refused(status, `There is no ${method} ${pathname}.`, { code: "home older" });

const speaks = (req: IncomingMessage) => req.headers[PROTOCOL_HEADER] !== undefined || Object.values(HEADERS).some((name) => req.headers[name] !== undefined);

export const LOCKED = "Your home is locked. Unlock it with your password.";

const NOT_A_PATH = "This address is not a valid path.";
function readable<T>(read: () => T): T {
  try {
    return read();
  } catch {
    throw new Refused(400, NOT_A_PATH);
  }
}

const MAX_BODY = 1 << 20;
const HOP_BY_HOP = new Set(["connection", "keep-alive", "transfer-encoding", "te", "trailer", "upgrade", "proxy-authorization", "proxy-authenticate", "proxy-connection"]);
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json", ".map": "application/json", ".svg": "image/svg+xml",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".ico": "image/x-icon",
  ".woff2": "font/woff2", ".woff": "font/woff", ".wasm": "application/wasm", ".txt": "text/plain; charset=utf-8",
  ".webmanifest": "application/manifest+json",
};
const INTERFACE: { commands: Record<string, { "x-host"?: boolean }> } = createRequire(import.meta.url)("@yourcanvas/protocol/contracts/interface.json");
export const DEVICE_COMMANDS: ReadonlySet<string> = deviceCommands(INTERFACE);
const HOST_COMMANDS: ReadonlySet<string> = new Set(Object.keys(INTERFACE.commands).filter((name) => INTERFACE.commands[name]!["x-host"] === true));
function deviceCommands(contract: { commands: Record<string, { "x-host"?: boolean }> }): Set<string> {
  return new Set(Object.entries(contract.commands).filter(([name, c]) => name !== "events" && c["x-host"] !== true).map(([name]) => name));
}
const STATUS_OF: Record<string, number> = { "bad request": 400, invalid: 422, "not found": 404, refused: 409, unavailable: 503, internal: 500 };

const engineRefusal = (error: { kind?: string; message?: string; code?: string } | undefined) =>
  error?.code !== undefined ? error : { error: error?.message, kind: error?.kind };

const send = (res: ServerResponse, status: number, data: unknown, headers: Record<string, string> = {}) => {
  if (res.headersSent) return void res.end();
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
  res.end(JSON.stringify(data));
};

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new Refused(413, "The request body is too large.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function jsonObject(body: Buffer): Record<string, unknown> {
  if (!body.length) return {};
  let input: unknown;
  try {
    input = JSON.parse(body.toString("utf8"));
  } catch {
    throw new Refused(400, "The request body is not valid JSON.");
  }
  if (typeof input !== "object" || input === null || Array.isArray(input)) throw new Refused(400, "The request body must be a JSON object.");
  return input as Record<string, unknown>;
}

function passOn(headers: IncomingHttpHeaders): Record<string, string | string[]> {
  const named = new Set(String(headers.connection ?? "").toLowerCase().split(",").map((h) => h.trim()));
  const out: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined && !HOP_BY_HOP.has(name) && !named.has(name)) out[name] = value;
  }
  return out;
}

export const CLIENT_POLICY = [
  "default-src 'none'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob:", "media-src blob:", "font-src 'self'",
  "connect-src 'self'", "manifest-src 'self'", "frame-src 'none'", "object-src 'none'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
].join("; ");
const ANSWER_POLICY = "default-src 'none'; frame-ancestors 'none'; sandbox";

/**
 * Neither is an origin a browser can be on: iOS's is the app's own scheme, Android's a name under `.invalid`, which
 * never resolves.
 */
export const APP_ORIGINS: ReadonlySet<string> = new Set(["capacitor://localhost", "https://app.yourcanvas.invalid"]);

export const FIRST_REQUEST_MS = 15_000;

const viaConnect = new WeakMap<net.Socket, { phone: string; first: NodeJS.Timeout }>();
const markOf = (socket: net.Socket) => viaConnect.get((socket as net.Socket & { _parent?: net.Socket })._parent ?? socket);

function wayOf(socket: net.Socket): { way: "connect"; phone: string } | { way: "direct" } {
  const mark = markOf(socket);
  return mark ? { way: "connect", phone: mark.phone } : { way: "direct" };
}

function takesGzip(header: string | undefined): boolean {
  const weights = new Map((header ?? "").split(",").map((part) => {
    const [name, ...params] = part.split(";").map((p) => p.trim().toLowerCase());
    const q = params.find((p) => p.startsWith("q="));
    return [name, q ? Number(q.slice(2)) : 1] as const;
  }));
  const q = weights.get("gzip") ?? weights.get("*") ?? 0;
  return q > 0;
}

const ANSWER_HEADERS = ["content-type", "cache-control", "etag", "last-modified", "retry-after"];

function partOf(target: string): "client index" | "client file" | "supervisor" | "assistant" | "connection engine" {
  const { pathname } = new URL(target, "http://engine");
  if (pathname === "/") return "client index";
  if (pathname.startsWith("/client/")) return "client file";
  if (pathname === "/supervisor" || pathname.startsWith("/supervisor/")) return "supervisor";
  if (pathname === "/assistant" || pathname.startsWith("/assistant/")) return "assistant";
  return "connection engine";
}

export const FAST_READS: ReadonlySet<string> = new Set([
  "health", "canvas.list", "canvas.get", "library.list", "tile.list", "proposal.list", "source-proposal.list", "task.list",
  "task.get", "conversation.list", "conversation.get", "sign-in.status", "sign-in.list", "default.get", "name.get", "run.list",
  "run.get", "result.get", "notes.get", "queue", "instructions.get", "memory.list", "memory.export",
]);
export const FAST_READ_MS = 10_000;

export function askAssistant(socket: string, command: string, input: unknown, withinMs?: number): Promise<{ first: Record<string, any>; conn: net.Socket; rest: string }> {
  if (!mayConnect(socket)) return Promise.reject(new Refused(503, "The assistant engine cannot be reached right now.", { code: "engine unreachable", engine: "assistant engine" }));
  return new Promise((resolve, reject) => {
    const conn = net.connect(socket);
    conn.setEncoding("utf8");
    let text = "";
    const fail = () => reject(new Refused(503, "The assistant engine cannot be reached right now.", { code: "engine unreachable", engine: "assistant engine" }));
    const late = withinMs === undefined ? undefined : setTimeout(() => (conn.destroy(), fail()), withinMs);
    conn.on("error", fail);
    conn.on("close", () => clearTimeout(late));
    conn.on("connect", () => conn.write(`${JSON.stringify({ command, input })}\n`));
    const onData = (data: Buffer) => {
      text += data;
      const end = text.indexOf("\n");
      if (end < 0) return;
      clearTimeout(late);
      conn.off("data", onData);
      conn.off("error", fail);
      conn.off("end", fail);
      conn.on("error", () => {});
      try {
        resolve({ first: JSON.parse(text.slice(0, end)), conn, rest: text.slice(end + 1) });
      } catch {
        conn.destroy();
        reject(new Refused(502, "The assistant engine answered with something that is not JSON.", { code: "engine unreachable", engine: "assistant engine" }));
      }
    };
    conn.on("data", onData);
    conn.on("end", fail);
  });
}

/** Vite's `assets/<name>-<hash>.<ext>`: it never changes. */
const HASHED = /^assets\/[^/]+-[A-Za-z0-9_-]{8,}\.[a-z0-9]+$/;
const COMPRESSES = new Set([".html", ".js", ".mjs", ".css", ".json", ".map", ".svg", ".txt", ".wasm", ".webmanifest"]);
const gzipped = new Map<string, { stamp: string; bytes: Promise<Buffer> }>();
const gzipOf = (full: string, stamp: string): Promise<Buffer> => {
  const kept = gzipped.get(full);
  if (kept?.stamp === stamp) return kept.bytes;
  const bytes = promisify(gzip)(readFileSync(full));
  gzipped.set(full, { stamp, bytes });
  bytes.catch(() => gzipped.delete(full));
  return bytes;
};

async function sendClientFile(req: IncomingMessage, res: ServerResponse, folder: string | null, file: string): Promise<void> {
  if (!folder) {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
    return void res.end("No client is installed on this supervisor.\n");
  }
  const root = path.resolve(folder);
  const full = path.resolve(root, file);
  const found = full.startsWith(root + path.sep) ? statSync(full, { throwIfNoEntry: false }) : undefined;
  if (!found?.isFile()) return send(res, 404, { error: "There is no such file of the client." });
  const { size, mtimeMs } = found;
  const stamp = `${size.toString(36)}-${Math.trunc(mtimeMs).toString(36)}`;
  const ext = path.extname(full).toLowerCase();
  const compresses = COMPRESSES.has(ext);
  const zip = compresses && takesGzip(req.headers["accept-encoding"]);
  const headers: Record<string, string> = {
    "content-type": TYPES[ext] ?? "application/octet-stream",
    "cache-control": HASHED.test(path.relative(root, full).split(path.sep).join("/")) ? "max-age=31536000, immutable" : "no-cache",
    "content-security-policy": CLIENT_POLICY,
    etag: `"${stamp}${zip ? "-gzip" : ""}"`,
    ...(compresses ? { vary: [res.getHeader("vary"), "accept-encoding"].filter(Boolean).join(", ") } : {}),
  };
  const known = String(req.headers["if-none-match"] ?? "").split(",").map((tag) => tag.trim().replace(/^W\//, ""));
  if (known.includes(headers.etag) || known.includes("*")) return void res.writeHead(304, headers).end();
  if (!zip) {
    res.writeHead(200, { ...headers, "content-length": String(size) });
    return void createReadStream(full).pipe(res);
  }
  const bytes = await gzipOf(full, stamp);
  res.writeHead(200, { ...headers, "content-encoding": "gzip", "content-length": String(bytes.length) }).end(bytes);
}

export async function startFrontDoor(p: FrontDoorParts, { firstRequestMs = FIRST_REQUEST_MS } = {}): Promise<{
  port: number;
  handOver(socket: net.Socket, phone: string): void;
  secure(pair: { cert: string; key: string }): void;
  close(): Promise<void>;
  endStreams(): void;
  endStreamsOf(device: string): void;
}> {
  const engineHost = `localhost:${p.port}`;
  const streams = new Map<ServerResponse, string>();
  let resets = 0;
  const revoked = new Set<string>();
  const endStreamsOf = (device: string) => {
    revoked.add(device);
    for (const [res, of] of streams) if (of === device) res.end();
  };
  const nonces = new Map<string, number>();
  const knownHost = (req: IncomingMessage) => {
    const host = req.headers.host?.toLowerCase();
    if (host === undefined) return false;
    if (markOf(req.socket)) return host === p.connect.side()?.host;
    const named = (fresh: boolean) => p.hosts(fresh).some((h) => h.toLowerCase() === host);
    return named(false) || named(true);
  };
  const sawRequest = (req: IncomingMessage, res?: ServerResponse) => {
    const mark = markOf(req.socket);
    if (!mark) return;
    const met = () => clearTimeout(mark.first);
    if (req.headers["content-length"] === undefined && req.headers["transfer-encoding"] === undefined) return met();
    req.once("end", met);
    res?.once("finish", met);
  };

  const signed = (req: IncomingMessage, body: Buffer) => checkPersonSignature({ method: req.method!, path: req.url ?? "/", body, headers: req.headers }, p.find, nonces, { notBefore: p.startedAt });

  async function assistant(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const born = resets;
    const command = url.pathname.slice("/assistant/".length);
    if (command === "events" ? req.method !== "GET" : !DEVICE_COMMANDS.has(command) && !HOST_COMMANDS.has(command)) {
      throw homeOlder(command === "events" ? 405 : 404, req.method, url.pathname);
    }
    const body = await readBody(req);
    const device = await signed(req, body);
    if (command === "events") {
      const after = url.searchParams.get("after");
      if (after !== null && !/^\d{1,16}$/.test(after)) throw new Refused(400, "after must be a time in milliseconds.");
      const { first, conn, rest } = await askAssistant(p.assistantSocket, "events", after === null ? {} : { after: Number(after) }, FAST_READ_MS);
      if (res.destroyed) return void conn.destroy();
      if (born !== resets) {
        conn.destroy();
        throw new Refused(401, "Pairing was reset on the host while this stream opened. Send it again.", { code: "pairing reset" });
      }
      if (revoked.has(device)) {
        conn.destroy();
        throw new Refused(401, "This device was revoked.", { code: "device revoked", at: null });
      }
      if (!first.ok) {
        conn.destroy();
        return send(res, STATUS_OF[first.error?.kind] ?? 502, engineRefusal(first.error));
      }
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      res.write(": open\n\n");
      let buffer = rest;
      const flush = () => {
        let end: number;
        while ((end = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 1);
          try {
            const event = JSON.parse(line);
            res.write(`id: ${event.id}\nevent: ${event.type}\ndata: ${line}\n\n`);
          } catch {}
        }
      };
      flush();
      const ping = setInterval(() => res.write(": ping\n\n"), 30_000).unref();
      conn.on("data", (d) => ((buffer += d), flush()));
      streams.set(res, device);
      conn.on("close", () => res.end());
      res.on("close", () => (clearInterval(ping), conn.destroy(), streams.delete(res)));
      return;
    }
    if (HOST_COMMANDS.has(command)) throw new Refused(404, `There is no ${req.method} ${url.pathname}.`);
    if (req.method !== "POST") throw new Refused(405, `Send ${command} as POST /assistant/${command}, its input as the JSON body.`);
    let input: unknown = {};
    if (body.length) {
      try {
        input = JSON.parse(body.toString("utf8"));
      } catch {
        throw new Refused(400, "The request body is not valid JSON.");
      }
    }
    const { first, conn } = await askAssistant(p.assistantSocket, command, input, FAST_READS.has(command) ? FAST_READ_MS : undefined);
    conn.destroy();
    if (first.ok) return send(res, 200, first.data ?? null);
    send(res, STATUS_OF[first.error?.kind] ?? 502, engineRefusal(first.error));
  }

  async function encryption(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const born = resets;
    const route = url.pathname.slice("/supervisor/".length);
    if (!Object.hasOwn(p.encryption, route)) throw homeOlder(404, req.method, url.pathname);
    const body = await readBody(req);
    const device = await signed(req, body);
    if (req.method !== "POST") throw new Refused(405, `Send it as POST ${url.pathname}, with a JSON object as its body.`);
    let input: unknown = {};
    if (body.length) {
      try {
        input = JSON.parse(body.toString("utf8"));
      } catch {
        throw new Refused(400, "The request body is not valid JSON.");
      }
    }
    if (typeof input !== "object" || input === null || Array.isArray(input)) throw new Refused(400, "The request body must be a JSON object.");
    let streaming = false;
    let refused = false;
    const progress: Progress = (type, data = {}) => {
      if (refused) return;
      if (!streaming) {
        if (revoked.has(device) || born !== resets) {
          refused = true;
          return send(res, 401, revoked.has(device) ? { code: "device revoked", at: null } : { code: "pairing reset" });
        }
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
        streams.set(res, device);
        res.on("close", () => streams.delete(res));
      }
      streaming = true;
      if (!res.writableEnded) res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    };
    try {
      const answer = await p.encryption[route](device, input as Record<string, unknown>, progress);
      if (refused) return;
      if (!streaming) return send(res, 200, answer);
    } catch (error) {
      if (refused) return;
      if (!streaming) throw error;
      if (!(error instanceof Refused)) p.log(`Something went wrong in a change of encryption: ${error instanceof Error ? error.message : String(error)}`);
      progress("stopped", error instanceof Refused && error.coded ? error.coded : { code: "internal", where: "supervisor" });
    }
    res.end();
  }

  async function connectRoutes(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const body = await readBody(req);
    const device = await signed(req, body);
    if (url.pathname === "/supervisor/connect") {
      if (req.method !== "GET") throw new Refused(405, "Connect is read with GET /supervisor/connect.");
      return send(res, 200, p.connect.view());
    }
    const what = url.pathname.slice("/supervisor/connect/".length);
    if (what !== "on" && what !== "off") throw homeOlder(404, req.method, url.pathname);
    if (req.method !== "POST") throw new Refused(405, `Send it as POST ${url.pathname}.`);
    jsonObject(body);
    send(res, 200, await p.connect[what](device));
  }

  async function logins(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const body = await readBody(req);
    const device = await signed(req, body);
    if (url.pathname === "/supervisor/logins") {
      if (req.method !== "GET") throw new Refused(405, "The saved logins are listed with GET /supervisor/logins.");
      return send(res, 200, p.logins.list());
    }
    const what = url.pathname.slice("/supervisor/logins/".length);
    if (what !== "save" && what !== "replace" && what !== "remove") throw homeOlder(404, req.method, url.pathname);
    if (req.method !== "POST") throw new Refused(405, `Send it as POST ${url.pathname}, with a JSON object as its body.`);
    send(res, 200, await p.logins[what](device, jsonObject(body)));
  }

  async function mail(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    if (!p.mail) throw homeOlder(404, req.method, url.pathname);
    const body = await readBody(req);
    const device = await signed(req, body);
    if (url.pathname === "/supervisor/mail") {
      if (req.method !== "GET") throw new Refused(405, "Saved mail accounts are listed with GET /supervisor/mail.");
      return send(res, 200, p.mail.list());
    }
    const what = url.pathname.slice("/supervisor/mail/".length) as (typeof MAIL_ROUTES)[number];
    if (!MAIL_ROUTES.includes(what)) throw homeOlder(404, req.method, url.pathname);
    if (req.method !== "POST") throw new Refused(405, `Send it as POST ${url.pathname}, with a JSON object as its body.`);
    send(res, 200, await p.mail[what](device, jsonObject(body)));
  }

  async function mcp(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const body = await readBody(req);
    const device = await signed(req, body);
    if (url.pathname === "/supervisor/mcp") {
      if (req.method !== "GET") throw new Refused(405, "What your home keeps for MCP servers is listed with GET /supervisor/mcp.");
      return send(res, 200, p.mcp.list());
    }
    const what = url.pathname.slice("/supervisor/mcp/".length) as (typeof MCP_ROUTES)[number];
    if (!MCP_ROUTES.includes(what)) throw homeOlder(404, req.method, url.pathname);
    if (req.method !== "POST") throw new Refused(405, `Send it as POST ${url.pathname}, with a JSON object as its body.`);
    send(res, 200, await p.mcp[what](device, jsonObject(body)));
  }

  async function updates(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const body = await readBody(req);
    const device = await signed(req, body);
    if (url.pathname === "/supervisor/log") {
      if (req.method !== "GET") throw new Refused(405, "The home's log is read with GET /supervisor/log.");
      return send(res, 200, p.updates.log());
    }
    if (req.method !== "POST") throw new Refused(405, `Send it as POST ${url.pathname}.`);
    const input = jsonObject(body);
    const answered = new Promise<void>((r) => res.once("close", r));
    if (url.pathname === "/supervisor/update/check") return send(res, 200, await p.updates.check());
    if (url.pathname === "/supervisor/restart") return send(res, 202, await p.updates.restart(device, input, answered));
    send(res, 202, url.pathname === "/supervisor/update" ? await p.updates.update(device) : await p.updates.restore(device, input, answered));
  }

  async function account(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const body = await readBody(req);
    const device = await signed(req, body);
    if (url.pathname === "/supervisor/account") {
      if (req.method !== "GET") throw new Refused(405, "The account is read with GET /supervisor/account.");
      return send(res, 200, await p.account.view());
    }
    const what = url.pathname.slice("/supervisor/account/".length);
    if (what !== "start" && what !== "sign-out") throw homeOlder(404, req.method, url.pathname);
    if (req.method !== "POST") throw new Refused(405, `Send it as POST ${url.pathname}.`);
    jsonObject(body);
    send(res, 200, what === "start" ? await p.account.start(device) : await p.account.signOut(device));
  }

  async function feedback(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readBody(req);
    const device = await signed(req, body);
    const input = jsonObject(body);
    const text = typeof input.text === "string" ? input.text.trim() : "";
    if (!text || text.length > FEEDBACK.textChars) throw new Refused(400, `The feedback's text is a string of 1 to ${FEEDBACK.textChars} characters.`);
    const optional = (field: string, most: number): string | undefined => {
      const value = input[field];
      if (value === undefined) return undefined;
      if (typeof value !== "string" || value.length > most) throw new Refused(400, `The feedback's ${field} is a string of at most ${most} characters.`);
      return value;
    };
    await p.feedback(device, { text, diagnosis: optional("diagnosis", FEEDBACK.diagnosisChars), app: optional("app", 32), platform: optional("platform", 64) });
    res.writeHead(204);
    res.end();
  }

  async function gallery(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const body = await readBody(req);
    const device = await signed(req, body);
    if (url.pathname === "/supervisor/gallery/likes") {
      if (req.method !== "GET") throw new Refused(405, "The likes are read with GET /supervisor/gallery/likes.");
      if (url.search) throw new Refused(400, "This route takes no question.");
      return send(res, 200, await p.galleryLikes.likes());
    }
    if (url.pathname === "/supervisor/gallery/like" || url.pathname === "/supervisor/gallery/report") {
      if (req.method !== "POST") throw new Refused(405, `Send it as POST ${url.pathname}, with a JSON object as its body.`);
      const what = url.pathname === "/supervisor/gallery/like" ? "like" : "report";
      return send(res, 200, await p.galleryLikes[what](device, jsonObject(body)));
    }
    if (url.pathname !== "/supervisor/gallery/index") throw homeOlder(404, req.method, url.pathname);
    if (req.method !== "GET") throw new Refused(405, "The list of widgets is read with GET /supervisor/gallery/index.");
    if (url.search) throw new Refused(400, "This route takes no question.");
    const index = await p.galleryIndex();
    const vary = [res.getHeader("vary"), "accept-encoding"].filter(Boolean).join(", ");
    const zip = takesGzip(req.headers["accept-encoding"]);
    const etag = zip ? index.etag.replace(/"$/, '-gzip"') : index.etag;
    const headers = { "cache-control": "private, no-cache", etag, vary };
    const known = String(req.headers["if-none-match"] ?? "").split(",").map((tag) => tag.trim().replace(/^W\//, ""));
    if (known.includes(etag) || known.includes("*")) return void res.writeHead(304, headers).end();
    const sent = zip ? index.gzip : index.body;
    res.writeHead(200, { ...headers, "content-type": "application/json", "content-length": String(sent.length), ...(zip ? { "content-encoding": "gzip" } : {}) }).end(sent);
  }

  /** Not signed: an <img> cannot sign, and it is a public picture. */
  async function icon(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    if (req.method !== "GET") throw new Refused(405, "An icon is read with GET /supervisor/gallery/icon/<source id>?v=<its sha256>.");
    const asked = [...url.searchParams];
    if (!(asked.length === 1 && asked[0]![0] === "v")) throw new Refused(400, "The one question this route takes is ?v=<the icon's sha256>, as the list of widgets names it.");
    let id: string | undefined;
    try {
      id = decodeURIComponent(url.pathname.slice("/supervisor/gallery/icon/".length));
    } catch {}
    const picture = id === undefined ? undefined : await p.galleryIcon(id, asked[0]![1]);
    if (!picture) throw new Refused(404, "The gallery's list names no such icon.");
    res.writeHead(200, {
      "content-type": picture.type, "content-length": String(picture.bytes.length),
      "cache-control": "public, max-age=31536000, immutable",
    }).end(picture.bytes);
  }

  async function devices(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const body = await readBody(req);
    if (url.pathname === "/supervisor/pair") {
      if (req.method !== "POST") throw new Refused(405, "A device pairs with POST /supervisor/pair, its name, key and code as the body.");
      return send(res, 201, await p.devices.pair(jsonObject(body), wayOf(req.socket).way));
    }
    const device = await signed(req, body);
    if (url.pathname === "/supervisor/devices") {
      if (req.method !== "GET") throw new Refused(405, "The devices are listed with GET /supervisor/devices.");
      return send(res, 200, p.devices.list());
    }
    if (url.pathname === "/supervisor/devices/code") {
      if (req.method !== "POST") throw new Refused(405, "A pairing code is asked for with POST /supervisor/devices/code.");
      jsonObject(body);
      return send(res, 200, p.devices.code(device));
    }
    const id = /^\/supervisor\/devices\/([^/]+)$/.exec(url.pathname)?.[1];
    if (id === undefined) throw homeOlder(404, req.method, url.pathname);
    if (req.method !== "DELETE") throw new Refused(405, `A device is revoked with DELETE ${url.pathname}.`);
    let named: string;
    try {
      named = decodeURIComponent(id);
    } catch {
      throw new Refused(404, "There is no paired device with this id.");
    }
    send(res, 200, await p.devices.revoke(device, named));
  }

  async function connectionEngine(req: IncomingMessage, res: ServerResponse, url: URL, route: EngineRoute): Promise<void> {
    if (route.open && !Object.values(HEADERS).some((name) => req.headers[name] !== undefined)) return toConnectionEngine(req, res, route);
    const body = await readBody(req);
    const device = await signed(req, body);
    if (req.method === "POST" && FILL.test(url.pathname)) {
      const { account, field } = jsonObject(body);
      if (typeof account === "string" && (field === "username" || field === "password")) p.fillAsked(device, account, field);
    }
    toConnectionEngine(req, res, route, body);
  }

  function toConnectionEngine(req: IncomingMessage, res: ServerResponse, route: EngineRoute, body?: Buffer): void {
    const address = p.connectionEngine();
    if (!address) return send(res, 503, { code: "engine unreachable", engine: "connection engine" });
    const { hostname, port } = new URL(address);
    const out = http.request({ host: hostname, port, method: req.method, path: req.url, headers: { ...passOn(req.headers), host: engineHost } }, (answer) => {
      if (res.destroyed) return void answer.destroy();
      const status = answer.statusCode ?? 502;
      const type = String(answer.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
      if (!(status === 204 || status === 304 || route.types.has(type))) {
        answer.destroy();
        p.log(`The connection engine answered ${req.method} ${route.path} as ${type || "no type"}, which its contract does not name; the front door gave a 502.`);
        return send(res, 502, { code: "internal", where: "connection engine" });
      }
      const headers: Record<string, string | string[]> = {};
      for (const name of ANSWER_HEADERS) if (answer.headers[name] !== undefined) headers[name] = answer.headers[name]!;
      res.writeHead(status, headers);
      pipeline(answer, res, () => {});
    });
    out.on("error", () => send(res, 502, { code: "engine unreachable", engine: "connection engine" }));
    res.on("close", () => out.destroy());
    if (body) out.end(body);
    else req.pipe(out);
  }

  let connectContext: { cert: string; context: SecureContext } | undefined;
  const SNICallback = (name: string, done: (error: Error | null, context?: SecureContext) => void) => {
    const side = p.connect.side();
    if (!side || name.toLowerCase() !== side.hostname) return done(null);
    if (connectContext?.cert !== side.cert) connectContext = { cert: side.cert, context: tls.createSecureContext({ cert: side.cert, key: side.key }) };
    done(null, connectContext.context);
  };

  const server = https.createServer({ cert: p.cert, key: p.key, SNICallback }, async (req, res) => {
    sawRequest(req, res);
    req.on("error", () => {});
    res.on("error", () => {});
    const origin = req.headers.origin;
    const app = origin !== undefined && APP_ORIGINS.has(origin);
    if (app) {
      res.setHeader("access-control-allow-origin", origin);
      res.setHeader("vary", "origin");
    }
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("content-security-policy", ANSWER_POLICY);
    try {
      if (!knownHost(req)) throw new Refused(421, "The front door does not answer at this address. Its operator names more in the configuration (frontDoor.names).");
      if (app && req.method === "OPTIONS" && req.headers["access-control-request-method"]) {
        res.writeHead(204, {
          "access-control-allow-methods": "GET, POST, PUT, DELETE",
          "access-control-allow-headers": String(req.headers["access-control-request-headers"] ?? ""),
          "access-control-max-age": "600",
        });
        return void res.end();
      }
      const target = req.url ?? "/";
      const url = readable(() => new URL(target, "http://engine"));
      readable(() => decodeURIComponent(url.pathname));
      const part = partOf(target);
      const route = part === "connection engine" ? engineRoute(req.method!, url.pathname) : doorRoute(req.method!, url.pathname);
      if (!(typeof route === "object" && "core" in route && route.core) && speaks(req)) refuseOtherProtocol(req.headers);
      const whileLocked = part === "client index" || part === "client file" || url.pathname === "/supervisor/state" || url.pathname === "/supervisor/unlock";
      if (p.locked() && !whileLocked) throw new Refused(423, LOCKED, { code: "home locked" });
      if (route === "no path" || route === "no method") throw homeOlder(route === "no path" ? 404 : 405, req.method, url.pathname);
      if (part === "connection engine") return await connectionEngine(req, res, url, route as EngineRoute);
      if (part === "assistant") return await assistant(req, res, url);
      if (url.pathname === "/supervisor/pair" || url.pathname === "/supervisor/devices" || url.pathname.startsWith("/supervisor/devices/")) return await devices(req, res, url);
      if (url.pathname === "/supervisor/logins" || url.pathname.startsWith("/supervisor/logins/")) return await logins(req, res, url);
      if (url.pathname === "/supervisor/mail" || url.pathname.startsWith("/supervisor/mail/")) return await mail(req, res, url);
      if (url.pathname === "/supervisor/mcp" || url.pathname.startsWith("/supervisor/mcp/")) return await mcp(req, res, url);
      if (url.pathname === "/supervisor/account" || url.pathname.startsWith("/supervisor/account/")) return await account(req, res, url);
      if (url.pathname === "/supervisor/feedback") return await feedback(req, res);
      if (url.pathname.startsWith("/supervisor/gallery/icon/")) return await icon(req, res, url);
      if (url.pathname === "/supervisor/gallery" || url.pathname.startsWith("/supervisor/gallery/")) return await gallery(req, res, url);
      if (url.pathname === "/supervisor/unlock" || url.pathname.startsWith("/supervisor/encryption/")) return await encryption(req, res, url);
      if (url.pathname === "/supervisor/connect" || url.pathname.startsWith("/supervisor/connect/")) return await connectRoutes(req, res, url);
      if (["/supervisor/update", "/supervisor/update/check", "/supervisor/restore", "/supervisor/restart", "/supervisor/log"].includes(url.pathname)) return await updates(req, res, url);
      if (url.pathname === "/supervisor/addresses") {
        const body = await readBody(req);
        const device = await signed(req, body);
        const local = !markOf(req.socket) && req.socket.remoteAddress === "127.0.0.1" && req.socket.localAddress === "127.0.0.1";
        return send(res, 200, await p.addresses(device, local, req.method === "POST" ? jsonObject(body) : undefined));
      }
      if (req.method !== "GET") throw homeOlder(405, req.method, url.pathname);
      if (part === "client index") return await sendClientFile(req, res, p.client, "index.html");
      if (part === "client file") return await sendClientFile(req, res, p.client, readable(() => decodeURIComponent(url.pathname.slice("/client/".length))));
      if (url.pathname === "/supervisor/health") return send(res, 200, { ok: true });
      if (url.pathname === "/supervisor/state") {
        const device = await signed(req, await readBody(req));
        return send(res, 200, await p.state(device));
      }
      throw homeOlder(404, req.method, url.pathname);
    } catch (error) {
      if (error instanceof Refused) {
        const later = error.retryAfter;
        return send(res, error.status, error.coded ?? { error: error.message }, later ? { "retry-after": String(later) } : undefined);
      }
      p.log(`Something went wrong in the front door: ${error instanceof Error ? error.message : String(error)}`);
      send(res, 500, { code: "internal", where: "supervisor" });
    }
  });

  const upgraded = new Set<Duplex>();
  server.on("upgrade", (req: IncomingMessage, client: Duplex, head: Buffer) => {
    clearTimeout(markOf(req.socket)?.first);
    client.on("error", () => {});
    upgraded.add(client);
    client.on("close", () => upgraded.delete(client));
    const refuse = (status: number, words: string) => client.end(`HTTP/1.1 ${status} ${words}\r\ncontent-type: text/plain\r\nconnection: close\r\n\r\n${words}\n`);
    const address = p.connectionEngine();
    if (!knownHost(req)) return refuse(421, "Misdirected Request");
    let pathname: string;
    try {
      pathname = new URL(req.url ?? "/", "http://engine").pathname;
      decodeURIComponent(pathname);
    } catch {
      return refuse(400, "Bad Request");
    }
    const coded = (status: number, words: string, body: object) => void client.end(`HTTP/1.1 ${status} ${words}\r\ncontent-type: application/json\r\nconnection: close\r\n\r\n${JSON.stringify(body)}`);
    const differs = speaks(req) ? protocolDiffers(req.headers) : undefined;
    if (differs) return coded(409, "Conflict", differs);
    if (p.locked()) return refuse(423, "Locked");
    if (typeof doorRoute(req.method!, pathname, true) === "string") return coded(404, "Not Found", { code: "home older" });
    const origin = req.headers.origin;
    if (origin !== undefined && !APP_ORIGINS.has(origin) && !(URL.canParse(origin) && new URL(origin).host === req.headers.host!.toLowerCase())) return refuse(403, "Forbidden");
    if (!address) return refuse(503, "Service Unavailable");
    const { hostname, port } = new URL(address);
    const engine = net.connect(Number(port), hostname, () => {
      const lines = [`${req.method} ${req.url} HTTP/1.1`, `Host: ${engineHost}`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        if (["host", "origin"].includes(req.rawHeaders[i]!.toLowerCase())) continue;
        lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      }
      engine.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (head.length) engine.write(head);
      let answer = Buffer.alloc(0);
      const onData = (data: Buffer) => {
        answer = Buffer.concat([answer, data]);
        const end = answer.indexOf("\r\n\r\n");
        if (end < 0) return answer.length > 16_384 ? void client.destroy() : undefined;
        engine.off("data", onData);
        const [status, ...headers] = answer.subarray(0, end).toString("latin1").split("\r\n");
        const code = /^HTTP\/1\.1 (\d{3})( [^\r\n]*)?$/.exec(status!)?.[1];
        if (code !== "101") return void client.end(`HTTP/1.1 ${code ?? "502"} ${http.STATUS_CODES[Number(code ?? 502)] ?? "Bad Gateway"}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n`);
        const kept = headers.filter((h) => UPGRADE_HEADERS.includes(h.slice(0, h.indexOf(":")).trim().toLowerCase()));
        client.write(`${status}\r\n${kept.join("\r\n")}\r\n\r\n`);
        client.write(answer.subarray(end + 4));
        engine.pipe(client);
        client.pipe(engine);
      };
      engine.on("data", onData);
    });
    engine.on("error", () => client.destroy());
    client.on("close", () => engine.destroy());
    engine.on("close", () => client.destroy());
  });
  server.on("clientError", (_e, socket) => socket.destroy());

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(p.port, p.network ? "0.0.0.0" : "127.0.0.1", resolve);
  });
  const handed = new Set<net.Socket>();
  return {
    port: (server.address() as AddressInfo).port,
    handOver(socket, phone) {
      const first = setTimeout(() => socket.destroy(), firstRequestMs);
      viaConnect.set(socket, { phone, first });
      handed.add(socket);
      socket.on("close", () => (clearTimeout(first), handed.delete(socket)));
      server.emit("connection", socket);
    },
    secure: (pair: { cert: string; key: string }) => server.setSecureContext(pair),
    endStreamsOf,
    endStreams: () => {
      resets++;
      for (const res of streams.keys()) res.end();
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
        for (const c of upgraded) c.destroy();
        for (const s of handed) s.destroy();
      }),
  };
}
