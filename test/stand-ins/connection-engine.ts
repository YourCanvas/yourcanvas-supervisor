import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { parseArgs } from "node:util";
import { createRequire } from "node:module";
import { isPublicKey, protocolDiffers, PROTOCOL_HEADER, readSignatureHeaders, verifyRequest, withinClockWindow } from "@yourcanvas/protocol/signing";
import { drifted, engineAnswerDrift, engineBodyRefusal, engineEventDrift } from "./contract.ts";

const OPENAPI = createRequire(import.meta.url)("@yourcanvas/protocol/contracts/openapi.json");
const { values } = parseArgs({ options: { "host-key": { type: "string" }, "port-file": { type: "string" }, events: { type: "string" }, "late-ms": { type: "string" }, "stop-ms": { type: "string" }, port: { type: "string" } } });
const event = (what: string) => {
  try {
    appendFileSync(values.events!, `${Date.now()} connection engine ${what}\n`);
  } catch {}
};
if (!isPublicKey(values["host-key"])) {
  event("refused to start without a host key");
  console.error("The connection engine starts only with --host-key, the host key's public half.");
  process.exit(2);
}
const hostKey = values["host-key"];
const write = (file: string, text: string) => {
  writeFileSync(`${file}.new`, text);
  renameSync(`${file}.new`, file);
};
const startedAt = new Date().toISOString();
let keys: { id: string; publicKey: string; role: "person" | "engine" }[] | undefined;
let received = 0;
let holdKeys = false;
const keptAccounts = path.join(path.dirname(values.events!), "accounts.json");
const accounts: { id: string }[] = existsSync(keptAccounts) ? JSON.parse(readFileSync(keptAccounts, "utf8")) : [];
let failAccounts = 0;
const openStreams = new Map<http.ServerResponse, string>();

await new Promise((resolve) => setTimeout(resolve, Number(values["late-ms"] ?? 0)));
const json = (res: http.ServerResponse, status: number, data: unknown) => {
  const drift = engineAnswerDrift(res.req.method!, res.req.url!, status, data);
  if (drift) drifted(path.dirname(values.events!), drift);
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(data));
};

const sse = (type: string, data: unknown) => {
  const drift = engineEventDrift(type, data);
  if (drift) drifted(path.dirname(values.events!), drift);
  return `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
};

async function signer(req: http.IncomingMessage, url: string, body: Buffer): Promise<{ id: string; role: string } | { status: number; error?: string; coded?: object } | undefined> {
  const signed = readSignatureHeaders(req.headers);
  if (signed === "unsigned") return undefined;
  if (signed === "malformed") return { status: 401, error: "The request's signature headers are malformed." };
  const other = process.env.YCT_STAND_IN_PROTOCOL;
  const differs = other ? (req.headers[PROTOCOL_HEADER] === other ? undefined : { code: "protocol differs", sent: Number(req.headers[PROTOCOL_HEADER]) || null, reads: Number(other), oldest: Number(other) }) : protocolDiffers(req.headers);
  if (differs) return { status: 409, coded: differs };
  if (!keys && !(req.method === "PUT" && url === "/host/devices")) return { status: 503, error: "The engine has no key list from the host yet." };
  const publicKey = signed.device === "host" ? hostKey : keys?.find((k) => k.id === signed.device)?.publicKey;
  if (!publicKey) return { status: 401, error: "This device is not on the key list." };
  const ok = (await verifyRequest(publicKey, { method: req.method!, path: url, body }, signed)) && withinClockWindow(signed.time, Date.now());
  if (!ok) return { status: 401, error: "The signature does not match this request." };
  if (signed.device === "host") return { id: "host", role: "host" };
  const now = keys?.find((k) => k.id === signed.device && k.publicKey === publicKey);
  return now ? { id: now.id, role: now.role } : { status: 401, error: "This device is not on the key list." };
}

const action = (id: string, status: "pending" | "running", approvedBy: string | null) => ({
  id, status, account: "acc-1", source: "webmail", operation: "send-mail", digest: "d1", askedBy: "token:t1", askedAt: startedAt,
  expiresAt: "2099-01-01T00:00:00.000Z", fields: "{}", input: "{}", approvedBy, deniedBy: null, reason: null, reasonInput: null, detail: null, receipt: null,
  after: null, settledBy: null, askedAgain: null,
});

const server = http.createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c);
  const body = Buffer.concat(chunks);
  const url = req.url ?? "/";
  if (!url.startsWith("/stand-in/")) {
    const came = { method: req.method, url, headers: req.headers, body: createHash("sha256").update(body).digest("hex") };
    try {
      appendFileSync(path.join(path.dirname(values.events!), "requests"), `${JSON.stringify(came)}\n`);
    } catch {}
  }
  const own = { "set-cookie": "engine=1", "access-control-allow-origin": "*", "x-engine-own": "1", "cache-control": "no-store", etag: '"e1"', "content-security-policy": "default-src *" };
  const as = req.headers["yct-answer"];
  if (as === "html") return res.writeHead(200, { ...own, "content-type": "text/html" }).end("<!doctype html><script>alert('engine')</script>");
  if (as === "script") return res.writeHead(200, { ...own, "content-type": "text/javascript" }).end("alert('engine')");
  if (as === "json") return res.writeHead(200, { ...own, "content-type": "application/json; charset=utf-8" }).end('{"ok":true}');
  if (as === "none") return res.writeHead(200, own).end("<script>alert('engine')</script>");
  if (as === "png") return res.writeHead(200, { ...own, "content-type": "image/png", "x-content-type-options": "nosniff" }).end(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (url === "/health") {
    const dir = path.dirname(values.events!);
    const off = path.join(dir, "engine-clock-ms");
    if (existsSync(off)) res.setHeader("date", new Date(Date.now() + Number(readFileSync(off, "utf8"))).toUTCString());
    return json(res, 200, { version: "9.9.9", startedAt, store: "open" });
  }
  if (url === "/openapi.json") return json(res, 200, OPENAPI);
  if (req.method === "GET" && url === "/stand-in/keys") return json(res, 200, { keys: keys ?? null, received });
  if (req.method === "POST" && url === "/stand-in/hold-keys") return ((holdKeys = true), json(res, 200, null));
  if (req.method === "POST" && url === "/stand-in/remove-account") {
    const id = JSON.parse(body.toString()).id;
    accounts.splice(accounts.findIndex((a) => a.id === id), 1);
    write(keptAccounts, JSON.stringify(accounts));
    return json(res, 200, null);
  }
  if (req.method === "POST" && url === "/stand-in/fail-accounts") {
    failAccounts = JSON.parse(body.toString()).times;
    return json(res, 200, null);
  }
  if (req.method === "POST" && url === "/stand-in/accounts") {
    accounts.push({ source: "webmail", name: "Test mail", settings: {}, addedAt: "2026-12-03T09:00:00.000Z", ...JSON.parse(body.toString()) });
    write(keptAccounts, JSON.stringify(accounts));
    return json(res, 201, null);
  }
  const caller = await signer(req, url, body);
  if (caller && "status" in caller) return json(res, caller.status, caller.coded ?? { error: caller.error });
  const bad = engineBodyRefusal(req.method!, url, body);
  if (url === "/host/devices") {
    if (req.method !== "PUT" || caller?.role !== "host") return json(res, 401, { error: "Only the host key gives the key list." });
    if (bad) return json(res, 400, bad);
    if (holdKeys) return;
    const list = JSON.parse(body.toString());
    const valid = Array.isArray(list) && list.every((k) => typeof k?.id === "string" && k.id !== "host" && isPublicKey(k.publicKey) && (k.role === "person" || k.role === "engine"))
      && new Set(list.map((k) => k.id)).size === list.length && new Set(list.map((k) => k.publicKey)).size === list.length;
    if (!valid) return json(res, 400, { error: "That is not a key list." });
    keys = list;
    received++;
    event(`took key list ${received}: ${list.map((k: { id: string; role: string }) => `${k.id} ${k.role}`).join(", ") || "empty"}`);
    for (const [open, of] of openStreams) if (!list.some((k: { id: string }) => k.id === of)) open.end();
    return json(res, 200, { received });
  }
  if (url === "/accounts") {
    if (!caller || caller.role === "person") return json(res, 401, { error: "This request is not signed by the host or an engine." });
    if (failAccounts > 0) return (failAccounts--, json(res, 503, { error: "The stand-in refuses its list of accounts." }));
    return json(res, 200, accounts);
  }
  if (bad) return json(res, 400, bad);
  const id = /^\/(?:actions|sign-ins)\/([^/?]+)/.exec(url)?.[1];
  if (req.method === "GET" && /^\/actions\/[^/?]+$/.test(url)) return json(res, 200, action(decodeURIComponent(id!), "pending", null));
  if (req.method === "POST" && /^\/actions\/[^/]+\/approve(\?|$)/.test(url)) return json(res, 200, action(decodeURIComponent(id!), "running", caller?.id ?? null));
  if (req.method === "POST" && url === "/actions") return json(res, 201, action("a2", "pending", null));
  const switched = /^\/accounts\/([^/]+)\/operations\/([^/]+?)(\/grant)?$/.exec(url);
  if (switched && req.method === "GET" && switched[3]) {
    const fields = { account: { id: switched[1], name: "anna@webmail.test", source: "webmail" }, digest: "d1", engine: "stand-in", grantedAt: startedAt, kind: "standing", mode: "free", operation: switched[2] };
    return json(res, 200, { fields: JSON.stringify(fields) });
  }
  if (switched && req.method === "PUT" && !switched[3]) {
    const asked = JSON.parse(body.toString("utf8"));
    return json(res, 200, { account: switched[1], operation: switched[2], on: asked.on ?? true, mode: asked.mode ?? "ask" });
  }
  if (req.method === "POST" && /^\/sign-ins\/[^/]+\/fill$/.test(url)) return json(res, 200, { id: decodeURIComponent(id!), source: "webmail", state: "open", startedAt });
  if (["/echo", "/mcp", "/screen", "/host/"].some((p) => url.startsWith(p))) {
    return json(res, 200, { method: req.method, url, headers: req.headers, body: createHash("sha256").update(body).digest("hex") });
  }
  if (url === "/events?open=1") {
    if (!caller) return json(res, 401, { error: "This request is not signed by a paired device." });
    openStreams.set(res, caller.id);
    res.on("close", () => openStreams.delete(res));
    res.writeHead(200, { "content-type": "text/event-stream" });
    return void res.write(": open\n\n");
  }
  if (url === "/events") {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(sse("action pending", { id: "a1", account: "acc-1", operation: "send-mail" }));
    setTimeout(() => res.end(sse("run finished", { kind: "action", action: "a1", account: "acc-1", operation: "send-mail", outcome: "done" })), 100);
    return;
  }
  json(res, 404, { error: `There is no ${req.method} ${url}.` });
});
server.on("upgrade", (req, socket) => {
  if (req.headers["yct-answer"] === "html") return socket.end("HTTP/1.1 200 OK\r\ncontent-type: text/html\r\nset-cookie: engine=1\r\n\r\n<script>alert('engine')</script>");
  if (req.headers["yct-answer"] === "headers") {
    const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSet-Cookie: engine=1\r\nX-Engine-Own: 1\r\n\r\n`);
    return socket.pipe(socket);
  }
  const origin = req.headers.origin;
  if (origin !== undefined && new URL(origin).host !== req.headers.host) return socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
  if (req.headers["yct-answer"] === "echo-head") {
    const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    const head = Object.entries(req.headers).map(([name, value]) => `${name}: ${value}`).join("\n");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n${head}\n`);
    return void socket.pipe(socket);
  }
  const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.pipe(socket);
});
server.listen(Number(values.port ?? 0), "127.0.0.1", () => {
  write(values["port-file"]!, String((server.address() as AddressInfo).port));
  event("listens");
});
process.on("SIGTERM", () => {
  event("asked to stop");
  server.close();
  server.closeAllConnections();
  setTimeout(() => {
    event("closed its browsers");
    process.exit(0);
  }, Number(values["stop-ms"] ?? 0));
});
