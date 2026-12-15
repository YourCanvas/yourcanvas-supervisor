import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import https from "node:https";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import tls from "node:tls";
import { X509Certificate } from "node:crypto";
import { connectNameIn, isConnectKey, isHomeAddress } from "@yourcanvas/protocol/connect";
import { PROTOCOL, PROTOCOL_HEADER } from "@yourcanvas/protocol/signing";
import { makeCertificate } from "../src/certificate.ts";
import { keyHash, type ConnectTiming } from "../src/connect.ts";
import type { Wait } from "../src/kept.ts";
import { ask } from "../src/control.ts";
import { homePaths } from "../src/home.ts";
import { newKey, signatureHeaders, type DeviceKey } from "../src/signing.ts";
import { standInAccountService } from "./stand-ins/account-service.ts";
import { standInRelay } from "./stand-ins/relay.ts";
import type { Answer } from "./support/door.ts";
import { until } from "./support/home.ts";
import { heldPauses } from "./support/pauses.ts";
import { host } from "./support/host.ts";

const SECOND_MS = 20;
const FIRST_REQUEST_MS = 400;
const FAST: Partial<ConnectTiming> = { pauseMs: [50, 400], certificateMs: 25, offMs: 300, tickMs: 50, wakeMs: 30_000 };

async function connectHost(t: test.TestContext, { timing = {}, now, wait, client }: { timing?: Partial<ConnectTiming>; now?: () => number; wait?: Wait; client?: string } = {}) {
  const s = await standInAccountService(t, { secondMs: SECOND_MS });
  const relay = await standInRelay(t);
  s.connect.relay = { host: "localhost", port: relay.port, keys: [relay.keyHash] };
  const h = await host(t, {
    configure: (c) => {
      c.account.address = s.address;
      c.frontDoor.names = ["pi4.local"];
      if (client) c.frontDoor.client = client;
    },
    options: { account: { ca: s.cert, secondMs: SECOND_MS }, connect: { timing: { ...FAST, ...timing }, now, wait, firstRequestMs: FIRST_REQUEST_MS } },
  });
  const phone = await h.device("Phone");
  const started = await h.signed(phone, "POST", "/supervisor/account/start", {});
  s.approve(started.json.code);
  await until(async () => (await h.signed(phone, "GET", "/supervisor/account")).json.state === "signed in");
  const paths = homePaths(h.home);
  let connectCert = "";
  let url = new URL("https://none.invalid");

  async function turnOn(): Promise<void> {
    const on = await h.signed(phone, "POST", "/supervisor/connect/on", {});
    assert.equal(on.status, 200, on.text);
    assert.equal(on.json.state, "setting up");
    url = new URL(on.json.address);
    const made = makeCertificate([url.hostname]);
    writeFileSync(paths.connectCertificateKey, made.key, { mode: 0o600 });
    writeFileSync(paths.connectCertificate, made.cert, { mode: 0o600 });
    connectCert = made.cert;
    await until(() => relay.waiting() === 4);
  }

  const viaConnect = (target: string, o: { method?: string; headers?: Record<string, string>; body?: string; host?: string } = {}) =>
    new Promise<Answer & { peer: string }>((resolve, reject) => {
      const req = https.request({
        host: "127.0.0.1", port: relay.phonePort, servername: url.hostname, ca: connectCert, method: o.method ?? "GET", path: target, agent: false,
        headers: { host: o.host ?? url.host, [PROTOCOL_HEADER]: String(PROTOCOL), ...o.headers },
      }, (res) => {
        const parts: Buffer[] = [];
        const peer = (res.socket as tls.TLSSocket).getPeerX509Certificate()!.fingerprint256;
        res.on("data", (d: Buffer) => parts.push(d));
        res.on("end", () => {
          const bytes = Buffer.concat(parts);
          const text = bytes.toString("utf8");
          resolve({ status: res.statusCode!, headers: res.headers, text, bytes, peer, json: (() => { try { return JSON.parse(text); } catch { return undefined; } })() });
        });
      });
      req.on("error", reject);
      req.end(o.body);
    });
  const signedVia = async (key: DeviceKey, method: string, target: string, input?: unknown) => {
    const body = input === undefined ? "" : JSON.stringify(input);
    return viaConnect(target, { method, body, headers: { ...(await signatureHeaders(key, method, target, body)), ...(body ? { "content-type": "application/json" } : {}) } });
  };
  const view = async () => (await h.signed(phone, "GET", "/supervisor/connect")).json;
  return { ...h, s, relay, phone, paths, turnOn, viaConnect, signedVia, view, url: () => url, connectCert: () => connectCert };
}

test("Connect on: one name, kept in the clear; the tunnel opens with four waiting; a phone's TLS through the relay ends at the door with the Connect certificate", async (t) => {
  const h = await connectHost(t);
  assert.deepEqual(await h.view(), { state: "off", address: null, certificateEnds: null, reason: null });
  await h.turnOn();
  const kept = JSON.parse(readFileSync(h.paths.connect, "utf8"));
  assert.deepEqual({ ...kept, acmeKey: undefined }, { format: 1, name: connectNameIn(h.url().host), address: h.url().origin, acmeKey: undefined });
  assert.equal(kept.acmeKey.crv, "P-256");
  assert.equal(JSON.parse(readFileSync(h.paths.connectKey, "utf8")).format, 1);
  for (const file of [h.paths.connect, h.paths.connectKey]) assert.equal(statSync(file).mode & 0o777, 0o600);

  const view = await h.view();
  assert.equal(view.state, "on");
  assert.equal(view.address, h.url().origin);
  assert.equal(view.reason, null);
  assert.equal(view.certificateEnds, new Date(new X509Certificate(h.connectCert()).validTo).toISOString());
  assert.equal(h.relay.counts.greetings, 1);

  const through = await h.viaConnect("/supervisor/health");
  assert.equal(through.status, 200, through.text);
  assert.equal(through.peer, new X509Certificate(h.connectCert()).fingerprint256);
  assert.equal((await h.request("/supervisor/health")).status, 200);
  await until(() => h.relay.waiting() === 4);

  const again = await h.signed(h.phone, "POST", "/supervisor/connect/on", {});
  assert.equal(again.json.address, h.url().origin);
  assert.equal(h.s.connect.homes.size, 1);

  const state = (await h.signed(h.phone, "GET", "/supervisor/state")).json;
  assert.deepEqual(state.frontDoor.connect, { address: h.url().origin, keys: [keyHash(new X509Certificate(h.connectCert()).publicKey)] });
  assert.equal((await ask(h.paths.socket, "this-machine", 1000, { device: h.phone.device }))?.ok, true);
  const edit = await h.signedVia(h.phone, "POST", "/supervisor/addresses", { action: "add", host: "100.72.33.4" });
  assert.deepEqual([edit.status, edit.json], [403, { code: "home address", reason: "local" }]);
  assert.match(h.log(), /Connect was turned on from the device Phone \(.+\): this home's address on Connect is https:\/\/[a-z0-9]{12}\.connect\.yourcanvas\.ai:9443\./);
  assert.match(h.log(), /The tunnel to the relay is open/);
  assert.doesNotMatch(h.log(), new RegExp(JSON.parse(readFileSync(h.paths.connectKey, "utf8")).privateKey.d));
  assert.ok(!h.log().includes(kept.acmeKey.d));
});

test("through Connect: a new device pairs and signs; the pairing link carries the other way; each way answers only its own Host; a connection without a request is closed", async (t) => {
  const h = await connectHost(t);
  await h.turnOn();
  const code = (await h.signed(h.phone, "POST", "/supervisor/devices/code", {})).json.code;
  const { privateKey, publicKey } = newKey();
  const paired = await h.viaConnect("/supervisor/pair", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Laptop", publicKey, code }) });
  assert.equal(paired.status, 201, paired.text);
  const laptop = { device: paired.json.id, privateKey };
  assert.match(h.log(), /The device Laptop \(.+\) was paired through Connect, added by the device Phone/);
  const state = await h.signedVia(laptop, "GET", "/supervisor/state");
  assert.equal(state.status, 200, state.text);
  assert.equal(state.json.frontDoor.connect.address, h.url().origin);

  assert.equal((await h.viaConnect("/supervisor/health", { host: `127.0.0.1:${h.port}` })).status, 421);
  assert.equal((await h.viaConnect("/supervisor/health", { host: `pi4.local:${h.port}` })).status, 421);
  assert.equal((await h.request("/supervisor/health", { headers: { host: h.url().host } })).status, 421);

  await until(() => h.relay.waiting() === 4);
  const idle = tls.connect({ host: "127.0.0.1", port: h.relay.phonePort, servername: h.url().hostname, ca: h.connectCert() });
  await new Promise((resolve) => idle.once("secureConnect", resolve));
  const opened = Date.now();
  await new Promise((resolve) => idle.once("close", resolve));
  assert.ok(Date.now() - opened >= FIRST_REQUEST_MS - 50 && Date.now() - opened < FIRST_REQUEST_MS + 1_500);

  const reset = await ask(h.paths.socket, "reset-pairing", 30_000, { confirm: "reset pairing" });
  assert.ok(reset?.ok, String(reset?.error));
  const link = new URL(String((await ask(h.paths.socket, "pairing-link", 10_000))!.answer));
  const values = new URLSearchParams(link.hash.slice(1));
  assert.equal(link.host, `pi4.local:${h.port}`);
  assert.equal(values.get("connect"), h.url().host);
  assert.equal(connectNameIn(values.get("connect") ?? ""), connectNameIn(h.url().host));
  assert.ok(isConnectKey(values.get("connectKey")));
  assert.equal(values.get("connectKey"), keyHash(new X509Certificate(h.connectCert()).publicKey));
  assert.ok(isHomeAddress(link.host));
  assert.deepEqual([...values.keys()], ["code", "certificate", "connect", "connectKey"]);
});

test("a locked host keeps its tunnel and is unlocked from far away", async (t) => {
  const h = await connectHost(t);
  await h.turnOn();
  await h.encryptOn("correct horse battery");
  await h.restart();
  assert.equal((await h.state()).lock, "locked");
  await until(() => h.relay.waiting() === 4);
  assert.equal(h.relay.counts.greetings, 2);
  const locked = await h.signedVia(h.phone, "GET", "/supervisor/state");
  assert.equal(locked.json.lock, "locked");
  assert.equal((await h.viaConnect("/supervisor/health")).status, 423);
  const unlocked = await h.signedVia(h.phone, "POST", "/supervisor/unlock", { password: "correct horse battery" });
  assert.equal(unlocked.status, 200, unlocked.text);
  assert.equal(unlocked.json.lock, "unlocked");
  for (const file of [h.paths.connect, h.paths.connectKey, h.paths.connectCertificate, h.paths.connectCertificateKey]) assert.ok(existsSync(file), file);
});

test("the reconnect rules: dialled again after a loss, a bye or a silent relay; a new ticket on the open tunnel; pauses that grow; connect off asks every while; a name gone stops", async (t) => {
  const pauses = heldPauses();
  const h = await connectHost(t, { timing: { pingMs: 100, pongMs: 150 }, wait: pauses.wait });
  h.s.connect.ticketSeconds = 3;
  await h.turnOn();
  await until(() => h.relay.counts.tickets >= 2);
  assert.equal(h.relay.counts.controls, 1);
  const about = (ms: number, base: number) => assert.ok(ms >= base * 0.8 && ms <= base * 1.2, `${ms} ms, not about ${base}`);

  h.relay.close();
  about(await pauses.pass(), 50);
  await until(() => h.relay.counts.greetings === 2 && h.relay.waiting() === 4);
  assert.match(h.log(), /The tunnel to the relay was lost: it is dialled again\./);

  h.relay.bye("replaced");
  about(await pauses.pass(), 100);
  await until(() => h.relay.counts.greetings === 3);
  assert.match(h.log(), /The relay replaced this tunnel with a newer one for the same name/);

  h.relay.silent();
  about(await pauses.next(), 200);
  h.relay.silent(false);
  pauses.end();
  await until(() => h.relay.counts.greetings === 4);

  h.relay.down();
  for (let i = 0; i < 3; i++) {
    const before = h.s.connect.tickets;
    about(await pauses.pass(), 400);
    await until(() => h.s.connect.tickets === before + 1);
  }
  about(await pauses.next(), 400);
  assert.equal((await h.view()).reason?.code, "connect relay unreachable");
  await h.relay.up();
  pauses.end();
  await until(() => h.relay.open() && h.relay.waiting() === 4);
  assert.equal((await h.view()).reason, null);

  h.s.connect.on = false;
  h.relay.close();
  about(await pauses.pass(), 400);
  await until(async () => (await h.view()).reason?.code === "connect off");
  assert.match(h.log(), /The account service has Connect off for this host's account/);
  h.s.connect.on = true;
  assert.equal(await pauses.pass(), 300);
  await until(() => h.relay.open());

  h.s.connect.homes.clear();
  h.relay.close();
  about(await pauses.pass(), 400);
  await until(async () => (await h.view()).reason?.code === "connect name gone");
  assert.match(h.log(), /no longer knows the name of this home/);
  assert.equal(pauses.asked().length, 10);
});

test("the host slept: the relay is dialled again at once, not after the pause", async (t) => {
  let jump = 0;
  const pauses = heldPauses();
  const h = await connectHost(t, { timing: { pauseMs: [10_000, 60_000] }, now: () => Date.now() + jump, wait: pauses.wait });
  await h.turnOn();
  h.relay.down();
  await until(async () => (await h.view()).reason?.code === "connect relay unreachable");
  await h.relay.up();
  assert.ok(await pauses.next() >= 8_000);
  assert.equal(h.relay.open(), false);
  jump += 60_000;
  assert.equal(await pauses.next(), 0);
  pauses.end();
  await until(() => h.relay.open());
});

test("a clock the account service says differs: Connect goes by the service's time", async (t) => {
  const h = await connectHost(t);
  h.s.connect.clock = () => Date.now() + 5 * 60_000;
  await h.turnOn();
  assert.match(h.log(), /The account service's clock differs from this host's/);
  assert.equal(h.relay.counts.greetings, 1);
});

test("a false relay gets not one byte: its key is not the one the account service named", async (t) => {
  const h = await connectHost(t);
  h.s.connect.relay = { ...h.s.connect.relay, keys: ["ab".repeat(32)] };
  const on = await h.signed(h.phone, "POST", "/supervisor/connect/on", {});
  const url = new URL(on.json.address);
  const made = makeCertificate([url.hostname]);
  writeFileSync(h.paths.connectCertificateKey, made.key, { mode: 0o600 });
  writeFileSync(h.paths.connectCertificate, made.cert, { mode: 0o600 });
  await until(() => h.relay.counts.dialled >= 2);
  assert.equal(h.relay.counts.appBytes, 0);
  assert.equal(h.relay.counts.tickets, 0);
  assert.equal(h.relay.counts.dataLines, 0);
  assert.equal((await h.view()).reason?.code, "connect relay unreachable");
  assert.match(h.log(), /is not the one the account service named: nothing was sent to it\./);
});

test("data connections are TLS to the pinned relay: never plain; one to another key gets no token and hands nothing to the door", async (t) => {
  const h = await connectHost(t);
  await h.turnOn();
  assert.equal(h.relay.counts.dataLines, 4);
  assert.equal((await h.viaConnect("/supervisor/health")).status, 200);
  await until(() => h.relay.waiting() === 4 && h.relay.counts.dataLines === 5);

  h.relay.falseData();
  for (let i = 0; i < 4; i++) h.relay.drop();
  await until(() => h.relay.counts.dialled >= 6);
  await assert.rejects(h.viaConnect("/supervisor/health"));
  assert.equal(h.relay.counts.falseDataBytes, 0);
  assert.equal(h.relay.waiting(), 0);

  h.relay.falseData(false);
  await until(() => h.relay.waiting() === 4);
  assert.equal((await h.viaConnect("/supervisor/health")).status, 200);
  assert.equal(h.relay.counts.plainLines, 0);
  assert.equal(h.relay.counts.falseDataBytes, 0);
});

test("Connect off: the name freed, the tunnel closed, Connect's files gone; on needs a signed-in host and an account with Connect", async (t) => {
  const h = await connectHost(t);
  await h.turnOn();
  const off = await h.signed(h.phone, "POST", "/supervisor/connect/off", {});
  assert.equal(off.status, 200, off.text);
  assert.deepEqual(off.json, { state: "off", address: null, certificateEnds: null, reason: null });
  assert.equal(h.s.connect.homes.size, 0);
  await until(() => !h.relay.open());
  for (const file of [h.paths.connect, h.paths.connectKey, h.paths.connectCertificate, h.paths.connectCertificateKey]) assert.equal(existsSync(file), false, file);
  assert.equal((await h.signed(h.phone, "GET", "/supervisor/state")).json.frontDoor.connect, null);
  assert.match(h.log(), /Connect was turned off from the device Phone \(.+\): the name [a-z0-9]{12} is freed/);

  h.s.connect.on = false;
  const refused = await h.signed(h.phone, "POST", "/supervisor/connect/on", {});
  assert.equal(refused.status, 409);
  assert.deepEqual(refused.json, { code: "connect off" });
  await h.signed(h.phone, "POST", "/supervisor/account/sign-out", {});
  const signedOut = await h.signed(h.phone, "POST", "/supervisor/connect/on", {});
  assert.deepEqual(signedOut.json, { code: "account not signed in" });
  assert.equal((await h.request("/supervisor/connect")).status, 401);
});

test("review: a request through Connect whose body never comes is closed by the first-request rule", async (t) => {
  const h = await connectHost(t);
  await h.turnOn();
  const slow = tls.connect({ host: "127.0.0.1", port: h.relay.phonePort, servername: h.url().hostname, ca: h.connectCert() });
  await new Promise((resolve) => slow.once("secureConnect", resolve));
  slow.write(`POST /supervisor/pair HTTP/1.1\r\nhost: ${h.url().host}\r\ncontent-type: application/json\r\ncontent-length: 100\r\n\r\n{`);
  const opened = Date.now();
  await new Promise((resolve) => slow.once("close", resolve));
  assert.ok(Date.now() - opened < FIRST_REQUEST_MS + 1_500);
});

test("review: a new ticket that fails is asked for again before the old one ends, and the tunnel stays", async (t) => {
  const h = await connectHost(t);
  h.s.connect.ticketSeconds = 9;
  await h.turnOn();
  let failed = 0;
  h.s.answer((req, res) => {
    if (req.path !== "/api/connect/ticket" || failed) return false;
    failed++;
    res.writeHead(503, { "content-type": "application/json" }).end("{}");
    return true;
  });
  await until(() => failed === 1 && h.relay.counts.tickets >= 2);
  assert.equal(h.relay.counts.controls, 1);
  assert.match(h.log(), /No new ticket for the tunnel \(account service error\)/);
});

test("review: a GET through Connect whose answer is read slowly is not cut by the first-request rule", async (t) => {
  const client = mkdtempSync(path.join(tmpdir(), "ycs-client-"));
  t.after(() => rmSync(client, { recursive: true, force: true }));
  writeFileSync(path.join(client, "big.js"), Buffer.alloc(16 * 1024 * 1024, 0x61));
  const h = await connectHost(t, { client });
  await h.turnOn();
  const slow = tls.connect({ host: "127.0.0.1", port: h.relay.phonePort, servername: h.url().hostname, ca: h.connectCert() });
  await new Promise((resolve) => slow.once("secureConnect", resolve));
  slow.pause();
  slow.write(`GET /client/big.js HTTP/1.1\r\nhost: ${h.url().host}\r\n\r\n`);
  await sleep(FIRST_REQUEST_MS + 300);
  let got = 0;
  slow.on("data", (d: Buffer) => (got += d.length));
  slow.resume();
  await until(() => got > 16 * 1024 * 1024 || slow.destroyed).catch(() => {});
  assert.ok(got > 16 * 1024 * 1024, `got ${got}`);
  slow.destroy();
});
