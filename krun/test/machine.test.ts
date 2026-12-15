import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { socketFolder } from "@yourcanvas/protocol/socket-folder";
import { DATA_DISK_BYTES, ensureDataDisk, hostLocale, machinePaths, prefixLength, spaced, startMachine, type MachineOptions } from "../machine.ts";
import { freePort } from "./support.ts";

const LAUNCHER = fileURLToPath(new URL("stand-ins/launcher.ts", import.meta.url));
const VMNET = fileURLToPath(new URL("stand-ins/vmnet-helper.ts", import.meta.url));
const PASST = fileURLToPath(new URL("stand-ins/passt.ts", import.meta.url));

function dir(t: TestContext): string {
  const d = mkdtempSync(path.join(os.tmpdir(), "ycm-"));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

async function options(t: TestContext, more: Partial<MachineOptions> = {}): Promise<MachineOptions> {
  const d = dir(t);
  const root = path.join(d, "root.img");
  writeFileSync(root, "");
  const engine = path.join(d, "engine");
  mkdirSync(path.join(engine, "src"), { recursive: true });
  writeFileSync(path.join(engine, "src", "main.ts"), "");
  return {
    launcher: LAUNCHER, root, engine, data: path.join(d, "data.img"), dir: path.join(d, "run"), port: await freePort(),
    networkHelper: { kind: "vmnet-helper", path: VMNET }, ...more,
  };
}

// A host's firewall may drop a connection to a closed port instead of refusing it, and Linux then tries for two minutes.
const reaches = (host: string, port: number) => new Promise<boolean>((done) => {
  const s = net.connect({ host, port, timeout: 1000 });
  s.on("connect", () => (s.destroy(), done(true)));
  s.on("timeout", () => (s.destroy(), done(false)));
  s.on("error", () => done(false));
});

test("the engine's port is on the Mac's loopback only, and the start waits until the engine's health answers", async (t) => {
  const o = await options(t, { allowHosts: ["localhost:7443", "[::1]:7443"], hostKey: "-host-key-public-half-in-base64url-43-chars" });
  o.logins = path.join(o.dir, "..", "logins.sock");
  const started = Date.now();
  const machine = await startMachine(o);
  t.after(() => machine.kill());
  assert.equal(machine.url, `http://127.0.0.1:${o.port}`);
  const env = await (await fetch(`${machine.url}/env`)).json();
  assert.equal(env.YCE_MODE, "serve");
  assert.equal(env.YCE_PORT, String(o.port), "the same port number inside the guest");
  assert.equal(env.YCE_CATALOGUE, undefined, "the engine ships no catalogue folder to name");
  assert.equal(env.YCE_ALLOW_HOSTS, "localhost:7443 [::1]:7443");
  assert.equal(env.YCE_HOST_KEY, "-host-key-public-half-in-base64url-43-chars", "the guest's init makes it --host-key=");
  assert.equal(env.YCE_NET_GW, "192.168.64.1");
  assert.equal(env.YCE_NET_PREFIX, "24");
  const lan = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === "IPv4" && !i.internal)?.address;
  if (lan) assert.equal(await reaches(lan, o.port), false, "not on the Mac's other addresses");
  const args: string[] = JSON.parse(readFileSync(`${machinePaths(o.dir).consolePipe}.args`, "utf8"));
  assert.ok(args.includes("--watch-stdin"), "the VM stops when its owner goes");
  assert.equal(args[args.indexOf("--engine") + 1], o.engine, "the engine's code, which the launcher shares read-only");
  for (const no of ["--import", "--out"]) assert.ok(!args.includes(no), `a serving machine has no ${no}`);
  const toHost = args.flatMap((a, i) => (a === "--host-service" ? [args[i + 1]] : []));
  assert.deepEqual(toHost, [`5002:${o.logins}`], "its one way to the host: the saved logins, at vsock 5002");
  assert.ok(Date.now() - started < 10_000);
});

test("a new profile's language and time zone reach the guest as LANG and TZ: the given ones, else the host's at this start", async (t) => {
  const given = await startMachine(await options(t, { language: "nl-NL", timeZone: "Europe/Amsterdam" }));
  t.after(() => given.kill());
  const env = await (await fetch(`${given.url}/env`)).json();
  assert.equal(env.LANG, "nl_NL.UTF-8");
  assert.equal(env.TZ, "Europe/Amsterdam");
  await given.stop();

  const host = await startMachine(await options(t));
  t.after(() => host.kill());
  const hostEnv = await (await fetch(`${host.url}/env`)).json();
  assert.equal(hostEnv.LANG, `${hostLocale().language.replace("-", "_")}.UTF-8`);
  assert.equal(hostEnv.TZ, hostLocale().timeZone);
});

test("a test's own gallery keys reach the guest as YCE_TEST_GALLERY_KEYS, and without them nothing does", async (t) => {
  const keys = ["Ys3bMG1oZlN6hb2AgXP5YzUMEbM8DGM0eMjq6t34z7k", "uK8hbNy6s0UxQ0zl9m8hNbKj2QqRdmKfqYV-0x_aHTk"];
  const given = await startMachine(await options(t, { testGalleryKeys: keys }));
  t.after(() => given.kill());
  assert.equal((await (await fetch(`${given.url}/env`)).json()).YCE_TEST_GALLERY_KEYS, keys.join(" "));
  await given.stop();
  const plain = await startMachine(await options(t));
  t.after(() => plain.kill());
  assert.equal((await (await fetch(`${plain.url}/env`)).json()).YCE_TEST_GALLERY_KEYS, undefined);
});

test("a start waits for an engine that answers late, and an abort gives it up with the machine ended", async (t) => {
  process.env.YCM_STAND_IN_LATE_MS = "800";
  t.after(() => delete process.env.YCM_STAND_IN_LATE_MS);
  const late = await options(t);
  const started = Date.now();
  const machine = await startMachine(late);
  assert.ok(Date.now() - started >= 800, "it waited for the engine");
  await machine.stop();

  process.env.YCM_STAND_IN_LATE_MS = "60000";
  const o = await options(t);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 300);
  const giving = Date.now();
  await assert.rejects(startMachine({ ...o, signal: controller.signal }), /start was given up/);
  assert.ok(Date.now() - giving < 5000, "given up within a few seconds");
  assert.equal(await reaches("127.0.0.1", o.port), false, "nothing is left listening");
});

test("a start is timed by a clock that never steps: the wall clock jumping an hour ahead ends no healthy start", async (t) => {
  process.env.YCM_STAND_IN_LATE_MS = "800";
  t.after(() => delete process.env.YCM_STAND_IN_LATE_MS);
  const o = await options(t);
  const wall = Date.now;
  let read = 0;
  t.mock.method(Date, "now", () => wall() + (read++ > 0 ? 3_600_000 : 0));
  const machine = await startMachine(o);
  t.mock.restoreAll();
  await machine.stop();
});

test("on Linux the network card is passt's: nothing of the host comes in, the gateway is not the host, only its DNS is passed on", async (t) => {
  const o = await options(t, { networkHelper: { kind: "passt", path: PASST } });
  const machine = await startMachine(o);
  t.after(() => machine.kill());
  const env = await (await fetch(`${machine.url}/env`)).json();
  assert.equal(env.YCE_NET_GW, "10.0.2.2");
  assert.equal(env.YCE_NET_PREFIX, "24");
  const net = machinePaths(o.dir).net;
  const launcher: string[] = JSON.parse(readFileSync(`${machinePaths(o.dir).consolePipe}.args`, "utf8"));
  assert.equal(launcher[launcher.indexOf("--net") + 1], net);
  const passt: string[] = JSON.parse(readFileSync(`${net}.args`, "utf8"));
  const value = (option: string) => passt[passt.indexOf(option) + 1];
  assert.equal(value("--socket"), net);
  assert.equal(value("--tcp-ports"), "none");
  assert.equal(value("--udp-ports"), "none");
  assert.equal(value("--map-host-loopback"), "none");
  assert.equal(value("--dns-forward"), "10.0.2.2");
  assert.equal(value("--gateway"), "10.0.2.2");
  for (const flag of ["--foreground", "--one-off", "--ipv4-only"]) assert.ok(passt.includes(flag), flag);
  await machine.stop();
});

test("an abort while vmnet-helper has not answered gives the start up at once", async (t) => {
  const o = await options(t);
  const silent = path.join(path.dirname(o.root), "silent-vmnet.ts");
  writeFileSync(silent, "#!/usr/bin/env node\nsetInterval(() => {}, 1 << 30);\n", { mode: 0o755 });
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 300);
  const giving = Date.now();
  await assert.rejects(startMachine({ ...o, networkHelper: { kind: "vmnet-helper", path: silent }, signal: controller.signal }), /start was given up/);
  assert.ok(Date.now() - giving < 2000, "not after vmnet-helper's 10 seconds");
  assert.equal(await reaches("127.0.0.1", o.port), false, "nothing is left listening");
});

test("a stop is the launcher's TERM, and the machine is down when it resolves", async (t) => {
  const o = await options(t);
  const machine = await startMachine(o);
  assert.deepEqual(await machine.stop(), { code: 0, signal: null });
  assert.match(readFileSync(path.join(o.dir, "console.log"), "utf8"), /stopped \(TERM\)/);
  assert.equal(await reaches("127.0.0.1", o.port), false, "the forwarder is gone with the machine");
  assert.deepEqual(await machine.stop(), { code: 0, signal: null }, "a second stop is harmless");
});

test("a start that fails says so in one short line: the launcher's last sentence of this start, not the logs' earlier lines", async (t) => {
  process.env.YCM_STAND_IN_BUSY = "1";
  t.after(() => delete process.env.YCM_STAND_IN_BUSY);
  const o = await options(t);
  mkdirSync(o.dir, { recursive: true });
  writeFileSync(path.join(o.dir, "launcher.log"), "yce-machine-launch: an earlier start's own words\n".repeat(20));
  writeFileSync(path.join(o.dir, "console.log"), "the guest's own words\n".repeat(20));
  const line = `The engine machine did not start: the data disk ${o.data} is in use by another engine machine.`;
  for (let i = 0; i < 2; i++) {
    await assert.rejects(startMachine(o), (error: Error) => (assert.equal(error.message, line), true));
  }
  process.env.YCM_STAND_IN_BUSY = "silent";
  await assert.rejects(startMachine(o), (error: Error) => (assert.equal(error.message, "The engine machine did not start."), true));
});

test("a port that is taken is refused in a sentence before anything starts", async (t) => {
  const o = await options(t);
  const taken = net.createServer();
  await new Promise<void>((r) => taken.listen(o.port, "127.0.0.1", () => r()));
  t.after(() => taken.close());
  await assert.rejects(startMachine(o), /port 127\.0\.0\.1:\d+ is taken/);
});

test("a missing launcher, root disk or engine's code is named, with where to build it", async (t) => {
  const o = await options(t);
  await assert.rejects(startMachine({ ...o, root: path.join(o.dir, "nothing.img") }), /root disk is missing: .*krun\/README\.md/);
  await assert.rejects(startMachine({ ...o, engine: path.join(o.dir, "nothing") }), /connection engine's code is missing: .*nothing\/src\/main\.ts/);
});

test("a start whose data disk cannot be made leaves no socket folder behind", async (t) => {
  const o = await options(t);
  const file = path.join(path.dirname(o.data), "a file");
  writeFileSync(file, "");
  await assert.rejects(startMachine({ ...o, data: path.join(file, "data.img") }), /EEXIST/);
  assert.equal(existsSync(socketFolder("supervisor", o.dir)), false);
});

test("a socket folder the start refuses is left as it is", async (t) => {
  const o = await options(t);
  const sockets = socketFolder("supervisor", o.dir);
  mkdirSync(sockets, { recursive: true });
  chmodSync(sockets, 0o755);
  t.after(() => rmSync(sockets, { recursive: true, force: true }));
  writeFileSync(path.join(sockets, "someone's"), "");
  await assert.rejects(startMachine(o), /is not this user's own/);
  assert.ok(existsSync(path.join(sockets, "someone's")));
});

test("a fresh data disk is a sparse file the guest formats; an existing one is never touched", (t) => {
  const file = path.join(dir(t), "disks", "data.img");
  ensureDataDisk(file);
  const s = statSync(file);
  assert.equal(s.size, DATA_DISK_BYTES);
  assert.ok(s.blocks * 512 < 1024 * 1024, "it takes no room until written");
  assert.equal(s.mode & 0o777, 0o600);
  writeFileSync(file, "a home");
  ensureDataDisk(file);
  assert.equal(readFileSync(file, "utf8"), "a home");
});

test("lists the guest splits on spaces refuse an item with a space; masks become prefix lengths", () => {
  assert.equal(spaced("A package folder", ["a", "b"]), "a b");
  assert.throws(() => spaced("A package folder", ["my packages/x"]), /A package folder: "my packages\/x" may not be empty or hold a space/);
  assert.equal(prefixLength("255.255.255.0"), 24);
  assert.equal(prefixLength("255.255.252.0"), 22);
});

test("a stop ends once the network helper has ended too, not only the launcher", async (t) => {
  const o = await options(t);
  const slow = path.join(path.dirname(o.root), "slow-vmnet.ts");
  const pid = path.join(path.dirname(o.root), "slow-vmnet.pid");
  writeFileSync(slow, `#!/usr/bin/env node
require("node:fs").writeFileSync(${JSON.stringify(pid)}, String(process.pid));
process.stdout.write(JSON.stringify({ vmnet_start_address: "192.168.64.1", vmnet_subnet_mask: "255.255.255.0" }) + "\\n");
process.on("SIGTERM", () => setTimeout(() => process.exit(0), 500));
setInterval(() => {}, 1 << 30);
`, { mode: 0o755 });
  const machine = await startMachine({ ...o, networkHelper: { kind: "vmnet-helper", path: slow } });
  await machine.stop();
  assert.throws(() => process.kill(Number(readFileSync(pid, "utf8")), 0), { code: "ESRCH" }, "vmnet-helper still runs");
});

test("launcher.log and console.log stay within their caps at start and while the machine runs, including with a persistent non-append console writer", async (t) => {
  const o = await options(t, { launcherMaxBytes: 200, consoleMaxBytes: 200 });
  const noisy = path.join(path.dirname(o.root), "noisy-launcher.ts");
  const trigger = path.join(o.dir, "write-more");
  writeFileSync(noisy, `#!/usr/bin/env node
import { constants, existsSync, openSync, writeSync } from "node:fs";
await import(${JSON.stringify(LAUNCHER)});
for (let i = 0; i < 8; i++) process.stderr.write("libkrun: noise-" + i + "-" + "a".repeat(40) + "\\n");
const consolePath = process.argv[process.argv.indexOf("--console") + 1];
const fd = openSync(consolePath, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC, 0o600);
for (let i = 0; i < 6; i++) writeSync(fd, "boot-" + i + "-" + "c".repeat(40) + "\\n");
const timer = setInterval(() => {
  if (!existsSync(${JSON.stringify(trigger)})) return;
  clearInterval(timer);
  writeSync(fd, "after-rotate\\n");
}, 20);
timer.unref();
`, { mode: 0o755 });
  mkdirSync(o.dir, { recursive: true });
  writeFileSync(path.join(o.dir, "launcher.log"), "old-launcher\n".repeat(40));
  const machine = await startMachine({ ...o, launcher: noisy });
  t.after(() => machine.kill());
  const launcherLog = path.join(o.dir, "launcher.log");
  const consoleLog = path.join(o.dir, "console.log");
  assert.ok(existsSync(`${launcherLog}.1`), "launcher.log rotated");
  assert.ok(statSync(launcherLog).size <= 200, `launcher.log size ${statSync(launcherLog).size}`);
  assert.ok(statSync(`${launcherLog}.1`).size <= 200, `launcher.log.1 size ${statSync(`${launcherLog}.1`).size}`);

  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline && !existsSync(consoleLog)) await new Promise((r) => setTimeout(r, 25));
  assert.ok(existsSync(consoleLog), "console.log received initial boot lines");
  assert.ok(statSync(consoleLog).size <= 200, `console.log capped on initial burst (${statSync(consoleLog).size})`);
  writeFileSync(trigger, "");
  while (Date.now() < deadline && (!existsSync(`${consoleLog}.1`) || !readFileSync(consoleLog).includes(Buffer.from("after-rotate\n")))) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(existsSync(`${consoleLog}.1`), "console.log rotated live");
  const active = readFileSync(consoleLog);
  assert.equal(active.includes(0), false, "no NUL sparse hole from a non-append writer");
  assert.ok(active.length <= 200, `console.log size ${active.length}`);
  assert.ok(statSync(`${consoleLog}.1`).size <= 200, `console.log.1 size ${statSync(`${consoleLog}.1`).size}`);
  assert.match(active.toString("utf8"), /after-rotate\n/);
  await machine.stop();
  assert.match(readFileSync(consoleLog, "utf8"), /stopped \(TERM\)/);
});
