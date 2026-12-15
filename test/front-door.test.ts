import assert from "node:assert/strict";
import { sign, X509Certificate } from "node:crypto";
import { createRequire } from "node:module";
import { gunzipSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";
import https from "node:https";
import net from "node:net";
import { networkInterfaces } from "node:os";
import path from "node:path";
import { test } from "node:test";
import tls from "node:tls";
import { OLDEST_PROTOCOL, PROTOCOL, PROTOCOL_HEADER, sha256hex } from "@yourcanvas/protocol/signing";
import { newKey, signatureHeaders, type DeviceKey } from "../src/signing.ts";
import { startSupervisor } from "../src/supervisor.ts";
import { door } from "./support/door.ts";
import { APP_ORIGINS, CLIENT_POLICY, DEVICE_COMMANDS, ENGINE_ROUTES, ROUTES, type Route } from "../src/front-door.ts";
import { commandsReached, testConfiguration, testDir, until } from "./support/home.ts";
import { reached, standInMachine } from "./support/stand-in-machine.ts";

test("the front door answers only the Host values it knows, over TLS with the home's certificate", async (t) => {
  const { request, port, cert } = await door(t);
  assert.deepEqual((await request("/supervisor/health")).json, { ok: true });
  assert.equal((await request("/supervisor/health", { host: `pi4.local:${port}` })).status, 200);
  assert.equal((await request("/supervisor/health", { host: `localhost:${port}` })).status, 200);
  const wrong = await request("/supervisor/health", { host: "rebound.example:7443" });
  assert.equal(wrong.status, 421);
  assert.match(wrong.json.error, /frontDoor\.names/);
  assert.equal((await request("/echo", { host: `pi4.local:${port + 1}` })).status, 421);
  const socket = tls.connect({ host: "127.0.0.1", port, rejectUnauthorized: false });
  await new Promise((resolve) => socket.once("secureConnect", resolve));
  assert.equal(socket.getPeerX509Certificate()!.raw.toString("base64"), new X509Certificate(cert).raw.toString("base64"));
  socket.destroy();
});

test("without a client / says so; with one, / and /client/ serve its files and nothing outside its folder", async (t) => {
  const bare = await door(t);
  const none = await bare.request("/");
  assert.equal(none.status, 404);
  assert.equal(none.text, "No client is installed on this supervisor.\n");

  const client = path.join(testDir(t), "client");
  mkdirSync(path.join(client, "assets"), { recursive: true });
  writeFileSync(path.join(client, "index.html"), "<!doctype html><title>Your Canvas</title>");
  writeFileSync(path.join(client, "assets", "app.js"), "export {};");
  writeFileSync(path.join(path.dirname(client), "secret.txt"), "not for the client");
  const { request } = await door(t, { client });
  const index = await request("/");
  assert.equal(index.text, "<!doctype html><title>Your Canvas</title>");
  assert.equal(index.headers["content-type"], "text/html; charset=utf-8");
  assert.equal((await request("/client/assets/app.js")).headers["content-type"], "text/javascript; charset=utf-8");
  assert.equal((await request("/client/%2e%2e/secret.txt")).status, 404);
  assert.equal((await request("/client/nothing.js")).status, 404);
  assert.equal((await request("/", { method: "POST" })).status, 405);
});

test("the client's files: those with a hash in their name cached for good, the rest asked again by their ETag; text gzipped when the browser takes it", async (t) => {
  const client = path.join(testDir(t), "client");
  mkdirSync(path.join(client, "assets"), { recursive: true });
  const index = `<!doctype html><title>Your Canvas</title><script type="module" src="/client/assets/index-9s_Mju7e.js"></script>`;
  const script = `export const canvas = ${JSON.stringify("Your Canvas ".repeat(2000))};\n`;
  writeFileSync(path.join(client, "index.html"), index);
  writeFileSync(path.join(client, "assets", "index-9s_Mju7e.js"), script);
  writeFileSync(path.join(client, "assets", "denali-DqI-TJH1.jpg"), "a picture");
  writeFileSync(path.join(client, "assets", "app.js"), "export {};");
  const { request } = await door(t, { client });
  const gz = { "accept-encoding": "gzip, deflate, br" };

  const page = await request("/", { headers: gz });
  assert.equal(page.headers["cache-control"], "no-cache");
  assert.equal(page.headers["content-encoding"], "gzip");
  assert.match(String(page.headers.vary), /accept-encoding/);
  assert.equal(gunzipSync(page.bytes).toString("utf8"), index);
  const first = await request("/client/assets/index-9s_Mju7e.js", { headers: gz });
  assert.equal(first.headers["cache-control"], "max-age=31536000, immutable");
  assert.equal(first.headers["content-encoding"], "gzip");
  assert.equal(first.headers["content-type"], "text/javascript; charset=utf-8");
  assert.equal(gunzipSync(first.bytes).toString("utf8"), script);
  assert.ok(first.bytes.length < script.length / 10, `${first.bytes.length} bytes`);

  const again = await request("/", { headers: { ...gz, "if-none-match": String(page.headers.etag) } });
  assert.equal(again.status, 304);
  assert.equal(again.bytes.length, 0);

  for (const accept of ["", "gzip;q=0, identity"]) {
    const plain = await request("/client/assets/index-9s_Mju7e.js", accept ? { headers: { "accept-encoding": accept } } : {});
    assert.equal(plain.headers["content-encoding"], undefined, accept);
    assert.equal(plain.text, script);
    assert.equal(plain.headers["content-length"], String(Buffer.byteLength(script)));
    assert.notEqual(plain.headers.etag, first.headers.etag);
  }
  const picture = await request("/client/assets/denali-DqI-TJH1.jpg", { headers: gz });
  assert.deepEqual([picture.headers["content-encoding"], picture.headers["cache-control"], picture.headers.vary], [undefined, "max-age=31536000, immutable", undefined]);
  assert.equal((await request("/client/assets/app.js", { headers: gz })).headers["cache-control"], "no-cache");
  assert.equal((await request("/client/nothing-9s_Mju7e.js")).status, 404);
});

test("a path with a broken % escape, or one the URL parser refuses, is a 400 at the door for every route and the log stays quiet", async (t) => {
  const client = path.join(testDir(t), "client");
  mkdirSync(client, { recursive: true });
  writeFileSync(path.join(client, "index.html"), "<!doctype html><title>Your Canvas</title>");
  const { request, log } = await door(t, { client });
  const before = log();
  for (const target of ["/client/%E0", "/client/%", "/client/a%zz.js", "//[/", "/actions/%E0", "/assistant/%E0"]) {
    const answer = await request(target);
    assert.equal(answer.status, 400, target);
    assert.deepEqual(answer.json, { error: "This address is not a valid path." }, target);
  }
  assert.equal(log(), before, "nothing logged");
  assert.equal((await request("/")).status, 200, "the door answers as before");
});

test("the client's files come with a real Content-Security-Policy, no sniffing and no referrer; every other answer may run nothing", async (t) => {
  const client = path.join(testDir(t), "client");
  mkdirSync(path.join(client, "assets"), { recursive: true });
  writeFileSync(path.join(client, "index.html"), "<!doctype html><title>Your Canvas</title>");
  writeFileSync(path.join(client, "assets", "app.js"), "export {};");
  const { request, signed, device } = await door(t, { client });
  const person = await device("phone");
  for (const target of ["/", "/client/assets/app.js"]) {
    const answer = await request(target);
    assert.equal(answer.headers["content-security-policy"], CLIENT_POLICY, target);
    assert.equal(answer.headers["x-content-type-options"], "nosniff", target);
    assert.equal(answer.headers["referrer-policy"], "no-referrer", target);
  }
  const policy = Object.fromEntries(CLIENT_POLICY.split("; ").map((d) => [d.split(" ")[0], d.split(" ").slice(1).join(" ")]));
  assert.equal(policy["script-src"], "'self'", "script only from the front door's own files: no inline, no eval");
  assert.equal(policy["frame-ancestors"], "'none'");
  assert.equal(policy["connect-src"], "'self'");
  assert.equal(policy["default-src"], "'none'");
  assert.equal(policy["media-src"], "blob:", "a chat's clips play from the blob URLs the client makes of them");
  for (const answer of [await request("/supervisor/health"), await request("/client/nothing.js"), await request("/nothing"), await signed(person, "GET", "/actions/a"), await request("/health"), await signed(person, "GET", "/supervisor/state")]) {
    assert.equal(answer.headers["content-security-policy"], "default-src 'none'; frame-ancestors 'none'; sandbox");
    assert.equal(answer.headers["x-content-type-options"], "nosniff");
    assert.equal(answer.headers["referrer-policy"], "no-referrer");
  }
});

test("the connection engine is passed on unchanged: path and query, headers with Origin, body, and its event stream; Host is the door's own", async (t) => {
  const { request, signed, port, device, dir } = await door(t);
  const person = await device("phone");
  const body = '{"signature":"s","fields":"{}"}';
  const target = "/actions/accounts%2Fx/approve?b=2&a=1&a=0";
  const answer = await request(target, {
    method: "POST", body, headers: { ...(await signatureHeaders(person, "POST", target, body)), "content-type": "application/json", origin: "https://pi4.local:" + port, connection: "keep-alive, x-hop", "x-hop": "dropped" },
    host: `pi4.local:${port}`,
  });
  assert.equal(answer.status, 200);
  assert.equal(answer.json.status, "running", "the engine's answer");
  const came = reached(dir).at(-1)!;
  assert.equal(came.url, target);
  assert.equal(came.method, "POST");
  assert.equal(came.body, await sha256hex(body));
  assert.equal(came.headers.host, `localhost:${port}`);
  assert.equal(came.headers.origin, `https://pi4.local:${port}`);
  assert.equal(came.headers["yce-device"], person.device);
  assert.equal(came.headers["x-hop"], undefined);
  const events = await signed(person, "GET", "/events");
  assert.equal(events.headers["content-type"], "text/event-stream");
  assert.equal(events.text, 'event: action pending\ndata: {"id":"a1","account":"acc-1","operation":"send-mail"}\n\n'
    + 'event: run finished\ndata: {"kind":"action","action":"a1","account":"acc-1","operation":"send-mail","outcome":"done"}\n\n');
});

test("a signed request for the connection engine is checked at the front door: one that does not check out never reaches the engine", async (t) => {
  const { request, signed, device, dir } = await door(t);
  const person = await device("phone");
  assert.equal((await signed(person, "GET", "/actions/a")).json.id, "a");
  assert.equal(reached(dir).at(-1)!.headers["yce-device"], person.device);
  const before = reached(dir).length;
  const stranger = { device: "nobody", privateKey: newKey().privateKey };
  const cases = [
    { what: "a device not on the list", headers: await signatureHeaders(stranger, "GET", "/actions/a"), error: { code: "device not paired" } as object },
    { what: "a signature over another path", headers: await signatureHeaders(person, "GET", "/actions/b"), error: "The signature does not match this request." },
    { what: "some of the signature headers", headers: { "yce-device": person.device, "yce-signature": "s" }, error: "This request is not signed by a paired device." },
    { what: "headers that are not a signature", headers: { ...(await signatureHeaders(person, "GET", "/actions/a")), "yce-signature": "s" }, error: "The request's signature headers are malformed." },
  ];
  for (const { what, headers, error } of cases) {
    const answer = await request("/actions/a", { headers });
    assert.equal(answer.status, 401, what);
    assert.deepEqual(answer.json, typeof error === "string" ? { error } : error, `${what}: refused by the front door`);
  }
  assert.equal(reached(dir).length, before, "none of them reached the engine");
  await signed(person, "DELETE", `/supervisor/devices/${person.device}`);
  assert.deepEqual((await signed(person, "GET", "/actions/a")).json, { code: "device revoked", at: null });
});

test("an unsigned request reaches the connection engine only at a route its contract marks open: /health and /openapi.json", async (t) => {
  const { request, signed, device } = await door(t);
  const person = await device("phone");
  for (const [method, target] of [["GET", "/actions/a"], ["POST", "/actions/a/approve"], ["GET", "/events"], ["GET", "/accounts"], ["POST", "/sign-ins/s/fill"], ["GET", "/settings"], ["GET", "/log"]]) {
    const answer = await request(target, { method });
    assert.equal(answer.status, 401, `${method} ${target}`);
    assert.deepEqual(answer.json, { error: "This request is not signed by a paired device." }, `${method} ${target}: refused here, never passed on`);
  }
  assert.equal((await request("/health")).json.version, "9.9.9");
  assert.ok((await request("/openapi.json")).json.paths["/health"], "the engine's description");
  assert.equal((await signed(person, "GET", "/health")).json.version, "9.9.9");
  assert.equal((await request("/health", { headers: { "yce-device": person.device } })).status, 401);
});

test("a number outside the home's range, or none, is refused before any route: a signed call and a stream of every part, also to a route the home does not know", async (t) => {
  const { request, device, dir } = await door(t);
  const person = await device("phone");
  for (const [said, sent] of [[String(PROTOCOL + 1), PROTOCOL + 1], [String(OLDEST_PROTOCOL - 1), OLDEST_PROTOCOL - 1], [undefined, null]] as const) {
    const before = reached(dir).length;
    for (const [method, target] of [
      ["GET", "/supervisor/devices"], ["GET", "/actions/a"], ["POST", "/assistant/task.list"],
      ["GET", "/events"], ["GET", "/assistant/events"],
      ["GET", "/supervisor/made-up"], ["POST", "/assistant/made.up"], ["GET", "/made-up"], ["PATCH", "/accounts"],
    ] as const) {
      const headers = { ...(await signatureHeaders(person, method, target)), [PROTOCOL_HEADER]: said ?? "" };
      const answer = await request(target, { method, headers });
      assert.deepEqual([answer.status, answer.json], [409, { code: "protocol differs", sent, reads: PROTOCOL, oldest: OLDEST_PROTOCOL }], `${method} ${target} at ${said}: refused here`);
    }
    assert.equal(reached(dir).length, before, `nothing at ${said} reached the connection engine`);
  }
});

test("the core answers at any number or none: the state with the home's range, health, pairing, unlocking, updating and going back", async (t) => {
  const { request, device } = await door(t);
  const person = await device("phone");
  for (const said of [String(PROTOCOL + 5), String(OLDEST_PROTOCOL - 1), ""]) {
    const differs = (answer: { json: any }) => answer.json?.code === "protocol differs";
    const state = await request("/supervisor/state", { headers: { ...(await signatureHeaders(person, "GET", "/supervisor/state")), [PROTOCOL_HEADER]: said } });
    assert.equal(state.status, 200, said);
    assert.deepEqual(state.json.protocol, { oldest: OLDEST_PROTOCOL, newest: PROTOCOL }, "the home names its range");
    assert.deepEqual((await request("/supervisor/health", { headers: { [PROTOCOL_HEADER]: said } })).json, { ok: true });
    const pairing = await request("/supervisor/pair", { method: "POST", headers: { "content-type": "application/json", [PROTOCOL_HEADER]: said }, body: JSON.stringify({ name: "x", publicKey: newKey().publicKey, code: "AAAAA-BBBBB-CCCCC-DDDDD" }) });
    assert.ok(!differs(pairing) && pairing.status !== 409, `pairing at ${said}: ${pairing.text}`);
    for (const target of ["/supervisor/unlock", "/supervisor/update", "/supervisor/update/check", "/supervisor/restore"]) {
      const answer = await request(target, { method: "POST", body: "{}", headers: { ...(await signatureHeaders(person, "POST", target, "{}")), "content-type": "application/json", [PROTOCOL_HEADER]: said } });
      assert.ok(!differs(answer), `${target} at ${said}: ${answer.text}`);
    }
  }
  assert.deepEqual(ROUTES.filter((r) => r.core).map((r) => `${r.method} ${r.path}`).sort(),
    ["GET /supervisor/health", "GET /supervisor/state", "POST /supervisor/pair", "POST /supervisor/restore", "POST /supervisor/unlock", "POST /supervisor/update", "POST /supervisor/update/check"]);
});

test("within the home's range, a route, command or method the home does not know answers home older: in every part, a stream's route too", async (t) => {
  const { request, signed, device, dir } = await door(t);
  const person = await device("phone");
  const before = reached(dir).length;
  for (const [method, target, status] of [
    ["GET", "/supervisor/made-up", 404], ["GET", "/supervisor/events", 404], ["POST", "/supervisor/state", 405],
    ["POST", "/assistant/made.up", 404], ["POST", "/assistant/events", 405],
    ["GET", "/made-up/stream", 404], ["PATCH", "/accounts", 405], ["DELETE", "/supervisor/update", 405],
  ] as const) {
    const answer = await signed(person, method, target);
    assert.deepEqual([answer.status, answer.json], [status, { code: "home older" }], `${method} ${target}`);
    assert.deepEqual((await request(target, { method })).json, { code: "home older" }, `${method} ${target} unsigned`);
  }
  assert.equal(reached(dir).length, before, "none reached the connection engine");
});

test("only the routes of the connection engine's contract are passed on: every other path is 404 and another method 405, never reaching the engine", async (t) => {
  const { request, signed, device, dir } = await door(t);
  const person = await device("phone");
  for (const target of ["/echo", "/echo/a", "/mcp", "/mcp/tools", "/host", "/host/devices", "/view/view.js", "/view/novnc/core/rfb.js", "/screen/x", "/actions/a/b", "/x/../host/devices"]) {
    for (const answer of [await request(target), await signed(person, "GET", target), await request(target, { headers: { "yct-answer": "html" } })]) {
      assert.equal(answer.status, 404, target);
      assert.deepEqual(answer.json, { code: "home older" }, `${target} reached the connection engine`);
    }
  }
  for (const [method, target] of [["POST", "/actions/a"], ["GET", "/actions/a/approve"], ["PATCH", "/settings"], ["HEAD", "/accounts"]] as const) {
    const answer = await signed(person, method, target);
    assert.equal(answer.status, 405, `${method} ${target}`);
    assert.ok(!reached(dir).some((r) => r.method === method && r.url === target), `${method} ${target} reached the connection engine`);
  }
  assert.equal((await signed(person, "GET", "/actions/a")).status, 200);
  assert.equal(reached(dir).at(-1)!.url, "/actions/a", "a route of the contract is passed on");
});

test("an action's switch, Without asking on a grant the device signs, and its Test pass the front door as they came; the account's one actions switch is gone (V17)", async (t) => {
  const { signed, device, dir } = await door(t);
  const person = await device("phone");
  const at = "/accounts/acc-1/operations/mail.send";
  const grant = await signed(person, "GET", `${at}/grant`);
  assert.equal(grant.status, 200);
  const fields: string = grant.json.fields;
  const body = JSON.stringify({ mode: "free", fields, signature: sign(null, Buffer.from(fields), person.privateKey).toString("base64url") });
  const free = await signed(person, "PUT", at, body);
  assert.equal(free.status, 200);
  assert.deepEqual(free.json, { account: "acc-1", operation: "mail.send", on: true, mode: "free" });
  assert.deepEqual([reached(dir).at(-1)!.url, reached(dir).at(-1)!.body], [at, await sha256hex(body)], "the grant reached the engine as signed");
  const tested = await signed(person, "POST", "/actions", JSON.stringify({ account: "acc-1", operation: "mail.send", input: {} }));
  assert.equal(tested.status, 201);
  assert.equal(tested.json.status, "pending");
  const before = reached(dir).length;
  assert.equal((await signed(person, "PUT", "/accounts/acc-1/actions", '{"on":true}')).status, 404);
  assert.equal(reached(dir).length, before, "the old switch never reaches the engine");
});

test("an engine's answer comes through only as a type its contract names, with only a few of its headers: a page or a script is a 502", async (t) => {
  const { request, signed, device, log } = await door(t);
  const person = await device("phone");
  const asked = async (as: string, target: string, signedBy = person as DeviceKey | undefined) =>
    signedBy ? request(target, { headers: { ...(await signatureHeaders(signedBy, "GET", target)), "yct-answer": as } }) : request(target, { headers: { "yct-answer": as } });
  for (const [as, target, by] of [["html", "/actions/a", person], ["script", "/actions/a", person], ["none", "/actions/a", person], ["html", "/health", undefined], ["html", "/events", person]] as const) {
    const answer = await asked(as, target, by);
    assert.equal(answer.status, 502, `${as} at ${target}`);
    assert.deepEqual(answer.json, { code: "internal", where: "connection engine" });
    assert.equal(answer.headers["content-type"], "application/json");
    for (const name of ["set-cookie", "access-control-allow-origin", "x-engine-own"]) assert.equal(answer.headers[name], undefined, `${name} of ${as} at ${target}`);
  }
  assert.match(log(), /The connection engine answered GET \/actions\/\{id\} as text\/html, which its contract does not name/);
  const json = await asked("json", "/actions/a");
  assert.equal(json.status, 200);
  assert.deepEqual(json.json, { ok: true });
  assert.equal(json.headers["content-type"], "application/json; charset=utf-8");
  assert.equal(json.headers.etag, '"e1"');
  assert.equal(json.headers["cache-control"], "no-store");
  for (const name of ["set-cookie", "access-control-allow-origin", "x-engine-own"]) assert.equal(json.headers[name], undefined, name);
  assert.equal(json.headers["content-security-policy"], "default-src 'none'; frame-ancestors 'none'; sandbox");
  assert.equal((await signed(person, "GET", "/events")).headers["content-type"], "text/event-stream");
  const picture = `/pictures/${"a".repeat(64)}`;
  assert.equal((await asked("png", picture)).headers["content-type"], "image/png");
  assert.equal((await asked("png", picture)).status, 200);
  assert.equal((await asked("png", "/actions/a")).status, 502);
});

test("the commands a device may send to the assistant engine are its contract's (interface.json) but the host's own (x-host)", () => {
  const { commands } = createRequire(import.meta.url)("@yourcanvas/protocol/contracts/interface.json") as { commands: Record<string, { "x-host"?: boolean }> };
  assert.deepEqual(Object.keys(commands).filter((name) => commands[name]!["x-host"]).sort(), ["gallery.take", "key.get", "runs.hold"], "the gallery's list comes from the supervisor only (V21); only the supervisor holds runs before a restart");
  for (const name of ["settings.get", "settings.take"]) assert.ok(DEVICE_COMMANDS.has(name), name);
  for (const name of Object.keys(commands)) if (name !== "events") assert.equal(DEVICE_COMMANDS.has(name), !commands[name]!["x-host"], name);
  for (const name of DEVICE_COMMANDS) assert.ok(Object.hasOwn(commands, name), name);
  assert.ok(DEVICE_COMMANDS.has("canvas.tidy"));
});

async function upgrade(port: number, cert: string, headers: Record<string, string>, target = "/view-socket/link"): Promise<{ status: string; echo: string; head: string }> {
  const socket = tls.connect({ host: "127.0.0.1", port, ca: cert, servername: "localhost" });
  await new Promise((resolve) => socket.once("secureConnect", resolve));
  const lines = [`GET ${target} HTTP/1.1`, ...Object.entries({ upgrade: "websocket", connection: "Upgrade", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", ...headers }).map(([k, v]) => `${k}: ${v}`)];
  socket.write(`${lines.join("\r\n")}\r\n\r\n`);
  let text = "";
  socket.on("data", (d) => (text += d));
  await until(() => text.includes("\r\n\r\n") || socket.destroyed).catch(() => {});
  const status = text.split("\r\n")[0]!;
  if (status.includes("101")) {
    socket.write("ping-bytes");
    await until(() => text.includes("ping-bytes"));
  }
  socket.destroy();
  return { status, echo: text.split("\r\n\r\n")[1] ?? "", head: text.split("\r\n\r\n")[0]! };
}

test("the sign-in view's WebSocket: the door checks Origin against Host as the engine does, and passes it on with the door's own Host and no Origin", async (t) => {
  const { port, cert } = await door(t);
  const host = `pi4.local:${port}`;
  const ok = await upgrade(port, cert, { host, origin: `https://${host}` });
  assert.equal(ok.status, "HTTP/1.1 101 Switching Protocols");
  assert.equal(ok.echo, "ping-bytes");
  assert.equal((await upgrade(port, cert, { host })).status, "HTTP/1.1 101 Switching Protocols");
  assert.equal((await upgrade(port, cert, { host, origin: `https://PI4.local:${port}` })).status, "HTTP/1.1 101 Switching Protocols");
  for (const origin of ["http://127.0.0.1:5199", `https://localhost:${port}`, `https://pi4.local:${port + 1}`, "not an address"]) {
    assert.equal((await upgrade(port, cert, { host, origin })).status, "HTTP/1.1 403 Forbidden", origin);
  }
  const seen = await upgrade(port, cert, { host, origin: `https://${host}`, "yct-answer": "echo-head" });
  assert.match(seen.echo, new RegExp(`^host: localhost:${port}$`, "m"));
  assert.doesNotMatch(seen.echo, /^origin:/im);
  assert.equal((await upgrade(port, cert, { host: "rebound.example" })).status, "HTTP/1.1 421 Misdirected Request");
  assert.equal((await upgrade(port, cert, { host }, "//[/")).status, "HTTP/1.1 400 Bad Request");
  assert.equal((await upgrade(port, cert, { host }, "/view-socket/%E0")).status, "HTTP/1.1 400 Bad Request");
  const page = await upgrade(port, cert, { host, "yct-answer": "html" });
  assert.equal(page.status, "HTTP/1.1 200 OK");
  assert.equal(page.echo, "", "no body of the engine's");
  const own = await upgrade(port, cert, { host, "yct-answer": "headers" });
  assert.equal(own.status, "HTTP/1.1 101 Switching Protocols");
  assert.doesNotMatch(own.head, /set-cookie|x-engine-own/i);
  assert.match(own.head, /sec-websocket-accept/i);
  assert.equal(own.echo, "ping-bytes");
  for (const target of ["/view/view.js", "/events", "/view-socket", "/view-socket/a/b", "/echo"]) {
    const answer = await upgrade(port, cert, { host }, target);
    assert.deepEqual([answer.status, answer.echo], ["HTTP/1.1 404 Not Found", '{"code":"home older"}'], target);
  }
  for (const target of ["/view-socket/link", "/echo"]) {
    const answer = await upgrade(port, cert, { host, [PROTOCOL_HEADER]: String(PROTOCOL + 1) }, target);
    assert.deepEqual([answer.status, JSON.parse(answer.echo)], ["HTTP/1.1 409 Conflict", { code: "protocol differs", sent: PROTOCOL + 1, reads: PROTOCOL, oldest: OLDEST_PROTOCOL }], target);
  }
});

test("the phone app's origins may read the front door's answers and have their preflight answered; any other origin gains nothing", async (t) => {
  const { request, device } = await door(t);
  const person = await device("phone");
  for (const origin of APP_ORIGINS) {
    const preflight = await request("/actions/act-1/approve", {
      method: "OPTIONS", headers: { origin, "access-control-request-method": "POST", "access-control-request-headers": "content-type, yce-device, yce-signature" },
    });
    assert.equal(preflight.status, 204, origin);
    assert.equal(preflight.headers["access-control-allow-origin"], origin);
    assert.match(String(preflight.headers["access-control-allow-methods"]), /POST/);
    assert.equal(preflight.headers["access-control-allow-headers"], "content-type, yce-device, yce-signature");
    assert.equal(preflight.headers.vary, "origin");
    const elsewhere = await request("/actions/act-1/approve", {
      method: "OPTIONS", host: "rebound.example:7443", headers: { origin, "access-control-request-method": "POST" },
    });
    assert.equal(elsewhere.status, 421, origin);
    assert.equal(elsewhere.headers["access-control-allow-methods"], undefined, origin);
    assert.equal((await request("/supervisor/health", { headers: { origin } })).headers["access-control-allow-origin"], origin);
    const engine = await request("/events", { headers: { ...(await signatureHeaders(person, "GET", "/events", "")), origin } });
    assert.equal(engine.status, 200);
    assert.equal(engine.headers["access-control-allow-origin"], origin);
    const refused = await request("/supervisor/state", { headers: { origin } });
    assert.equal(refused.status, 401);
    assert.equal(refused.headers["access-control-allow-origin"], origin);
  }
  for (const origin of ["https://localhost", "http://localhost", "https://evil.example", "capacitor://evil", "null", "https://app.yourcanvas.invalid:8443"]) {
    const preflight = await request("/actions/act-1/approve", { method: "OPTIONS", headers: { origin, "access-control-request-method": "POST" } });
    assert.notEqual(preflight.status, 204, origin);
    assert.equal(preflight.headers["access-control-allow-origin"], undefined, origin);
    assert.equal(preflight.headers["access-control-allow-methods"], undefined, origin);
    assert.equal((await request("/supervisor/health", { headers: { origin } })).headers["access-control-allow-origin"], undefined, origin);
  }
  assert.equal((await request("/supervisor/health")).headers["access-control-allow-origin"], undefined);
});

test("the sign-in view's WebSocket opens from the phone app's origins, which the front door does not pass on; another origin stays refused", async (t) => {
  const { port, cert } = await door(t);
  const host = `pi4.local:${port}`;
  for (const origin of APP_ORIGINS) {
    const ok = await upgrade(port, cert, { host, origin });
    assert.equal(ok.status, "HTTP/1.1 101 Switching Protocols", origin);
    assert.equal(ok.echo, "ping-bytes");
  }
  for (const origin of ["https://localhost", "https://evil.example", "capacitor://evil"]) {
    assert.equal((await upgrade(port, cert, { host, origin })).status, "HTTP/1.1 403 Forbidden", origin);
  }
});

test("an event stream passed on ends when the connection engine goes away, so the client can see it and reconnect", async (t) => {
  const { port, cert, machine, device } = await door(t);
  const person = await device("phone");
  const headers = { ...(await signatureHeaders(person, "GET", "/events?open=1")), [PROTOCOL_HEADER]: String(PROTOCOL), host: `127.0.0.1:${port}` };
  const ended = await new Promise<boolean>((resolve, reject) => {
    const req = https.request({ host: "127.0.0.1", port, path: "/events?open=1", ca: cert, servername: "localhost", headers }, (res) => {
      assert.equal(res.statusCode, 200);
      res.once("data", () => machine.starts[0]!.child.kill("SIGKILL"));
      res.on("error", () => {});
      res.on("close", () => resolve(true));
    });
    req.on("error", () => resolve(true));
    setTimeout(() => reject(new Error("the stream stayed open")), 5_000).unref();
    req.end();
  });
  assert.ok(ended);
});

test("a device that hangs up before the connection engine answers leaves the supervisor running, its log quiet", async (t) => {
  const { request, port, cert, device, dir, log } = await door(t);
  const person = await device("phone");
  const before = log();
  for (let i = 0; i < 30; i++) {
    const target = `/actions/gone-${i}`;
    const headers = { ...(await signatureHeaders(person, "GET", target)), [PROTOCOL_HEADER]: String(PROTOCOL), host: `127.0.0.1:${port}` };
    const socket = tls.connect({ host: "127.0.0.1", port, ca: cert, servername: "localhost" });
    socket.on("error", () => {});
    await new Promise((resolve) => socket.once("secureConnect", resolve));
    socket.write(`GET ${target} HTTP/1.1\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join("\r\n")}\r\n\r\n`);
    if (i % 3) await new Promise((resolve) => setTimeout(resolve, i % 3));
    socket.destroy();
  }
  await until(() => reached(dir).filter((r) => r.url.startsWith("/actions/gone-")).length > 0);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual((await request("/supervisor/health")).json, { ok: true });
  assert.equal(log(), before, "nothing logged");
});

test("/assistant/ takes a person's device's signed request and answers with the assistant engine's answer", async (t) => {
  const { request, signed, device, dir } = await door(t);
  const person = await device("person-1");
  const answered = await signed(person, "POST", "/assistant/name.set", '{"name":"Robin"}');
  assert.equal(answered.status, 200);
  assert.deepEqual(answered.json, { name: "Robin" });
  assert.deepEqual(commandsReached(dir).at(-1), { command: "name.set", input: { name: "Robin" } });
  const missing = await signed(person, "POST", "/assistant/task.get", '{"name":"evening"}');
  assert.equal(missing.status, 404);
  assert.deepEqual(missing.json, { kind: "not found", code: "no such task", task: "evening" }, "a refusal with a code comes through as it is");
  const wrong = await signed(person, "POST", "/assistant/task.get", '{"name":7}');
  assert.equal(wrong.status, 400);
  assert.deepEqual(wrong.json, { error: "The input of task.get does not match its schema: /name must be string.", kind: "bad request" }, "one in English as before");
  assert.equal((await signed(person, "GET", "/assistant/name.get")).status, 405);
  const long = "café ".repeat(50_000);
  const named = await signed(person, "POST", "/assistant/task.get", JSON.stringify({ name: long }));
  assert.equal(named.status, 404);
  assert.equal(named.json.task, long);

  const unsigned = await request("/assistant/name.get", { method: "POST", body: "{}" });
  assert.equal(unsigned.status, 401);
  assert.equal(unsigned.json.error, "This request is not signed by a paired device.");
  const revoked = await device("person-2");
  await signed(revoked, "DELETE", `/supervisor/devices/${revoked.device}`);
  assert.deepEqual((await signed(revoked, "POST", "/assistant/name.get", "{}")).json, { code: "device revoked", at: null });
  const stranger = { device: "nobody", privateKey: newKey().privateKey };
  assert.deepEqual((await signed(stranger, "POST", "/assistant/name.get", "{}")).json, { code: "device not paired" });

  const headers = { ...(await signatureHeaders(person, "POST", "/assistant/name.get", "{}")), "content-type": "application/json" };
  assert.equal((await request("/assistant/name.get", { method: "POST", body: "{}", headers })).status, 200);
  assert.match((await request("/assistant/name.get", { method: "POST", body: "{}", headers })).json.error, /was sent before/);
  const changed = { ...(await signatureHeaders(person, "POST", "/assistant/name.get", "{}")), "content-type": "application/json" };
  assert.equal((await request("/assistant/name.get", { method: "POST", body: '{"a":1}', headers: changed })).json.error, "The signature does not match this request.");
  const old = await signatureHeaders(person, "POST", "/assistant/name.get", "{}", { time: Date.now() - 60_000 });
  assert.match((await request("/assistant/name.get", { method: "POST", body: "{}", headers: old })).json.error, /signed before the supervisor started/);
});

test("/assistant/ passes on only the commands a person's device may send: the host's own (key.get) and unknown ones never reach the engine; the advanced settings do", async (t) => {
  const { signed, device, dir } = await door(t);
  const person = await device("person-1");
  const allowed = await signed(person, "POST", "/assistant/conversation.send", '{"id":1,"text":"hoi"}');
  assert.equal(allowed.status, 200, allowed.text);
  assert.deepEqual(allowed.json, { conversation: 1, message: 1, run: 1 });
  for (const [command, input, name] of [["name.get", {}, null], ["name.set", { name: "Robin" }, "Robin"]] as const) {
    const passed = await signed(person, "POST", `/assistant/${command}`, JSON.stringify(input));
    assert.equal(passed.status, 200, `${command}: ${passed.text}`);
    assert.deepEqual(passed.json, { name }, command);
  }
  const { commands } = createRequire(import.meta.url)("@yourcanvas/protocol/contracts/interface.json") as { commands: Record<string, { "x-host"?: boolean }> };
  const mayReach = Object.keys(commands).filter((name) => name !== "events" && !commands[name]!["x-host"]);
  for (const command of mayReach) await signed(person, "POST", `/assistant/${command}`, "{}");
  for (const command of ["key.get", "gallery.take", "runs.hold", "pair", "pairing.status", "made-up"]) {
    const refused = await signed(person, "POST", `/assistant/${command}`, '{"harness":"claude","settings":{}}');
    assert.equal(refused.status, 404, `${command}: ${refused.text}`);
    assert.deepEqual(refused.json, commands[command] ? { error: `There is no POST /assistant/${command}.` } : { code: "home older" }, command);
  }
  const reached = new Set(commandsReached(dir).map((c) => c.command));
  assert.deepEqual(mayReach.filter((command) => !reached.has(command)), [], "each of the contract's reached it");
  assert.deepEqual(["pair", "pairing.status", "made-up"].filter((command) => reached.has(command)), [], "none of the others");
  assert.ok(reached.has("settings.get") && reached.has("settings.take"), "the advanced settings reached it");
});

test("the harness sign-in is the assistant engine's: its commands pass through to it, and the supervisor has no route of its own for it", async (t) => {
  const { signed, device, dir } = await door(t);
  const person = await device("person-1");
  const sent = [["sign-in.list", {}], ["sign-in.start", { harness: "codex" }], ["sign-in.answer", { harness: "claude code", code: "a#b" }], ["sign-in.cancel", { harness: "codex" }]] as const;
  for (const [command, input] of sent) {
    const passed = await signed(person, "POST", `/assistant/${command}`, JSON.stringify(input));
    assert.notEqual(passed.status, 404, `${command}: ${passed.text}`);
  }
  assert.deepEqual(commandsReached(dir).filter((c) => c.command.startsWith("sign-in.")), sent.map(([command, input]) => ({ command, input })));
  for (const [method, target] of [["GET", "/supervisor/sign-in"], ["POST", "/supervisor/sign-in/start"]]) {
    const gone = await signed(person, method!, target!, method === "POST" ? '{"harness":"codex"}' : "");
    assert.deepEqual([gone.status >= 404 && gone.status <= 405, gone.json], [true, { code: "home older" }]);
  }
});

test("/assistant/events is the assistant engine's event stream as server-sent events, from a given time, every type as it comes (name changed too)", async (t) => {
  const { port, cert, device } = await door(t);
  const person = await device("person-1");
  const target = "/assistant/events?after=1000";
  const headers = await signatureHeaders(person, "GET", target);
  const text = await new Promise<string>((resolve, reject) => {
    const req = https.request({ host: "127.0.0.1", port, path: target, ca: cert, servername: "localhost", headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      assert.equal(res.headers["content-type"], "text/event-stream");
      let got = "";
      res.on("data", (d) => {
        got += d;
        if (got.endsWith('"name":"Robin"}}\n\n')) (resolve(got), req.destroy());
      });
    });
    req.on("error", reject);
    req.end();
  });
  assert.equal(text, [
    ": open", "",
    "id: run started:1", "event: run started", 'data: {"id":"run started:1","type":"run started","at":1001,"data":{"run":1,"task":"morning","kind":"fixed run","trigger":"schedule"}}', "",
    "id: run finished:1", "event: run finished", 'data: {"id":"run finished:1","type":"run finished","at":1002,"data":{"run":1,"task":"morning","outcome":{"kind":"done"}}}', "",
    "id: name changed:1", "event: name changed", 'data: {"id":"name changed:1","type":"name changed","at":1003,"data":{"name":"Robin"}}', "", "",
  ].join("\n"));
});

test("/supervisor/state is for a person's device only", async (t) => {
  const { request, signed, device } = await door(t);
  assert.equal((await request("/supervisor/state")).status, 401);
  const state = await signed(await device("person-1"), "GET", "/supervisor/state");
  assert.equal(state.status, 200);
  assert.equal(state.json.connectionEngine.state, "running");
  assert.equal(state.json.engineMachine.kind, "stand-in");
});

test("the front door listens on loopback only, unless the configuration opens it to the home network", async (t) => {
  const own = Object.values(networkInterfaces()).flat().find((i) => i && i.family === "IPv4" && !i.internal)?.address;
  if (!own) return t.skip("this machine has no address on a network");
  // A host's firewall may drop a connection to a closed port instead of refusing it, and Linux then tries for two minutes.
  const reach = (port: number) => new Promise<boolean>((resolve) => {
    const c = net.connect({ port, host: own, timeout: 1000 }, () => (c.destroy(), resolve(true)));
    c.on("timeout", () => (c.destroy(), resolve(false)));
    c.on("error", () => resolve(false));
  });
  for (const network of [false, true]) {
    const dir = testDir(t);
    const configuration = testConfiguration(dir, { network });
    const supervisor = await startSupervisor({ home: path.join(dir, "home"), configuration, machine: standInMachine(dir) });
    assert.equal(await reach(configuration.frontDoor.port), network, `network: ${network}`);
    await supervisor.stop();
  }
});

test("a quick read of the assistant engine that gets no answer within its time is out of reach, and its connection is closed", async (t) => {
  const { askAssistant, FAST_READS } = await import("../src/front-door.ts");
  const { makeSocketFolder, assistantSocket } = await import("@yourcanvas/protocol/socket-folder");
  const dir = testDir(t);
  const socket = assistantSocket(path.join(dir, "ae"));
  makeSocketFolder(path.dirname(socket));
  let closed = false;
  const server = net.createServer((c) => void c.resume().on("close", () => (closed = true)));
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  t.after(() => server.close());
  const began = Date.now();
  await assert.rejects(askAssistant(socket, "canvas.list", {}, 300), (e: { status?: number; coded?: { code?: string } }) => e.status === 503 && e.coded?.code === "engine unreachable");
  assert.ok(Date.now() - began < 2_000);
  await until(() => closed);
  for (const quick of ["health", "canvas.list", "canvas.get", "proposal.list", "sign-in.status", "task.get", "queue"]) assert.ok(FAST_READS.has(quick), quick);
  for (const slow of ["task.run", "proposal.run", "tile.open", "models.list", "conversation.send", "sign-in.start"]) assert.ok(!FAST_READS.has(slow), slow);
});

const sample = (r: Route) =>
  r.path.replace("{file+}", "app.js").replace("{source}", "weather").replace("{id}", "nobody").replace("{command}", "health").replace("{link}", "link")
    + (r.path === "/assistant/events" ? "?after=x" : "");

test("the route table is what the front door serves: every route answers, a path or method beside it does not, and only the open ones answer unsigned", async (t) => {
  const { request, signed, device, port, cert } = await door(t);
  const person = await device("phone");
  const noRoute = { code: "home older" };
  for (const r of ENGINE_ROUTES) {
    const target = r.path.replace(/\{[^}]+\}/g, "x");
    const unsigned = await request(target, { method: r.method });
    if (r.open) assert.notEqual(unsigned.status, 401, `${r.method} ${r.path} answers unsigned`);
    else assert.deepEqual([unsigned.status, unsigned.json], [401, { error: "This request is not signed by a paired device." }], `${r.method} ${r.path} unsigned`);
  }
  for (const r of ROUTES.filter((r) => r.upgrade)) {
    assert.equal((await upgrade(port, cert, { host: `pi4.local:${port}` }, sample(r))).status, "HTTP/1.1 101 Switching Protocols", `${r.path}, unsigned`);
  }
  const stops = (r: Route) => r.path === "/supervisor/restart";
  for (const r of ROUTES.filter((r) => !r.upgrade)) {
    const target = sample(r);
    const body = r.method === "POST" ? "{}" : "";
    if (!stops(r)) assert.notDeepEqual((await signed(person, r.method, target, body)).json, noRoute, `${r.method} ${r.path} is served`);
    const unsigned = await request(target, { method: r.method, body, headers: body ? { "content-type": "application/json" } : {} });
    if (r.open) assert.notEqual(unsigned.status, 401, `${r.method} ${r.path} answers unsigned`);
    else assert.deepEqual([unsigned.status, unsigned.json], [401, { error: "This request is not signed by a paired device." }], `${r.method} ${r.path} unsigned`);
    if (!r.path.startsWith("/supervisor/") && !r.path.startsWith("/assistant/")) continue;
    const other = await signed(person, "PATCH", target);
    assert.deepEqual([other.status, other.json], [405, noRoute], `PATCH ${r.path}`);
    const longer = `${target.split("?")[0]}/more`;
    if (ROUTES.some((x) => x.path.startsWith(`${r.path}/`))) continue;
    const beside = await signed(person, r.method, longer, body);
    assert.deepEqual([beside.status, beside.json], [404, noRoute], `${r.method} ${longer}`);
  }
  const restart = await signed(person, "POST", "/supervisor/restart", "{}");
  assert.deepEqual([restart.status, restart.json], [202, { restarting: true }], "the restart route answers before the door closes");
});
