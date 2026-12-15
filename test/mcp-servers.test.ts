import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net, { type AddressInfo } from "node:net";
import path from "node:path";
import { test } from "node:test";
import { sealedPath } from "@yourcanvas/protocol/sealed";
import { homePaths } from "../src/home.ts";
import { mcpFile } from "../src/mcp-servers.ts";
import { holding, host } from "./support/host.ts";
import { testAuthority } from "./support/test-authority.ts";
import { testDir, until } from "./support/home.ts";

const KEY = `mcp-key-${randomBytes(8).toString("hex")}`;
const UNLOCK = `correct horse ${randomBytes(4).toString("hex")}`;

function engineAsks(home: string, request: Record<string, unknown>): Promise<any> {
  return new Promise((resolve, reject) => {
    let text = "";
    const c = net.connect(homePaths(home).logins, () => c.write(`${JSON.stringify(request)}\n`));
    c.setEncoding("utf8");
    c.on("data", (d) => (text += d));
    c.on("end", () => resolve(JSON.parse(text)));
    c.on("error", reject);
  });
}

interface Seen { method: string; path: string; headers: http.IncomingHttpHeaders; body: string }

async function server(t: test.TestContext, answer: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void, tls?: { cert: string; key: string }) {
  const seen: Seen[] = [];
  const handle = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    let body = "";
    for await (const c of req) body += c;
    seen.push({ method: req.method!, path: req.url!, headers: req.headers, body });
    answer(req, res, body);
  };
  const s = tls ? https.createServer(tls, handle) : http.createServer(handle);
  await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => (s.closeAllConnections(), s.close(() => resolve()))));
  return { port: (s.address() as AddressInfo).port, seen };
}

const json = (res: http.ServerResponse, value: unknown, headers: Record<string, string> = {}) =>
  res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "s1", ...headers }).end(JSON.stringify(value));

const INITIALIZE = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });

async function withServers(t: test.TestContext, limits?: { answerMs: number; pausedMs: number }) {
  const dir = testDir(t);
  const authority = testAuthority(dir);
  const files = { cert: path.join(dir, "mcp.pem"), key: path.join(dir, "mcp-key.pem") };
  authority.issue("mcp.example", files);
  const kinds: Record<string, "this-machine" | "elsewhere" | undefined> = { "mcp.example": undefined, "home.lan": "elsewhere", "self.example": "this-machine" };
  const h = await host(t, {
    options: { mcp: { lookup: async (name) => (name in kinds ? ["127.0.0.1"] : []), kindOf: (_ip, name) => (name in kinds ? kinds[name] : "this-machine"), ca: authority.cert, ...(limits ? { limits } : {}) } },
  });
  for (const id of ["m1", "m2"]) await h.standIn("accounts", { id });
  const phone = await h.device("phone");
  const route = (what: string, input?: unknown) => h.signed(phone, what === "list" ? "GET" : "POST", what === "list" ? "/supervisor/mcp" : `/supervisor/mcp/${what}`, input);
  return { ...h, phone, route, tls: { cert: readFileSync(files.cert, "utf8"), key: readFileSync(files.key, "utf8") } };
}

test("a person's device sets and removes what the host keeps for a server; no answer holds the key; plain and 0600 with the switch off", async (t) => {
  const h = await withServers(t);
  assert.deepEqual((await h.route("list")).json, { servers: [], clients: [] });
  const set = await h.route("set", { account: "m1", url: "https://mcp.example/mcp", key: KEY });
  assert.equal(set.status, 200, set.text);
  assert.deepEqual({ ...set.json, savedAt: undefined }, { account: "m1", url: "https://mcp.example/mcp", key: true, home: false, savedAt: undefined });
  assert.deepEqual((await h.route("set", { account: "m9", url: "https://mcp.example/mcp" })).json, { code: "no such account" });
  for (const url of ["ftp://mcp.example/", "https://mcp.example/#x", "https://mcp.example:0/", "not an address", 42]) {
    assert.deepEqual((await h.route("set", { account: "m1", url })).json, { code: "mcp address invalid" }, String(url));
  }
  for (const url of ["https://user:pw@mcp.example/", "https://mcp.example/mcp?token=abc", "https://mcp.example/mcp?api_key=abc"]) {
    assert.deepEqual((await h.route("set", { account: "m1", url })).json, { code: "mcp address secret" }, url);
  }
  for (const key of ["", "two words", "a\nline", "x".repeat(4097)]) assert.equal((await h.route("set", { account: "m1", url: "https://mcp.example/mcp", key })).status, 422);
  assert.equal((await h.route("set", { account: "m1", url: "https://mcp.example/mcp", home: false })).json.key, true);
  assert.equal((await h.route("set", { account: "m2", url: "http://home.lan:8123/api/mcp", home: true })).json.home, true);
  assert.deepEqual((await h.route("list")).json.servers.map((s: { account: string; key: boolean; home: boolean }) => [s.account, s.key, s.home]), [["m1", true, false], ["m2", false, true]]);
  const file = mcpFile(h.home);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal((await h.route("remove", { account: "m2" })).status, 200);
  assert.equal((await h.route("remove", { account: "m2" })).status, 404);
  assert.equal((await h.request("/supervisor/mcp/set", { method: "POST", body: "{}" })).status, 401, "unsigned");
  assert.equal((await h.signed(h.phone, "GET", "/supervisor/mcp/set")).status, 405);
  assert.ok(h.log().includes(`What your home keeps for the MCP server m1 was set from the device ${h.phone.device}: with a key, on the internet only.`));
  assert.deepEqual(holding(h.dir, KEY).map((f) => path.relative(h.home, f)), ["mcp.json"], "only the file holds the key: no log, no answer");
});

test("the engine's request goes on over https to an address on the internet, with the key only when it is for that address", async (t) => {
  const h = await withServers(t);
  const s = await server(t, (_req, res) => json(res, { jsonrpc: "2.0", id: 1, result: { ok: true } }), h.tls);
  const url = `https://mcp.example:${s.port}/mcp`;
  const ask = (account: string, at = url, headers: Record<string, string> = {}) =>
    engineAsks(h.home, { ask: "mcp", account, url: at, method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: INITIALIZE });

  const keyless = await ask("m1");
  assert.deepEqual(keyless, { status: 200, headers: { "content-type": "application/json", "mcp-session-id": "s1" }, body: '{"jsonrpc":"2.0","id":1,"result":{"ok":true}}', keyed: false });
  assert.equal(s.seen[0]!.headers.authorization, undefined);
  assert.equal(s.seen[0]!.body, INITIALIZE);

  await h.route("set", { account: "m1", url, key: KEY });
  const keyed = await ask("m1", url, { "mcp-session-id": "s1", "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/call", "mcp-name": "create_event", authorization: "Bearer stolen", cookie: "c=1" });
  assert.equal(keyed.keyed, true);
  const sent = s.seen.at(-1)!.headers;
  assert.equal(sent.authorization, `Bearer ${KEY}`, "the host's key, never one the engine sends");
  assert.equal(sent["mcp-session-id"], "s1");
  assert.equal(sent["mcp-protocol-version"], "2026-07-28");
  assert.equal(sent["mcp-method"], "tools/call");
  assert.equal(sent["mcp-name"], "create_event");
  assert.equal(sent.cookie, undefined, "only the headers MCP needs pass");
  assert.equal(sent.host, `mcp.example:${s.port}`);

  assert.equal((await ask("m1", `https://mcp.example:${s.port}/other`)).keyed, false);
  assert.equal(s.seen.at(-1)!.headers.authorization, undefined);
  assert.equal((await ask("m2")).keyed, false);
  assert.equal(s.seen.at(-1)!.headers.authorization, undefined);
  assert.deepEqual(holding(h.dir, KEY).map((f) => path.relative(h.home, f)), ["mcp.json"]);
});

test("the home network only for the one address a person allowed for that server, over http too; this machine never; the internet over https only", async (t) => {
  const h = await withServers(t);
  const s = await server(t, (_req, res) => json(res, { jsonrpc: "2.0", id: 1, result: {} }));
  const ask = (account: string, url: string) => engineAsks(h.home, { ask: "mcp", account, url, method: "POST", headers: {}, body: INITIALIZE });
  const lan = `http://home.lan:${s.port}/api/mcp`;
  assert.deepEqual(await ask("m1", lan), { error: "The server's address is on your home network. Allow it for this server first.", code: "mcp home network" });
  await h.route("set", { account: "m1", url: lan, home: true });
  assert.equal((await ask("m1", lan)).status, 200);
  assert.equal((await ask("m1", `http://home.lan:${s.port}/another/path`)).status, 200, "the host and port are allowed, any path");
  assert.equal((await ask("m2", lan)).code, "mcp home network", "for that server only");
  assert.equal((await ask("m1", `http://home.lan:${s.port + 1}/api/mcp`)).code, "mcp home network", "that port only");
  assert.equal((await ask("m1", `https://home.lan:${s.port}/api/mcp`)).code, "mcp home network", "that scheme only");
  await h.route("set", { account: "m2", url: `http://self.example:${s.port}/mcp`, home: true });
  assert.equal((await ask("m2", `http://self.example:${s.port}/mcp`)).code, "mcp this machine", "never this machine, even when allowed");
  assert.equal((await ask("m1", `http://127.0.0.1:${s.port}/mcp`)).code, "mcp this machine");
  assert.equal((await ask("m1", `http://mcp.example:${s.port}/mcp`)).code, "mcp not https");
  assert.equal((await ask("m1", "https://nowhere.example/mcp")).code, "mcp unreachable");
  const both = await host(t, { options: { mcp: { lookup: async () => ["127.0.0.1", "10.0.0.1"], kindOf: (ip) => (ip === "10.0.0.1" ? "elsewhere" : undefined) } } });
  await both.standIn("accounts", { id: "m3" });
  await both.signed(await both.device("tablet"), "POST", "/supervisor/mcp/set", { account: "m3", url: `http://mixed.example:${s.port}/mcp`, home: true });
  assert.equal((await engineAsks(both.home, { ask: "mcp", account: "m3", url: `http://mixed.example:${s.port}/mcp`, method: "POST", headers: {}, body: INITIALIZE })).code, "mcp not https");
  assert.equal((await engineAsks(h.home, { ask: "mcp", account: "m1", url: lan, method: "GET" })).code, "mcp request refused");
  assert.equal(s.seen.length, 2, "only the allowed requests reached a server");
});

test("a stream's answer is taken once the answer to the request is in; a redirect is not followed; a removed server's record goes", async (t) => {
  const h = await withServers(t);
  const s = await server(t, (req, res) => {
    if (req.url === "/moved") return void res.writeHead(307, { location: "https://elsewhere.example/" }).end();
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\n\n`);
    const answer = Buffer.from(`event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"done":true,"name":"Café ☕"}}\n\n`);
    const cut = answer.indexOf(Buffer.from("☕")) + 1;
    res.write(answer.subarray(0, cut));
    setTimeout(() => res.write(answer.subarray(cut)), 20);
  }, h.tls);
  const url = `https://mcp.example:${s.port}/mcp`;
  const streamed = await engineAsks(h.home, { ask: "mcp", account: "m1", url, method: "POST", headers: {}, body: INITIALIZE });
  assert.equal(streamed.status, 200);
  assert.match(streamed.body, /"name":"Café ☕"/);
  const moved = await engineAsks(h.home, { ask: "mcp", account: "m1", url: `https://mcp.example:${s.port}/moved`, method: "POST", headers: {}, body: INITIALIZE });
  assert.equal(moved.status, 307, "given back as it came, not followed");
  assert.equal(s.seen.length, 2);

  await h.route("set", { account: "m1", url, key: KEY });
  assert.deepEqual(await engineAsks(h.home, { ask: "forget", account: "m1" }), { forgotten: true });
  assert.deepEqual((await h.route("list")).json, { servers: [], clients: [] });
});

test("sealed with the switch on, nothing while locked, the key in no log", async (t) => {
  const h = await withServers(t);
  await h.route("set", { account: "m1", url: "https://mcp.example/mcp", key: KEY });
  await h.encryptOn(UNLOCK);
  const file = mcpFile(h.home);
  assert.equal(existsSync(file), false);
  assert.ok(existsSync(sealedPath(file)));
  assert.deepEqual(holding(h.dir, KEY), [], "no file holds it readably");
  await h.restart();
  assert.equal((await h.route("list")).status, 423);
  assert.equal((await engineAsks(h.home, { ask: "mcp", account: "m1", url: "https://mcp.example/mcp", method: "POST", body: INITIALIZE })).error, "Your home is locked. Unlock it with your password.");
  assert.equal(await h.terminalUnlock(UNLOCK), "ok");
  await until(async () => (await h.route("list")).status === 200);
  assert.equal((await h.route("list")).json.servers[0].key, true);
});

test("the host's own addresses are this machine, its address on the home network too", async () => {
  const { mcpServers } = await import("../src/mcp-servers.ts");
  const own = Object.values((await import("node:os")).networkInterfaces()).flat().find((a) => a && !a.internal && a.family === "IPv4")?.address;
  if (!own) return;
  const m = mcpServers({ home: "/nonexistent", form: () => ({ sealed: false }), log: () => {} });
  assert.equal((await m.ask("m1", { url: `http://${own}:7443/mcp`, method: "POST", body: "{}" })).code, "mcp this machine");
  assert.equal((await m.ask("m1", { url: `http://[::ffff:${own}]:7443/mcp`, method: "POST", body: "{}" })).code, "mcp this machine", "written in IPv6 too");
});

const event = (message: unknown) => `event: message\ndata: ${JSON.stringify(message)}\n\n`;
const ELICIT = (id: string) => ({ jsonrpc: "2.0", id, method: "elicitation/create", params: { mode: "form", message: "Send it?", requestedSchema: { type: "object", properties: {} } } });

async function elicitingServer(t: test.TestContext, tls: { cert: string; key: string }, asks = 1) {
  let open: http.ServerResponse | undefined;
  let left = 0;
  const s = await server(t, (_req, res, body) => {
    const message = JSON.parse(body);
    if (message.method === "tools/call") {
      open = res;
      left = asks;
      res.writeHead(200, { "content-type": "text/event-stream", "mcp-session-id": "s1" });
      res.write(event({ jsonrpc: "2.0", method: "notifications/progress", params: {} }));
      return void res.write(event(ELICIT(`e${left}`)));
    }
    res.writeHead(202).end();
    if (message.id === `e${left}` && open) {
      left -= 1;
      open.write(left > 0 ? event(ELICIT(`e${left}`)) + event({ jsonrpc: "2.0", id: 7, result: { sent: true } }) : event({ jsonrpc: "2.0", id: 7, result: { sent: true } }));
    }
  }, tls);
  return { ...s, url: `https://mcp.example:${s.port}/mcp` };
}

const CALL = JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "send", arguments: {} } });

test("a server's request on the answer stream pauses it: the engine answers by a request of its own, then reads on with the handle (two-roads, owner, 10 December 2026)", async (t) => {
  const h = await withServers(t);
  const s = await elicitingServer(t, h.tls, 2);
  const ask = (account: string, more: Record<string, unknown>) => engineAsks(h.home, { ask: "mcp", account, url: s.url, method: "POST", headers: { accept: "application/json, text/event-stream" }, ...more });

  const first = await ask("m1", { body: CALL });
  assert.equal(first.status, 200);
  assert.match(first.paused, /^[\w-]{36}$/);
  assert.match(first.body, /notifications\/progress[\s\S]*"id":"e2"/);
  assert.doesNotMatch(first.body, /"sent"/);
  assert.equal(first.headers["mcp-session-id"], "s1");

  assert.deepEqual(await engineAsks(h.home, { ask: "mcp more", account: "m2", handle: first.paused }), { error: "This answer is no longer open. Send the request again.", code: "mcp request refused" }, "another account's handle");
  assert.equal((await engineAsks(h.home, { ask: "mcp more", account: "m1", handle: "nope" })).code, "mcp request refused");

  assert.equal((await ask("m1", { body: JSON.stringify({ jsonrpc: "2.0", id: "e2", result: { action: "accept", content: {} } }) })).status, 202);
  const second = await engineAsks(h.home, { ask: "mcp more", account: "m1", handle: first.paused });
  assert.deepEqual([second.status, second.paused, second.body], [200, first.paused, event(ELICIT("e1"))], "paused again, the same handle, only the new text");

  assert.equal((await ask("m1", { body: JSON.stringify({ jsonrpc: "2.0", id: "e1", result: { action: "accept", content: {} } }) })).status, 202);
  const done = await engineAsks(h.home, { ask: "mcp more", account: "m1", handle: first.paused });
  assert.deepEqual([done.status, done.paused, done.body], [200, undefined, event({ jsonrpc: "2.0", id: 7, result: { sent: true } })]);
  assert.equal((await engineAsks(h.home, { ask: "mcp more", account: "m1", handle: first.paused })).code, "mcp request refused", "closed once answered");

  const again = await ask("m1", { body: CALL });
  assert.ok(again.paused);
  await h.route("remove", { account: "m1" }).catch(() => {});
  await h.route("set", { account: "m1", url: s.url });
  assert.equal((await engineAsks(h.home, { ask: "mcp more", account: "m1", handle: again.paused })).code, "mcp request refused", "a server's settings changed: closed");
  const next = await ask("m1", { body: CALL });
  const other = await ask("m1", { body: CALL });
  assert.equal((await engineAsks(h.home, { ask: "mcp more", account: "m1", handle: next.paused })).code, "mcp request refused", "one paused per server");
  assert.ok(other.paused);
});

test("\"mcp more\" reads while the person still answers the server's form: the paused wait plus an answer's time, not an answer's time alone (review round 1)", async (t) => {
  const h = await withServers(t, { answerMs: 300, pausedMs: 1500 });
  const s = await elicitingServer(t, h.tls);
  const ask = (body: string) => engineAsks(h.home, { ask: "mcp", account: "m1", url: s.url, method: "POST", headers: { accept: "application/json, text/event-stream" }, body });
  const first = await ask(CALL);
  assert.ok(first.paused);
  const more = engineAsks(h.home, { ask: "mcp more", account: "m1", handle: first.paused });
  await new Promise((resolve) => setTimeout(resolve, 900));
  assert.equal((await ask(JSON.stringify({ jsonrpc: "2.0", id: "e1", result: { action: "accept", content: {} } }))).status, 202);
  const done = await more;
  assert.deepEqual([done.status, done.code, done.body], [200, undefined, event({ jsonrpc: "2.0", id: 7, result: { sent: true } })]);
});

test("a 429 answer forwards Retry-After and Date to the connection engine", async (t) => {
  const h = await withServers(t);
  const s = await server(t, (_req, res) => {
    res.writeHead(429, { "content-type": "application/json", "retry-after": "30", date: "Thu, 10 Dec 2026 20:00:00 GMT" }).end(JSON.stringify({ error: "slow down" }));
  }, h.tls);
  const url = `https://mcp.example:${s.port}/mcp`;
  await h.route("set", { account: "m1", url });
  const got = await engineAsks(h.home, { ask: "mcp", account: "m1", url, method: "POST", headers: { "content-type": "application/json" }, body: INITIALIZE });
  assert.equal(got.status, 429);
  assert.equal(got.headers["retry-after"], "30");
  assert.equal(got.headers.date, "Thu, 10 Dec 2026 20:00:00 GMT");
});

test("a 403 answer forwards WWW-Authenticate to the connection engine", async (t) => {
  const h = await withServers(t);
  const s = await server(t, (_req, res) => {
    res.writeHead(403, { "content-type": "application/json", "www-authenticate": 'Bearer error="insufficient_scope"' }).end(JSON.stringify({ error: { code: -32000, message: "Missing scope" } }));
  }, h.tls);
  const url = `https://mcp.example:${s.port}/mcp`;
  await h.route("set", { account: "m1", url });
  const got = await engineAsks(h.home, { ask: "mcp", account: "m1", url, method: "POST", headers: { "content-type": "application/json" }, body: INITIALIZE });
  assert.equal(got.status, 403);
  assert.equal(got.headers["www-authenticate"], 'Bearer error="insufficient_scope"');
});
