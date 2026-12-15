import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { userInfo } from "node:os";
import { test, type TestContext } from "node:test";
import { ask } from "../src/control.ts";
import { homePaths } from "../src/home.ts";
import { CannotStart } from "../src/kept.ts";
import { bootId, makeCopy, readCopy, restoredFrom } from "../src/update-copy.ts";
import { currentRelease, pointCurrent, waitUntilServes } from "../src/update.ts";
import { readRun, setRun } from "../src/update-run.ts";
import { VERSION } from "../src/version.ts";
import { host } from "./support/host.ts";
import { testDir, until } from "./support/home.ts";
import { KEYS, writeSignedList } from "./support/release.ts";

const PASSWORD = "correct horse battery staple";

async function updatedHost(t: TestContext, updates: Record<string, unknown> = {}, more: Record<string, unknown> = {}) {
  const place = path.join(testDir(t), "runtime");
  for (const v of ["1.2.3", VERSION]) mkdirSync(path.join(place, v), { recursive: true });
  pointCurrent(place, VERSION);
  let again = 0;
  const h = await host(t, { options: { place, updates: { steadyMs: 60_000, everyMs: 20, outside: null, again: () => void again++, ...updates }, ...more } });
  writeFileSync(path.join(h.ae, "engine.db"), "store at step 21");
  await makeCopy({ home: h.home, assistantEngineHome: h.ae }, "1.2.3", VERSION);
  writeFileSync(path.join(h.ae, "engine.db"), "store at step 22");
  return { ...h, place, again: () => again };
}

test("a new release whose engines do not run steadily in time goes back by itself: the data of before, the release before, then the job starts it", async (t) => {
  const h = await updatedHost(t, { waitMs: 400 });
  await h.restart();
  await until(() => h.again() === 1);
  assert.equal(currentRelease(h.place), "1.2.3");
  assert.equal(readFileSync(path.join(h.ae, "engine.db"), "utf8"), "store at step 21");
  assert.equal(restoredFrom(h.home)?.from, VERSION);
  assert.match(h.log(), new RegExp(`Your home goes back to release 1\\.2\\.3 by itself: both engines did not run steadily within 0 minutes\\.`));
  assert.match(h.log(), /Your home went back to release 1\.2\.3\. It starts again as that release\./);
});

test("a new release whose engines run but are not healthy is not taken as running: it goes back by itself once its time is up", async (t) => {
  const h = await updatedHost(t, { steadyMs: 50, waitMs: 1_500 });
  writeFileSync(path.join(h.dir, "engine-clock-ms"), String(-300_000));
  await h.restart();
  await until(() => h.again() === 1);
  assert.doesNotMatch(h.log(), /both engines ran steadily after the update/);
  assert.match(h.log(), /Your home goes back to release 1\.2\.3 by itself: both engines did not run steadily within/);
});

const switchSees = (h: { home: string }) => waitUntilServes(homePaths(h.home).socket, { version: VERSION, back: "1.2.3", waitMs: 30_000, pollMs: 20 });

test("the switch returns once the new release serves (both engines run, the key list has the assistant engine), while the release still checks itself; the update's run ends then", async (t) => {
  const h = await updatedHost(t);
  setRun(h.home, { version: VERSION, stage: "switch" });
  await h.restart();
  assert.equal(await switchSees(h), "running");
  const s = (await h.state()).supervisor;
  assert.deepEqual([s.ready, s.checking, readCopy(h.home)?.runs], [true, true, false], "the check goes on inside the new supervisor");
  assert.equal(readRun(h.home), undefined);
  assert.match(h.log(), new RegExp(`The update to release ${VERSION.replace(/\./g, "\\.")} arrived\\.`));
});

test("a new release that fails after its switch returned still goes back by itself, and its run tells the app so", async (t) => {
  const h = await updatedHost(t, {}, { restartWait: async () => {} });
  setRun(h.home, { version: VERSION, stage: "switch" });
  await h.restart();
  assert.equal(await switchSees(h), "running");
  for (let n = 1; n <= 3; n++) {
    h.crashEngine();
    await until(async () => (await h.state()).connectionEngine.restarts >= n);
  }
  await until(() => h.again() === 1);
  assert.equal(currentRelease(h.place), "1.2.3");
  assert.equal(readFileSync(path.join(h.ae, "engine.db"), "utf8"), "store at step 21");
  const run = readRun(h.home);
  assert.deepEqual(run && { ...run, failed: run.failed !== undefined }, { version: VERSION, stage: "switch", failed: true, wentBack: true });
  assert.match(run!.failed!, /^Your home went back to release 1\.2\.3 by itself: an engine does not start/);
});

test("a new release whose engine machine cannot start goes back by itself at once, without restarts to count", async (t) => {
  const h = await updatedHost(t, {}, { restartWait: async () => {} });
  setRun(h.home, { version: VERSION, stage: "switch" });
  await h.restart();
  assert.equal(await switchSees(h), "running");
  h.machine().start = () => Promise.reject(new CannotStart("The computer lost it."));
  h.crashEngine();
  await until(() => h.again() === 1);
  assert.equal(currentRelease(h.place), "1.2.3");
  assert.match(readRun(h.home)!.failed!, /^Your home went back to release 1\.2\.3 by itself: an engine does not start \(The computer lost it\.\)/);
});

test("a new release that goes back while its switch still waits leaves the run to the switch, which says it did not start", async (t) => {
  const h = await updatedHost(t, {}, { restartWait: async () => {} });
  setRun(h.home, { version: VERSION, stage: "switch" });
  for (let n = 1; n <= 3; n++) {
    h.crashEngine();
    await until(async () => (await h.state()).connectionEngine.restarts >= n);
  }
  await until(() => h.again() === 1);
  assert.equal(currentRelease(h.place), "1.2.3");
  assert.deepEqual(readRun(h.home), { version: VERSION, stage: "switch" }, "untouched: the switch's own");
});

test("a new release that runs steadily keeps the copy as the way back, and says so in its state", async (t) => {
  const h = await updatedHost(t, { steadyMs: 100 });
  await h.restart();
  await until(() => readCopy(h.home)?.runs === true);
  const s = (await h.state()).supervisor;
  assert.equal(s.checking, false);
  assert.deepEqual(s.previous && { version: s.previous.version, until: Date.parse(s.previous.until) - Date.parse(s.previous.madeAt) }, { version: "1.2.3", until: 7 * 24 * 60 * 60 * 1000 });
  assert.equal(h.again(), 0);
});

test("a paired device asks the home to go back: answered at once, then the home stops, puts the copy back and starts as that release", async (t) => {
  const h = await updatedHost(t);
  const phone = await h.device("phone");
  const other = await h.signed(phone, "POST", "/supervisor/restore", { version: "1.2.2" });
  assert.deepEqual([other.status, other.json.code], [409, "nothing to go back to"]);
  const asked = await h.signed(phone, "POST", "/supervisor/restore", { version: "1.2.3" });
  assert.deepEqual([asked.status, asked.json], [202, { version: "1.2.3" }]);
  await until(() => h.again() === 1);
  assert.equal(currentRelease(h.place), "1.2.3");
  assert.equal(readFileSync(path.join(h.ae, "engine.db"), "utf8"), "store at step 21");
  assert.match(h.log(), new RegExp(`Your home goes back to release 1\\.2\\.3 from the device ${phone.device}: asked\\.`));
});

test("nothing to go back to without a pair; a locked home goes back only once unlocked", async (t) => {
  const h = await updatedHost(t);
  const phone = await h.device("phone");
  await h.encryptOn(PASSWORD);
  await h.restart();
  assert.equal((await h.signed(phone, "POST", "/supervisor/restore", { version: "1.2.3" })).status, 423);
  assert.equal((await ask(homePaths(h.home).socket, "restore"))?.ok, false);
  rmCopy(h.home);
  assert.equal((await h.signed(phone, "POST", "/supervisor/unlock", { password: PASSWORD })).status, 200);
  const none = await h.signed(phone, "POST", "/supervisor/restore", {});
  assert.deepEqual([none.status, none.json.code], [409, "nothing to go back to"]);
});

const rmCopy = (home: string) => writeFileSync(path.join(home, "before-update", "copy.json"), "not a copy");

function newest(t: TestContext, version: string, urgent = false): string {
  const out = path.join(testDir(t), "newest");
  mkdirSync(out, { recursive: true });
  writeSignedList(out, { version, releases: `https://x/releases/download/v${version}`, files: [], ...(urgent ? { urgent: true } : {}) }, "yourcanvas-manifest.json");
  return out;
}

test("a home updates from any paired device, on a Mac as on Linux: its update starts outside the job; none newer, or locked, is refused", async (t) => {
  let started = 0;
  const outside = async () => void started++;
  const none = await host(t, { options: { releases: null, updates: { outside } } });
  const phone = await none.device("phone");
  const refused = await none.signed(phone, "POST", "/supervisor/update", {});
  assert.deepEqual([refused.status, refused.json.code], [409, "no newer release"]);
  const h = await host(t, { options: { releases: { version: "1.2.3", from: [newest(t, "1.2.4")], keys: KEYS }, updates: { outside } } });
  await until(async () => (await h.state()).supervisor.newer === "1.2.4");
  const laptop = await h.device("laptop");
  const asked = await h.signed(laptop, "POST", "/supervisor/update", {});
  assert.deepEqual([asked.status, asked.json], [202, { version: "1.2.4", how: "home" }]);
  assert.equal(started, 1);
  assert.equal((await h.state()).supervisor.urgent, false);
  assert.match(h.log(), new RegExp(`An update to release 1\\.2\\.4 starts from the device ${laptop.device}\\.`));
  await h.encryptOn(PASSWORD);
  await h.restart();
  assert.equal((await h.signed(laptop, "POST", "/supervisor/update", {})).status, 423);
});

test("any paired device asks the home to look for a newer release now: one look at a time, the hourly one included; it says ok, failed, or unavailable on a home that does not look", async (t) => {
  const out = newest(t, "1.2.3");
  let looks = 0;
  let wait = Promise.resolve();
  const server = http.createServer((req, res) => {
    const name = path.basename(req.url ?? "");
    if (name === "yourcanvas-manifest.json") looks++;
    void wait.then(() => (existsSync(path.join(out, name)) ? res.writeHead(200).end(readFileSync(path.join(out, name))) : res.writeHead(404).end()));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  t.after(() => server.close());
  const from = [`http://127.0.0.1:${(server.address() as AddressInfo).port}/latest`];
  const h = await host(t, { options: { releases: { version: "1.2.3", from, keys: KEYS }, updates: { outside: null } } });
  await until(() => looks === 1);
  const phone = await h.device("phone");
  const check = () => h.signed(phone, "POST", "/supervisor/update/check", {});
  assert.deepEqual([(await check()).json, (await h.state()).supervisor.newer], [{ outcome: "ok" }, undefined]);
  writeSignedList(out, { version: "1.2.4", releases: "https://x/releases/download/v1.2.4", files: [] }, "yourcanvas-manifest.json");
  let open = () => {};
  wait = new Promise((r) => (open = r));
  const before = looks;
  const both = Promise.all([check(), check()]);
  await until(() => looks > before);
  open();
  assert.deepEqual((await both).map((a) => [a.status, a.json]), [[200, { outcome: "ok" }], [200, { outcome: "ok" }]]);
  assert.equal(looks, before + 1, "the second waits on the look that runs");
  assert.equal((await h.state()).supervisor.newer, "1.2.4");
  writeFileSync(path.join(out, "yourcanvas-manifest.json.sig"), "broken\n");
  assert.deepEqual((await check()).json, { outcome: "failed" });
  assert.equal((await h.state()).supervisor.newer, "1.2.4", "a failed look keeps what it knew");
  const none = await host(t, { options: { releases: null, updates: { outside: null } } });
  assert.deepEqual((await none.signed(await none.device("phone"), "POST", "/supervisor/update/check", {})).json, { outcome: "unavailable" });
});

test("any paired device restarts the home and reads its log; a restart waits for an update to end", async (t) => {
  let again = 0;
  const h = await host(t, { options: { releases: null, updates: { outside: null, again: () => void again++ } } });
  const phone = await h.device("phone");
  const log = await h.signed(phone, "GET", "/supervisor/log");
  assert.equal(log.status, 200);
  assert.ok(log.json.lines.length > 0 && log.json.lines.length <= 200);
  assert.match(log.json.lines.at(-1), /The device \[name\] \(\w+\) was paired/, "names are taken out");
  assert.deepEqual([log.json.version, log.json.platform, log.json.arch], [VERSION, process.platform, process.arch]);
  const key = ["-----BEGIN PRIVATE KEY-----", ...Array.from({ length: 250 }, () => "MC4CAQAwBQYDK2VwBCIEIA"), "aBcD12eFgH34", "-----END PRIVATE KEY-----"];
  appendFileSync(homePaths(h.home).log, `${key.join("\n")}\n`);
  const after = (await h.signed(phone, "GET", "/supervisor/log")).json.lines as string[];
  assert.ok(after.at(-1) === "[key]" && !after.some((l) => l.includes("aBcD12") || l.includes("MC4CAQ")), "a key that began before the last 200 lines goes whole");
  const engineLog = path.join(path.dirname(h.home), "ae", "engine.log");
  writeFileSync(`${engineLog}.1`, `${Array.from({ length: 60 }, (_, i) => `2026-12-09T10:00:00.000Z run ${i + 1} took 1200 input and 80 output tokens, Codex with gpt-5.5`).join("\n")}\n`);
  writeFileSync(engineLog, `${Array.from({ length: 60 }, (_, i) => `2026-12-09T10:00:00.000Z run ${i + 61} took 1200 input and 80 output tokens, Codex with gpt-5.5`).join("\n")}\n`);
  appendFileSync(engineLog, `${"2026-12-09T10:00:01.000Z a change to the widget of \"Rent for flat 3\" was refused\n".repeat(4000)}2026-12-09T10:00:02.000Z run 121 took 5 input and 1 output tokens, OpenCode with ${userInfo().username}/model\n`);
  const both = (await h.signed(phone, "GET", "/supervisor/log")).json.lines as string[];
  const at = both.indexOf("The assistant engine's token use");
  assert.ok(at > 0 && both[at - 1] === "[key]", "the engine's token use comes after the home's, under its own line");
  assert.equal(both.length - at - 1, 100, "its last 100 runs");
  assert.equal(both[at + 1], "2026-12-09T10:00:00.000Z run 22 took 1200 input and 80 output tokens, Codex with gpt-5.5", "each AI run's token use, for diagnosis");
  assert.ok(!both.some((l) => l.includes("Rent for flat")), "none of the engine's other lines, which may name a task");
  assert.ok(both.at(-1)!.startsWith("2026-12-09T10:00:02.000Z run 121 took") && !both.at(-1)!.includes(userInfo().username), "names are taken out of it too");
  mkdirSync(path.join(h.home, "updates"), { recursive: true });
  writeFileSync(path.join(h.home, "updates", "update.lock"), `${process.pid} ${bootId()}`);
  const busy = await h.signed(phone, "POST", "/supervisor/restart", {});
  assert.deepEqual([busy.status, busy.json.code], [409, "update busy"]);
  rmSync(path.join(h.home, "updates", "update.lock"));
  const asked = await h.signed(phone, "POST", "/supervisor/restart", {});
  assert.deepEqual([asked.status, asked.json], [202, { restarting: true }]);
  await until(() => again === 1);
  assert.match(h.log(), new RegExp(`Your home restarts, as asked from the device ${phone.device}\\.`));
});

test("an urgent release is taken by itself once unlocked, never the one a going back set aside", async (t) => {
  let started = 0;
  const outside = async () => void started++;
  const releases = { version: "1.2.3", from: [newest(t, "1.2.4", true)], keys: KEYS, everyMs: 50 };
  const h = await host(t, { options: { releases, updates: { outside } } });
  await until(() => started >= 1);
  assert.equal((await h.state()).supervisor.urgent, true);
  assert.match(h.log(), /Release 1\.2\.4 is out, marked urgent; this host runs 1\.2\.3\./);
  assert.match(h.log(), /An update to release 1\.2\.4 starts by itself, as release 1\.2\.4 is urgent\./);
  const phone = await h.device("phone");
  await h.encryptOn(PASSWORD);
  await h.restart();
  const before = started;
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(started, before, "nothing while locked");
  assert.equal((await h.signed(phone, "POST", "/supervisor/unlock", { password: PASSWORD })).status, 200);
  await until(() => started > before);
  mkdirSync(path.join(h.home, "updates"), { recursive: true });
  writeFileSync(path.join(h.home, "updates", "restored.json"), JSON.stringify({ from: "1.2.4", at: new Date().toISOString() }));
  await h.restart();
  const after = started;
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(started, after);
  assert.equal((await h.state()).supervisor.restoredFrom, "1.2.4");
  assert.equal(existsSync(path.join(h.home, "updates", "restored.json")), true);
});

test("two requests to update at once start one update: the first owns it until it says how far it is (review S5)", async (t) => {
  let started = 0;
  const outside = async () => {
    started++;
    await new Promise((r) => setTimeout(r, 100));
  };
  const h = await host(t, { options: { releases: { version: "1.2.3", from: [newest(t, "1.2.4")], keys: KEYS }, updates: { outside } } });
  await until(async () => (await h.state()).supervisor.newer === "1.2.4");
  const phone = await h.device("phone");
  const both = await Promise.all([h.signed(phone, "POST", "/supervisor/update", {}), h.signed(phone, "POST", "/supervisor/update", {})]);
  assert.deepEqual(both.map((r) => r.status).sort(), [202, 409]);
  assert.equal(both.find((r) => r.status === 409)?.json.code, "update busy");
  assert.equal(started, 1);
  mkdirSync(path.join(h.home, "updates"), { recursive: true });
  writeFileSync(path.join(h.home, "updates", "run.json"), JSON.stringify({ version: "1.2.4", stage: "fetch", failed: "No network.", pid: 1 }));
  assert.equal((await h.signed(phone, "POST", "/supervisor/update", {})).status, 202);
  assert.equal(started, 2);
});

test("a copy.json as release 0.0.36 writes it (no madeAt, stores or runs): the state answers, the way back is offered from its file's time, no self-check beside that switch, and going back works (the updater bridge)", async (t) => {
  const h = await updatedHost(t, { waitMs: 300 });
  const file = path.join(h.home, "before-update", "copy.json");
  const { madeAt: _m, stores: _s, runs: _r, ...older } = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, `${JSON.stringify(older, null, 2)}\n`);
  const at = new Date("2026-12-08T10:00:00.000Z");
  utimesSync(file, at, at);
  await h.restart();
  const s = (await h.state()).supervisor;
  assert.deepEqual(s.previous, { version: "1.2.3", madeAt: "2026-12-08T10:00:00.000Z", until: "2026-12-15T10:00:00.000Z" });
  assert.equal(s.checking, false, "the switch that made it checks the release itself");
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(h.again(), 0, "no going back by itself beside it");
  const phone = await h.device("phone");
  assert.equal((await h.signed(phone, "POST", "/supervisor/restore", { version: "1.2.3" })).status, 202);
  await until(() => h.again() === 1);
  assert.equal(readFileSync(path.join(h.ae, "engine.db"), "utf8"), "store at step 21");
  assert.equal(currentRelease(h.place), "1.2.3");
});
