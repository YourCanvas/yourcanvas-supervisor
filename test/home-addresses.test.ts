import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import https from "node:https";
import { networkInterfaces } from "node:os";
import type { NetworkInterfaceInfo } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { makeCertificate } from "../src/certificate.ts";
import { ask } from "../src/control.ts";
import { checkListener, homeAddresses, type AddressChecks } from "../src/home-addresses.ts";
import { homePaths } from "../src/home.ts";
import { Refused, signatureHeaders } from "../src/signing.ts";
import { frontDoorHosts } from "../src/supervisor.ts";
import { door } from "./support/door.ts";
import { testConfiguration, testDir, until } from "./support/home.ts";

const privateIP = "192.168.10.24";
const vpn = "100.72.33.4";
const alias = "pi.vpn.test";
const hostNetwork = (extra: string[] = [vpn]) => ({
  interfaces: {
    en0: [{ family: "IPv4", address: privateIP, internal: false } as NetworkInterfaceInfo],
    utun0: extra.map((address) => ({ family: "IPv4", address, internal: false } as NetworkInterfaceInfo)),
  },
  defaultRoute: ["en0"],
  localName: "pi",
});
const yes = () => true;
const endpoint = "/supervisor/addresses";

test("the HTTPS default port accepts both forms of the Host header", () => {
  const hosts = frontDoorHosts(443, [alias]);
  assert.ok(hosts.includes(alias) && hosts.includes(`${alias}:443`));
  assert.ok(!frontDoorHosts(7443, [alias]).includes(alias));
});

function book(t: TestContext, checks: AddressChecks = {}, network = () => hostNetwork(), own = false) {
  const dir = testDir(t);
  const file = path.join(dir, "front-door-ways.json");
  const cert = makeCertificate([alias, "home.test"]).cert;
  const frontDoor = testConfiguration(dir, { network: true }).frontDoor;
  if (own) frontDoor.cert = "provided";
  const make = () => homeAddresses({
    file, frontDoor, base: () => [own ? "home.test" : privateIP, "pi.local"], cert, connectHost: () => "relay.test", log: () => {},
    local: () => Object.values(network().interfaces).flat().map((i) => i.address),
    checks: { lookup: async () => [vpn], probe: async () => "ok", ...checks },
  });
  const b = make();
  return { ...b, file, make, port: frontDoor.port, add: (host: string) => b.change({ action: "add", host }, yes) };
}

const reason = (why: string) => (e: unknown) =>
  e instanceof Refused && e.coded?.code === "home address" && e.coded.reason === why;

test("a damaged address list disables changes and does not interfere with the primary address", async (t) => {
  const b = book(t);
  writeFileSync(b.file, "{");
  const broken = b.make();
  await broken.refresh();
  assert.deepEqual(broken.accepted(), []);
  assert.equal(broken.addresses()[0], `https://${privateIP}:${b.port}`);
  assert.equal(broken.view(true).canEdit, false);
  await assert.rejects(broken.change({ action: "add", host: alias }, yes), reason("unavailable"));
  assert.equal(readFileSync(b.file, "utf8"), "{");
});

test("a name resolves only to a private interface on this home before any TLS connection", async (t) => {
  const calls: string[] = [];
  let ips = [vpn, "198.51.100.1"];
  const b = book(t, { lookup: async () => ips, probe: async (ip) => (calls.push(ip), "ok") });
  for (const host of ["", "127.0.0.1", "localhost", "::1", "[fd00::1]", "0.0.0.0", "169.254.1.1", "100.63.255.255", "100.128.0.0",
    "172.32.0.1", "10.0.0.999", "0177.1", "0x0a01", "2130706433", "192.0.2.1", "https://pi", "pi:443", "user@pi", "*.vpn.test", "pi/path", "pi#x", "pi?x",
    "foo.connect.yourcanvas.ai", "relay.test", privateIP]) await assert.rejects(b.add(host), reason("invalid"), host);
  await assert.rejects(b.add(alias), reason("invalid"));
  ips = ["172.16.0.2"];
  await assert.rejects(b.add(alias), reason("unavailable"));
  await assert.rejects(b.add("192.168.10.25"), reason("unavailable"));
  assert.equal(existsSync(b.file), false);
  assert.deepEqual(calls, []);
  ips = [vpn, vpn];
  assert.deepEqual((await b.add("Pi.VPN.TEST")).extra, [alias]);
  assert.deepEqual(calls, [vpn]);
});

test("saved routes outside the LAN keep their order and survive a temporary loss, but stale names stop answering", async (t) => {
  let online = true;
  let match = true;
  const b = book(t, { probe: async () => match ? "ok" : "certificate" }, () => hostNetwork(online ? [vpn] : []));
  await b.add(alias);
  await b.add(alias);
  await b.add(vpn);
  const wanted = [privateIP, alias, vpn, "pi.local"].map((host) => `https://${host}:${b.port}`);
  assert.deepEqual(b.addresses(), wanted);
  assert.equal(statSync(b.file).mode & 0o777, 0o600);
  const restarted = b.make();
  assert.deepEqual(restarted.accepted(), []);
  await restarted.refresh();
  assert.deepEqual(restarted.addresses(), wanted);
  online = false;
  assert.deepEqual(restarted.accepted(), [], "an address the host lost is refused before the next timer");
  await restarted.refresh();
  assert.deepEqual(restarted.addresses(), wanted);
  assert.deepEqual(restarted.accepted(), []);
  assert.deepEqual(restarted.view(true).unavailable, [alias, vpn]);
  assert.throws(() => restarted.via(vpn), reason("unavailable"));
  online = true;
  match = false;
  await restarted.refresh();
  assert.deepEqual(restarted.addresses(), [wanted[0], wanted[3]]);
  assert.deepEqual(restarted.accepted(), []);
  online = false;
  await restarted.refresh();
  assert.deepEqual(restarted.addresses(), [wanted[0], wanted[3]], "temporary loss does not clear a failed certificate check");
  online = true;
  match = true;
  await restarted.refresh();
  assert.deepEqual(restarted.accepted(), [alias, vpn]);
  await restarted.change({ action: "remove", host: alias }, yes);
  assert.equal(restarted.known.has(alias), true, "still scrubbed");
  assert.deepEqual(restarted.accepted(), [vpn]);
  assert.deepEqual(JSON.parse(readFileSync(b.file, "utf8")), { format: 1, hosts: [vpn] });
});

test("the address limit, Windows interface reports and certificate renewals apply before publishing a route", async (t) => {
  let now = 0;
  const b = book(t, { now: () => now }, () => hostNetwork([]));
  await assert.rejects(b.add(vpn), reason("unavailable"));
  b.report([vpn]);
  assert.deepEqual(b.view(true).suggestions, [vpn]);
  for (let i = 0; i < 8; i++) await b.add(`pi${i}.test`);
  await assert.rejects(b.add(alias), reason("limit"));
  now += 181_000;
  await b.refresh();
  assert.deepEqual(b.accepted(), []);
  const own = book(t, {}, undefined, true);
  await assert.rejects(own.add(vpn), reason("certificate"));
  await assert.rejects(own.add("other.vpn.test"), reason("certificate"));
  await own.add(alias);
  assert.deepEqual(own.accepted(), [alias]);
  own.renew(makeCertificate(["home.test"]).cert);
  assert.deepEqual(own.accepted(), []);
  assert.deepEqual(own.addresses(), [`https://home.test:${own.port}`]);
});

test("an older in-flight verification cannot restore a removed address or grant a revoked device a change", async (t) => {
  let finish: (() => void) | undefined;
  let block = false;
  const b = book(t, { probe: async () => {
    if (block) await new Promise<void>((done) => (finish = done));
    return "ok";
  } });
  await b.add(vpn);
  block = true;
  const check = b.refresh();
  await b.change({ action: "remove", host: vpn }, yes);
  finish!();
  await check;
  assert.deepEqual(b.accepted(), []);
  let trusted = true;
  const pending = b.change({ action: "add", host: vpn }, () => trusted);
  trusted = false;
  finish!();
  await assert.rejects(pending, reason("local"));
  assert.deepEqual(b.accepted(), []);
});

test("only the local paired desktop can edit addresses, and both the Host check and the signed state follow changes", async (t) => {
  let online = true;
  const h = await door(t, {
    frontDoor: { network: true }, hostNetwork: () => hostNetwork(online ? [vpn] : []), names: { checks: { lookup: async () => [vpn], probe: async () => "ok" } },
  });
  const { port, home, signed, request, supervisor } = h;
  const fingerprint = new X509Certificate(h.cert).fingerprint256;
  assert.equal(await checkListener("127.0.0.1", port, fingerprint), "ok");
  assert.equal(await checkListener("127.0.0.1", port, "wrong"), "certificate");
  const paths = homePaths(home);
  const via = `${alias}:${port}`;
  const main = `https://${privateIP}:${port}`;
  const cli = async (...args: string[]) => (await promisify(execFile)(process.execPath, [
    fileURLToPath(new URL("../src/main.ts", import.meta.url)), ...args, "--home", home,
  ])).stdout.trim();
  assert.deepEqual(JSON.parse(await cli("addresses", "--add", alias, "--json")).extra, [alias]);
  assert.equal(await cli("addresses"), ["Home addresses", `  ${main}`, `  https://${via}`, `  https://pi.local:${port}`,
    "Other addresses on this computer", `  ${vpn}`].join("\n"));
  assert.equal(new URL(await cli("pairing-link", "--via", alias)).origin, `https://${via}`);
  assert.equal(new URL(await supervisor.pairingLink()).origin, main);
  await assert.rejects(supervisor.pairingLink("other.test"), reason("unavailable"));
  online = false;
  assert.equal(await cli("addresses"), ["Home addresses", `  ${main}`, `  https://pi.local:${port}`, `  ${alias} (unavailable)`].join("\n"));
  online = true;
  assert.deepEqual(JSON.parse(await cli("addresses", "--remove", alias, "--json")).extra, []);
  const phone = await h.device("Phone");
  const desktop = await h.device("Desktop");
  const add = JSON.stringify({ action: "add", host: alias });
  const remove = JSON.stringify({ action: "remove", host: alias });
  assert.equal((await request(endpoint)).status, 401);
  assert.equal((await request(endpoint, { method: "POST", body: add })).status, 401);
  assert.equal((await signed(phone, "POST", endpoint, add)).status, 403);
  assert.equal((await request("/supervisor/health", { host: via })).status, 421);
  assert.equal((await ask(paths.socket, "this-machine", 1000, { device: desktop.device }))?.ok, true);
  assert.deepEqual((await signed(desktop, "GET", endpoint)).json.suggestions, [vpn]);
  assert.equal((await signed(desktop, "POST", endpoint, add)).status, 200);
  const active = (await signed(phone, "GET", endpoint)).json;
  assert.equal(active.canEdit, false);
  assert.deepEqual(active.suggestions, []);
  assert.deepEqual(active.addresses, [main, `https://${via}`, `https://pi.local:${port}`]);
  const state = (await signed(phone, "GET", "/supervisor/state", "", via)).json;
  assert.deepEqual(state.frontDoor.addresses, active.addresses);
  assert.equal(state.frontDoor.address, main);
  assert.equal((await signed(phone, "POST", endpoint, remove)).status, 403);
  assert.equal((await signed(desktop, "POST", endpoint, remove)).status, 200);
  assert.equal((await request("/supervisor/health", { host: via })).status, 421);
  assert.equal((await request("/supervisor/health", { host: `${privateIP}:${port}` })).status, 200);
  assert.equal(new X509Certificate(readFileSync(paths.certificate)).fingerprint256, fingerprint);
  assert.equal(h.machine.starts.length, 1);
});

test("Windows reports IPs through the control socket without registering a device and keeps an approved address after the desktop quits", async (t) => {
  let now = 0;
  const h = await door(t, {
    frontDoor: { network: true }, hostNetwork: () => hostNetwork([]),
    names: { checks: { now: () => now, probe: async () => "ok" } },
  });
  const socket = homePaths(h.home).socket;
  const report = async (addresses: string[]) => ask(socket, "windows-addresses", 1000, { addresses });
  const reach = async () => (await h.request("/supervisor/health", { host: `${vpn}:${h.port}` })).status;
  assert.ok((await report([vpn]))?.ok);
  assert.equal(await reach(), 421, "interface discovery never opts in an address");
  assert.ok((await ask(socket, "addresses", 1000, { action: "add", host: vpn }))?.ok);
  const phone = await h.device("Phone");
  assert.equal((await h.signed(phone, "POST", "/supervisor/windows-addresses", JSON.stringify({ addresses: [] }))).status, 404);
  assert.equal((await h.signed(phone, "GET", endpoint)).json.canEdit, false);
  for (let minute = 1; minute <= 8; minute++) {
    now += 60_000;
    assert.ok((await report([vpn]))?.ok);
    assert.equal(await reach(), 200);
  }
  now += 181_000;
  assert.equal(await reach(), 421, "expired reports are not evidence of local ownership");
  assert.ok((await report([vpn]))?.ok);
  await until(async () => (await reach()) === 200);
  assert.ok((await report([]))?.ok);
  assert.equal(await reach(), 421);
  assert.equal((await report(["not-an-ip"]))?.ok, false);
});

test("loopback-only homes do not accept new direct routes", async (t) => {
  const h = await door(t);
  const socket = homePaths(h.home).socket;
  const refused = await ask(socket, "addresses", 1000, { action: "add", host: vpn });
  assert.deepEqual(refused?.coded, { code: "home address", reason: "network" });
  assert.deepEqual((await h.signed(await h.device("Phone"), "GET", endpoint)).json.addresses, []);
});

test("even a device marked as local must use the loopback connection to edit addresses", async (t) => {
  const ip = Object.values(networkInterfaces()).flat().find((i) => i && i.family === "IPv4" && !i.internal)?.address;
  if (!ip) return t.skip("this computer has no network interface");
  const h = await door(t, { frontDoor: { network: true }, hostNetwork });
  const device = await h.device("Desktop");
  assert.equal((await ask(homePaths(h.home).socket, "this-machine", 1000, { device: device.device }))?.ok, true);
  const body = JSON.stringify({ action: "remove", host: alias });
  const headers = await signatureHeaders(device, "POST", endpoint, body);
  const status = await new Promise((resolve, reject) => {
    const req = https.request({
      host: ip, port: h.port, path: endpoint, method: "POST", ca: h.cert, servername: "localhost",
      headers: { host: `127.0.0.1:${h.port}`, ...headers, "content-type": "application/json" },
    }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on("error", reject);
    req.end(body);
  });
  assert.equal(status, 403);
});
