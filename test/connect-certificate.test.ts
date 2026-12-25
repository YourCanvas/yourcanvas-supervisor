import assert from "node:assert/strict";
import { X509Certificate } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { keyHash, type ConnectTiming } from "../src/connect.ts";
import { homePaths } from "../src/home.ts";
import { standInAccountService } from "./stand-ins/account-service.ts";
import { standInRelay } from "./stand-ins/relay.ts";
import { until as waitUntil } from "./support/home.ts";
import { host } from "./support/host.ts";
import { leaf, pebble } from "./support/pebble.ts";

const SECOND_MS = 20;
let said = () => "";
const until = (check: () => boolean | Promise<boolean>) => waitUntil(check).catch((error) => {
  throw new Error(`${error.message}\n${said()}`);
});
const FAST: Partial<ConnectTiming> = { pauseMs: [50, 400], certificateMs: 50, offMs: 300, tickMs: 50, wakeMs: 60_000, acmePollMs: 100, ariMs: 300 };

async function acmeHost(t: test.TestContext, { timing = {}, now, dns = true }: { timing?: Partial<ConnectTiming>; now?: () => number; dns?: boolean } = {}) {
  const ca = await pebble(t);
  const s = await standInAccountService(t, { secondMs: SECOND_MS });
  if (dns) s.connect.dns = ca.dns;
  const relay = await standInRelay(t);
  s.connect.relay = { host: "localhost", port: relay.port, keys: [relay.keyHash] };
  const h = await host(t, {
    configure: (c) => {
      c.account.address = s.address;
      c.connect.acme = ca.directory;
      c.frontDoor.names = ["pi4.local"];
    },
    options: { account: { ca: s.cert, secondMs: SECOND_MS }, connect: { timing: { ...FAST, ...timing }, now, acmeCa: ca.ca } },
  });
  const phone = await h.device("Phone");
  const started = await h.signed(phone, "POST", "/supervisor/account/start", {});
  s.approve(started.json.code);
  await until(async () => (await h.signed(phone, "GET", "/supervisor/account")).json.state === "signed in");
  const paths = homePaths(h.home);
  said = () => h.log();
  const view = async () => (await h.signed(phone, "GET", "/supervisor/connect")).json;
  const certificate = () => readFileSync(paths.connectCertificate, "utf8");
  const on = async () => {
    const answer = await h.signed(phone, "POST", "/supervisor/connect/on", {});
    assert.equal(answer.status, 200, answer.text);
    assert.equal(answer.json.state, "setting up");
    return answer.json.address as string;
  };
  return { ...h, ca, s, relay, phone, paths, view, certificate, on };
}

test("the first certificate: Connect stays at setting up until ACME has it, then goes on by itself", async (t) => {
  const h = await acmeHost(t);
  const address = await h.on();
  const name = new URL(address).hostname.split(".")[0]!;
  assert.equal(JSON.parse(readFileSync(h.paths.connect, "utf8")).name, name);
  await until(async () => (await h.view()).state === "on");
  await until(() => h.relay.waiting() === 4);

  const x509 = new X509Certificate(h.certificate());
  assert.ok(x509.checkHost(new URL(address).hostname));
  assert.doesNotMatch(x509.issuer, /yourcanvas supervisor/);
  assert.equal(await h.ca.status(h.certificate()), "Valid");
  assert.deepEqual(h.s.connect.challenges, [`set ${name}`, `clear ${name}`]);
  for (const file of [h.paths.connect, h.paths.connectCertificate, h.paths.connectCertificateKey]) assert.equal(statSync(file).mode & 0o777, 0o600);

  const view = await h.view();
  assert.equal(view.reason, null);
  assert.equal(view.certificateEnds, new Date(x509.validTo).toISOString());
  const state = (await h.signed(h.phone, "GET", "/supervisor/state")).json;
  assert.deepEqual(state.frontDoor.connect, { address, keys: [keyHash(x509.publicKey)] });
  assert.match(h.log(), /Connect got its certificate by ACME\./);
  const acmeKey = JSON.parse(readFileSync(h.paths.connect, "utf8")).acmeKey;
  assert.ok(!h.log().includes(acmeKey.d));
});

test("renewal when the authority's window says: the order names the certificate it replaces, and the key stays, so connectKey does not change", async (t) => {
  const h = await acmeHost(t);
  await h.on();
  await until(async () => (await h.view()).state === "on");
  const first = h.certificate();
  const pin = (await h.signed(h.phone, "GET", "/supervisor/state")).json.frontDoor.connect.keys;

  await h.ca.setWindow(leaf(first), new Date(Date.now() - 60_000), new Date(Date.now() - 1_000));
  await until(() => h.certificate() !== first);
  const second = h.certificate();
  assert.notEqual(new X509Certificate(second).serialNumber, new X509Certificate(first).serialNumber);
  assert.ok(new X509Certificate(second).publicKey.equals(new X509Certificate(first).publicKey));
  assert.ok(/has been marked as replaced/.test(h.ca.output()), "Pebble did not take the order's replaces");
  assert.match(h.log(), /The Connect certificate was renewed by ACME, with the same key\./);
  await until(async () => (await h.view()).certificateEnds === new Date(new X509Certificate(second).validTo).toISOString());
  assert.deepEqual((await h.signed(h.phone, "GET", "/supervisor/state")).json.frontDoor.connect.keys, pin);
  assert.equal((await h.view()).reason, null);
});

test("without a window from the authority, renewal comes at two thirds of the certificate's life", async (t) => {
  let shift = 0;
  const h = await acmeHost(t, { now: () => Date.now() + shift });
  await h.on();
  await until(async () => (await h.view()).state === "on");
  const first = h.certificate();
  await h.ca.setAnswer(leaf(first), "{}");
  await sleep(700);
  assert.equal(h.certificate(), first);
  const x509 = new X509Certificate(first);
  const life = Date.parse(x509.validTo) - Date.parse(x509.validFrom);
  shift = Math.round(Date.parse(x509.validFrom) + (life * 2) / 3 - 60_000 - Date.now());
  await sleep(500);
  assert.equal(h.certificate(), first);
  shift += 120_000;
  await until(() => h.certificate() !== first);
  assert.ok(new X509Certificate(h.certificate()).publicKey.equals(x509.publicKey));
});

test("a renewal that fails keeps the old certificate and says connect certificate not renewed", async (t) => {
  const h = await acmeHost(t, { timing: { retryMs: 200, hourMs: 60_000 } });
  await h.on();
  await until(async () => (await h.view()).state === "on");
  await until(() => h.relay.waiting() === 4);
  let first = h.certificate();
  h.s.connect.dnsOut = true;
  const asked = h.s.connect.challenges.length;
  const due = () => h.ca.setWindow(leaf(first), new Date(Date.now() - 60_000), new Date(Date.now() - 1_000));
  await due();
  await until(async () => {
    // Pebble reuses a valid authorization once in a hundred orders, also at PEBBLE_AUTHZREUSE=0, and then renews without DNS.
    if (h.certificate() !== first && h.s.connect.challenges.length === asked) {
      first = h.certificate();
      await due();
    }
    return (await h.view()).reason?.code === "connect certificate not renewed";
  });
  const view = await h.view();
  assert.equal(view.state, "on");
  assert.equal(h.certificate(), first);
  assert.equal(view.certificateEnds, new Date(new X509Certificate(first).validTo).toISOString());
  assert.match(h.log(), /The Connect certificate was not renewed \(connect certificate not renewed\): the account service did not set the challenge \(account service error\)\. The door keeps the one it has/);
  assert.equal(h.relay.waiting(), 4);

  h.s.connect.dnsOut = false;
  await until(() => h.certificate() !== first);
  await until(async () => (await h.view()).reason === null);
});

test("at most three tries an hour: then an hour's wait", async (t) => {
  const HOUR = 2_500;
  const h = await acmeHost(t, { dns: false, timing: { retryMs: 100, hourMs: HOUR } });
  await h.on();
  const sets = () => h.s.seen.filter((s) => s.method === "PUT" && s.path.endsWith("/challenge")).map((s) => s.at);
  await until(() => sets().length === 3);
  await sleep(HOUR / 2);
  assert.equal(sets().length, 3);
  const view = await h.view();
  assert.equal(view.state, "setting up");
  assert.deepEqual(view.reason, { code: "account service error", status: 503 });
  assert.match(h.log(), /Connect has no certificate yet, so it stays at setting up: the account service did not set the challenge \(account service error\); it is tried again in/);
  await until(() => sets().length === 4);
  const [, , third, fourth] = sets();
  assert.ok(fourth! - third! >= HOUR - 100, `${fourth! - third!}`);
  h.s.connect.dns = h.ca.dns;
  await until(async () => (await h.view()).state === "on");
});

test("Connect off: the name freed, its certificate revoked with the ACME account key, the files gone", async (t) => {
  const h = await acmeHost(t);
  await h.on();
  await until(async () => (await h.view()).state === "on");
  const cert = h.certificate();
  const off = await h.signed(h.phone, "POST", "/supervisor/connect/off", {});
  assert.equal(off.status, 200, off.text);
  assert.equal(off.json.state, "off");
  assert.equal(await h.ca.status(cert), "Revoked");
  for (const file of [h.paths.connect, h.paths.connectKey, h.paths.connectCertificate, h.paths.connectCertificateKey]) assert.ok(!existsSync(file), file);
  assert.match(h.log(), /The Connect certificate for [a-z0-9]{12} was revoked\./);
});
