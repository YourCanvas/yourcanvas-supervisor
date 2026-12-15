import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { runInMachine } from "../machine.ts";
import {
  engineClient, freePort, giveKeyList, galleryLogins, machineOptions, hostWebmail, profileExits, signInThroughView, start, testDir,
  testGallery, untilOffered,
} from "./support.ts";

const RUNNING_MARK_MS = 15_000;

test("a person signs in through the view from the Mac; after a stop and a start of the machine the session is still there", async (t) => {
  const dir = testDir(t);
  const webmail = await hostWebmail(dir);
  t.after(() => webmail.close());
  const options = machineOptions(dir, await freePort(), webmail, await galleryLogins(t, dir, await testGallery(t, dir)));
  const { EngineClient, createKey } = await engineClient();

  let machine = await start(t, options);
  const client = new EngineClient(machine.url, createKey());
  await giveKeyList(machine.url, client.key);
  await untilOffered(client);
  const [anna] = webmail.users;
  await client.json("POST", "/packages", { source: "webmail" });
  const signedIn = await signInThroughView(client, machine.url, anna!);
  assert.equal(signedIn.state, "signed in", JSON.stringify(signedIn));
  const account = { id: signedIn.account! };
  const first = await client.json("POST", "/tryouts", { account: account.id, operation: "inbox.list", input: {} });
  assert.equal(first.result.outcome, "verified", JSON.stringify(first.result));
  // As a browser open for a while: Chromium marks its profile as running in a write it batches (about ten seconds).
  await sleep(RUNNING_MARK_MS);

  const stopping = Date.now();
  assert.deepEqual(await machine.stop(), { code: 0, signal: null });
  const stopMs = Date.now() - stopping;
  assert.ok(stopMs < 70_000, `stopped in ${stopMs} ms`);
  const log = readFileSync(path.join(options.dir, "console.log"), "utf8");
  assert.match(log, /engine machine: stopped/);
  assert.deepEqual(await profileExits(options, path.join(dir, "exits-read")), ["Normal"], "the read's browser closed as a person would");

  machine = await start(t, options);
  assert.equal((await client.call("GET", "/accounts")).status, 503, "no key list yet after the start");
  await giveKeyList(machine.url, client.key);
  const again = await client.json("POST", "/tryouts", { account: account.id, operation: "inbox.list", input: {} });
  assert.equal(again.result.outcome, "verified", `still signed in after the restart: ${JSON.stringify(again.result)}`);
  assert.equal((again.result.output.items as unknown[]).length, 3, "anna's inbox");
  t.diagnostic(`graceful stop with one browser open: ${stopMs} ms`);
  assert.equal((await client.json("POST", `/accounts/${account.id}/sign-in`)).state, "open");
  await sleep(RUNNING_MARK_MS);
  assert.deepEqual(await machine.stop(), { code: 0, signal: null });
  assert.deepEqual(await profileExits(options, path.join(dir, "exits-sign-in")), ["Normal"], "the sign-in's browser closed as a person would");
});

const BEFORE = process.env.YCE_MACHINE_BEFORE;

test("a data disk of release 0.0.13, whose root disk held the engine, starts under the engine's code from the runtime with its store and session as they were", { skip: !BEFORE && "YCE_MACHINE_BEFORE names no root disk of release 0.0.13" }, async (t) => {
  const dir = testDir(t);
  const webmail = await hostWebmail(dir);
  t.after(() => webmail.close());
  const options = machineOptions(dir, await freePort(), webmail, await galleryLogins(t, dir, await testGallery(t, dir)));
  const { EngineClient, createKey } = await engineClient();

  let machine = await start(t, { ...options, root: path.join(BEFORE!, "engine-root.img") });
  const client = new EngineClient(machine.url, createKey());
  await giveKeyList(machine.url, client.key);
  await untilOffered(client);
  await client.json("POST", "/packages", { source: "webmail" });
  const signedIn = await signInThroughView(client, machine.url, webmail.users[0]!);
  assert.equal(signedIn.state, "signed in", JSON.stringify(signedIn));
  assert.equal((await client.json("POST", "/tryouts", { account: signedIn.account, operation: "inbox.list", input: {} })).result.outcome, "verified");
  await sleep(RUNNING_MARK_MS);
  assert.deepEqual(await machine.stop(), { code: 0, signal: null });
  const before = readFileSync(path.join(options.dir, "console.log"), "utf8").length;

  machine = await start(t, options);
  const log = readFileSync(path.join(options.dir, "console.log"), "utf8").slice(before);
  assert.doesNotMatch(log, /could not mount|could not repair/);
  await giveKeyList(machine.url, client.key);
  assert.deepEqual((await client.json("GET", "/accounts")).map((a: { id: string }) => a.id), [signedIn.account], "the store opened with its account");
  const again = await client.json("POST", "/tryouts", { account: signedIn.account, operation: "inbox.list", input: {} });
  assert.equal(again.result.outcome, "verified", `still signed in under the new layout: ${JSON.stringify(again.result)}`);
  assert.equal((again.result.output.items as unknown[]).length, 3, "anna's inbox");
  assert.deepEqual(await machine.stop(), { code: 0, signal: null });
});

test("a hard stop in the middle of a read leaves a data disk the next start checks, mounts and opens", async (t) => {
  const dir = testDir(t);
  const webmail = await hostWebmail(dir);
  t.after(() => webmail.close());
  const options = machineOptions(dir, await freePort(), webmail, await galleryLogins(t, dir, await testGallery(t, dir)));
  const { EngineClient, createKey } = await engineClient();
  let machine = await start(t, options);
  const client = new EngineClient(machine.url, createKey());
  await giveKeyList(machine.url, client.key);
  await untilOffered(client);
  const [anna] = webmail.users;
  await client.json("POST", "/packages", { source: "webmail" });
  const signedIn = await signInThroughView(client, machine.url, anna!);
  assert.equal(signedIn.state, "signed in", JSON.stringify(signedIn));
  const account = { id: signedIn.account! };
  void client.call("POST", "/tryouts", { account: account.id, operation: "inbox.list", input: {} }).catch(() => {});
  await new Promise((r) => setTimeout(r, 400));
  assert.equal((await machine.kill()).signal, "SIGKILL");

  machine = await start(t, options);
  await giveKeyList(machine.url, client.key);
  const log = readFileSync(path.join(options.dir, "console.log"), "utf8");
  assert.doesNotMatch(log, /could not repair|could not mount the data disk/);
  const accounts = await client.json("GET", "/accounts");
  assert.deepEqual(accounts.map((a: { id: string }) => a.id), [account.id], "the store opened with its account");
  const tried = await client.json("POST", "/tryouts", { account: account.id, operation: "inbox.list", input: {} });
  t.diagnostic(`after the hard stop the read was ${tried.result.outcome}; the check said: ${/the data disk's check[^\n]*/.exec(log)?.[0] ?? "clean"}`);
  await machine.stop();
});

test("the guest's clock comes back to the host's: libkrun's time sync sets it within its 60 seconds", {
  skip: process.platform !== "darwin" && "libkrun sends the guest the host's clock on a Mac only",
}, async (t) => {
  const dir = testDir(t);
  // No network card, so the machine is up well within libkrun's first 60 seconds.
  const options = { ...machineOptions(dir, await freePort()), network: false, clockStart: Math.floor(Date.now() / 1000) - 3 * 3600 };
  const { EngineClient, createKey } = await engineClient();
  const machine = await start(t, options);
  const client = new EngineClient(machine.url, createKey());
  await assert.rejects(giveKeyList(machine.url, client.key), /: 401 .*clock differs/, "a signed request is refused");
  const refusedAt = Date.now();
  let taken = false;
  while (!taken && Date.now() - refusedAt < 75_000) {
    await sleep(1000);
    taken = await giveKeyList(machine.url, client.key).then(() => true, (error: Error) => {
      if (!/clock differs/.test(error.message)) throw error;
      return false;
    });
  }
  assert.ok(taken, "the engine takes signed requests again within 75 seconds");
  t.diagnostic(`taken again ${Math.round((Date.now() - refusedAt) / 1000)} s after the refusal`);
  assert.equal((await client.call("GET", "/accounts")).status, 200);
  await machine.stop();
});

test("the guest reaches neither the Mac nor the home network, and the engine's user cannot change that", async (t) => {
  const dir = testDir(t);
  const seen: string[] = [];
  const server = net.createServer((c) => (seen.push(String(c.remoteAddress)), c.end()));
  await new Promise<void>((r) => server.listen(0, "0.0.0.0", () => r()));
  t.after(() => server.close());
  const port = (server.address() as net.AddressInfo).port;
  const mac = Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === "IPv4" && !i.internal).map((i) => i!.address);
  const out = path.join(dir, "out");
  mkdirSync(out);
  writeFileSync(path.join(out, "probe.cjs"), probe([...mac, "192.168.1.1", "172.17.0.1"], port));
  const options = machineOptions(dir, 0);
  const code = await runInMachine({ ...options, out, network: true, command: "node /out/probe.cjs" });
  assert.equal(code, 0, readFileSync(path.join(options.dir, "console.log"), "utf8"));
  const r = JSON.parse(readFileSync(path.join(out, "result.json"), "utf8"));
  assert.equal(r.whoami, "yce");
  for (const address of [r.gateway, ...mac, "192.168.1.1", "172.17.0.1"]) assert.equal(r.reach[address], "EHOSTUNREACH", `${address}: ${r.reach[address]}`);
  assert.deepEqual(seen, [], "no connection reached the Mac");
  assert.equal(r.dns, "answered", "names still resolve through the gateway");
  assert.match(r.nftList, /^refused/);
  assert.match(r.nftFlush, /^refused/);
  assert.equal(r.unshareFlush, "ok", "a user namespace changes only its own, empty network");
  assert.equal(r.gatewayAfter, "EHOSTUNREACH");
  assert.equal(r.ipv6Off, "1");
  assert.match(r.rootWrite, /Read-only file system/);
  assert.match(r.appMount, /^engine \/app virtiofs ro[, ]/, "the engine's code, the runtime's, shared read-only");
  assert.match(r.appWrite, /Read-only file system/, "the guest cannot change the engine's code");
});

function probe(targets: string[], port: number): string {
  return `
const net = require("node:net"), dns = require("node:dns/promises"), { execSync } = require("node:child_process");
const gateway = execSync("ip route show default").toString().split(" ")[2];
const reach1 = (host) => new Promise((done) => {
  const s = net.connect({ host, port: ${port}, timeout: 4000 });
  s.on("connect", () => (s.destroy(), done("connected")));
  s.on("timeout", () => (s.destroy(), done("timeout")));
  s.on("error", (e) => done(e.code));
});
const sh = (c) => { try { execSync(c, { stdio: "pipe" }); return "ok"; } catch (e) { return "refused: " + e.stderr.toString().trim().split("\\n")[0]; } };
(async () => {
  const r = { gateway, whoami: execSync("id -un").toString().trim(), reach: {} };
  for (const h of [gateway, ...${JSON.stringify(targets)}]) r.reach[h] = await reach1(h);
  // A name lookup only (the gateway's DNS); no connection to any site.
  r.dns = await dns.resolve4("debian.org").then(() => "answered", (e) => e.code);
  r.nftList = sh("nft list ruleset");
  r.nftFlush = sh("nft flush ruleset");
  r.unshareFlush = sh("unshare -r -n nft flush ruleset");
  r.gatewayAfter = await reach1(gateway);
  r.ipv6Off = execSync("cat /proc/sys/net/ipv6/conf/all/disable_ipv6").toString().trim();
  r.rootWrite = sh("touch /usr/x");
  r.appMount = execSync("grep ' /app ' /proc/mounts").toString().trim();
  r.appWrite = sh("touch /app/x");
  require("node:fs").writeFileSync("/out/result.json", JSON.stringify(r));
})();`;
}
