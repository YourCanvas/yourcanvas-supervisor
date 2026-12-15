import assert from "node:assert/strict";
import { chmodSync, closeSync, existsSync, ftruncateSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type { ServerPackage } from "../src/server-package.ts";
import {
  allocated, cloneCopy, clones, COPY_MARGIN, copyCommand, copyFolder, copySize, CutOff, kept, KEEP_MS, makeCopy, markRuns, readCopy, restoredFrom, restoreKept, resumeRestore,
  bootId, removeAside, runs, shortOfRoom, sweepKept, takeRestoreLock, takeUpdateLock, updatesFolder, updateLocked, withRestoreLock,
} from "../src/update-copy.ts";
import { currentRelease, pointCurrent, resumeAtStart, takeOver, type Started } from "../src/update.ts";
import { deviceList } from "../src/devices.ts";
import { readRun, setRun } from "../src/update-run.ts";
import { serveControl } from "../src/control.ts";
import { homePaths, prepareSocketFolder } from "../src/home.ts";
import { Refused } from "../src/signing.ts";
import { testDir } from "./support/home.ts";

function host(t: TestContext) {
  const dir = testDir(t);
  const home = path.join(dir, "home");
  const ae = path.join(home, "assistant-engine");
  const data = path.join(home, "engine-machine", "data.img");
  mkdirSync(path.join(ae, "conversations", "c1"), { recursive: true });
  mkdirSync(path.dirname(data), { recursive: true });
  writeFileSync(path.join(ae, "engine.db"), "store at step 21");
  writeFileSync(path.join(ae, "sign-in-codex.json"), '{"before":true}');
  writeFileSync(path.join(ae, "conversations", "c1", "session"), "before");
  const fd = openSync(data, "w");
  writeSync(fd, "connection engine store at step 10", 0);
  writeSync(fd, "end of the disk", 64 * 1024 * 1024);
  closeSync(fd);
  writeFileSync(path.join(home, "supervisor.json"), '{"configuration":1}');
  writeFileSync(path.join(home, "devices.json"), '{"devices":[]}');
  writeFileSync(path.join(home, "logins.json.sealed"), "sealed logins");
  writeFileSync(path.join(home, "certificate.pem"), "not a JSON file");
  const place = path.join(dir, "runtime");
  for (const v of ["1.2.3", "1.2.4"]) mkdirSync(path.join(place, v), { recursive: true });
  pointCurrent(place, "1.2.3");
  const pkg: ServerPackage = { root: path.join(place, "1.2.4"), list: { version: "1.2.4", releases: "https://x/v1.2.4", addresses: ["https://x/v1.2.4"], files: [], urgent: false }, machine: "", agentVm: "", client: "", place, keys: [] };
  const snapshot = () => Object.fromEntries([
    ...["engine.db", "sign-in-codex.json", "conversations/c1/session"].map((f) => [`ae/${f}`, existsSync(path.join(ae, f)) ? readFileSync(path.join(ae, f), "utf8") : null]),
    ["data", readFileSync(data).toString("base64")],
    ...readdirSync(home).filter((f) => /\.json|\.pem/.test(f)).sort().map((f) => [f, readFileSync(path.join(home, f), "utf8")]),
  ]);
  const migrate = () => {
    writeFileSync(path.join(ae, "engine.db"), "store at step 22");
    writeFileSync(path.join(ae, "sign-in-codex.json"), '{"format":2}');
    rmSync(path.join(ae, "conversations", "c1"), { recursive: true });
    const d = openSync(data, "r+");
    writeSync(d, "connection engine store at step 11", 0);
    closeSync(d);
    writeFileSync(path.join(home, "devices.json"), '{"format":2,"devices":[]}');
    writeFileSync(path.join(home, "account.json"), '{"format":1}');
    rmSync(path.join(home, "logins.json.sealed"));
  };
  return { dir, home, ae, data, place, pkg, snapshot, migrate, copy: { home, assistantEngineHome: ae, data } };
}

test("an update that rolls back gets the stores and the home's JSON files back exactly, with the job stopped, before the old release starts", async (t) => {
  const h = host(t);
  const before = h.snapshot();
  const calls: string[] = [];
  const lines: string[] = [];
  await assert.rejects(takeOver(h.pkg, {
    say: (l) => lines.push(l), copy: h.copy,
    stop: async () => void calls.push("stop"),
    restart: async () => {
      calls.push(`start ${currentRelease(h.place)}`);
      if (currentRelease(h.place) === "1.2.4") {
        assert.ok(existsSync(path.join(copyFolder(h.home), "copy.json")), "the copy is made before the new release starts");
        h.migrate();
      }
    },
    wait: async () => { throw new Error("The assistant engine does not start: store step 22 failed."); },
  }), /The update to release 1\.2\.4 did not start, so release 1\.2\.3 runs as before, with your data as it was\./);
  assert.deepEqual(calls, ["stop", "start 1.2.4", "stop", "start 1.2.3"]);
  assert.deepEqual(h.snapshot(), before, "byte for byte, and account.json, which the new release made, is gone");
  assert.equal(existsSync(path.join(h.home, "account.json")), false);
  assert.equal(currentRelease(h.place), "1.2.3");
  assert.deepEqual(readdirSync(h.home).filter((f) => /before-update|after-update/.test(f)), [], "nothing left of the copy or the new release's data");
  assert.ok(statSync(h.data).blocks * 512 < 1024 * 1024, "the data disk is still sparse");
  assert.equal(restoredFrom(h.home)?.from, "1.2.4", "never taken again by itself");
  assert.ok(existsSync(path.join(h.place, "1.2.3")) && existsSync(path.join(h.place, "1.2.4")), "the new release's folder stays for a look");
});

test("a copy that fails stops the update in a plain line: nothing moves, and the old release starts again", async (t) => {
  const h = host(t);
  const before = h.snapshot();
  const locked = path.join(h.ae, "sign-in-codex.json");
  chmodSync(locked, 0o000);
  const calls: string[] = [];
  await assert.rejects(takeOver(h.pkg, {
    say: () => {}, copy: h.copy,
    stop: async () => void calls.push("stop"),
    restart: async () => void calls.push(`start ${currentRelease(h.place)}`),
    wait: async () => "running",
  }), /^Error: The update to release 1\.2\.4 stopped before it began: a copy of your data could not be made \(.*Permission denied\)\. Nothing changed; release 1\.2\.3 runs as before\.$/);
  chmodSync(locked, 0o600);
  assert.deepEqual(calls, ["stop", "start 1.2.3"]);
  assert.equal(currentRelease(h.place), "1.2.3");
  assert.deepEqual(h.snapshot(), before);
  assert.deepEqual(readdirSync(h.home).filter((f) => f.startsWith("before-update")), [], "no half copy");
  assert.ok(existsSync(path.join(h.place, "1.2.4")), "the new release stays set up for a next try");
});

test("once the new release took over, the release before and the copy stay as one pair, its check to come; locked too", async (t) => {
  for (const started of ["running", "locked"] as Started[]) {
    const h = host(t);
    const lines: string[] = [];
    const result = await takeOver(h.pkg, { say: (l) => lines.push(l), copy: h.copy, stop: async () => {}, restart: async () => {}, wait: async (back) => (assert.equal(back, "1.2.3"), started) });
    assert.equal(result, started);
    assert.equal(currentRelease(h.place), "1.2.4");
    assert.deepEqual([readCopy(h.home)?.from, readCopy(h.home)?.to, readCopy(h.home)?.runs], ["1.2.3", "1.2.4", false], started);
    assert.ok(existsSync(path.join(h.place, "1.2.3")), "the release before stays");
    assert.equal(kept(h.home, h.place)?.from, "1.2.3");
    assert.match(lines.join("\n"), started === "running" ? /stay 7 days as the way back/ : /it checks itself once it is unlocked/);
  }
});

test("a new release that went back by itself ends the update in a plain line; the switch puts nothing back itself", async (t) => {
  const h = host(t);
  const calls: string[] = [];
  await assert.rejects(takeOver(h.pkg, {
    say: () => {}, copy: h.copy, stop: async () => void calls.push("stop"), restart: async () => void calls.push("start"), wait: async () => "went back",
  }), /^Error: The update to release 1\.2\.4 did not start, so your home went back to release 1\.2\.3 by itself, with your data as it was\.$/);
  assert.deepEqual(calls, ["stop", "start"]);
});

test("a locked home does not update: refused before anything changes", async (t) => {
  const h = host(t);
  const before = h.snapshot();
  const calls: string[] = [];
  await assert.rejects(takeOver(h.pkg, {
    say: () => {}, copy: h.copy, locked: async () => true, stop: async () => void calls.push("stop"), restart: async () => void calls.push("start"), wait: async () => "running",
  }), /^Error: Your home is locked\. Unlock it first, then update to release 1\.2\.4\. Nothing changed\.$/);
  assert.deepEqual([calls, currentRelease(h.place), h.snapshot()], [[], "1.2.3", before]);
});

test("a home never updates to a release older than the one that runs: going back is restore", async (t) => {
  const h = host(t);
  pointCurrent(h.place, "1.2.5");
  const before = h.snapshot();
  await assert.rejects(takeOver(h.pkg, { say: () => {}, copy: h.copy, stop: async () => {}, restart: async () => {}, wait: async () => "running" }),
    /^Error: Release 1\.2\.5 runs, newer than 1\.2\.4: going back is restore\. Nothing changed\.$/);
  assert.deepEqual([currentRelease(h.place), h.snapshot()], ["1.2.5", before]);
});

test("one update at a time: the lock is its holder's and the switch's it starts; a dead holder's is taken over", (t) => {
  const h = host(t);
  const mine = takeUpdateLock(h.home, 4242_0001, 1)!;
  assert.equal(typeof mine, "function", "free");
  assert.equal(updateLocked(h.home), false, "its holder is gone");
  assert.equal(typeof takeUpdateLock(h.home, process.pid, 1), "function", "a dead holder's is taken over");
  assert.equal(updateLocked(h.home), true);
  assert.equal(takeUpdateLock(h.home, process.ppid, 1), undefined, "another live process waits");
  assert.equal(typeof takeUpdateLock(h.home, 4242_0002, process.pid), "function", "the switch its holder started");
  assert.equal(updateLocked(h.home), true, "the child leaves it to its holder");
});

test("an update does not take over while the running home restarts, goes back or changes its encryption: it says so and nothing changes", async (t) => {
  const h = host(t);
  prepareSocketFolder(h.home);
  const control = await serveControl(homePaths(h.home).socket, { drain: async () => { throw new Refused(409, "Your home restarts, goes back or changes its encryption now: update it after.", { code: "update busy" }); } }, () => {});
  t.after(() => control.close());
  let stopped = false;
  await assert.rejects(takeOver(h.pkg, { say: () => {}, copy: h.copy, stop: async () => void (stopped = true), restart: async () => {}, wait: async () => "running" }),
    /^Error: Your home restarts, goes back or changes its encryption now: update it after\. Nothing changed\.$/);
  assert.equal(stopped, false);
});

test("the next update sets the pair before and every other release's folder aside before it stops, makes its own, and they go once the new release serves", async (t) => {
  const h = host(t);
  await takeOver(h.pkg, { say: () => {}, copy: h.copy, stop: async () => {}, restart: async () => {}, wait: async () => "running" });
  markRuns(h.home);
  mkdirSync(path.join(h.place, "1.2.5"));
  mkdirSync(path.join(h.place, "1.2.0"));
  const next: ServerPackage = { ...h.pkg, root: path.join(h.place, "1.2.5"), list: { ...h.pkg.list, version: "1.2.5" } };
  await takeOver(next, { say: () => {}, copy: h.copy, stop: async () => {}, restart: async () => {}, wait: async () => "running" });
  assert.deepEqual(readdirSync(h.place).filter((f) => !f.startsWith(".")).sort(), ["1.2.4", "1.2.5", "current"]);
  assert.deepEqual([readCopy(h.home)?.from, readCopy(h.home)?.to, readCopy(h.home)?.runs], ["1.2.4", "1.2.5", false]);
  const aside = (dir: string) => readdirSync(path.join(dir, ".removing"), { recursive: true }).filter((f) => !String(f).includes(path.sep)).length;
  assert.deepEqual([aside(h.home), aside(h.place)], [1, 1], "set aside, not yet removed");
  assert.deepEqual(readdirSync(path.join(h.place, ".removing", readdirSync(path.join(h.place, ".removing"))[0]!)).sort(), ["1.2.0", "1.2.3"]);
  await removeAside(h.home, h.place);
  assert.deepEqual([existsSync(path.join(h.home, ".removing")), existsSync(path.join(h.place, ".removing"))], [false, false]);
});

test("a fallback going back waits while the new release's supervisor goes back itself, under the one lock", async (t) => {
  const h = host(t);
  const lines: string[] = [];
  const calls: string[] = [];
  let release: (() => void) | undefined;
  await assert.rejects(takeOver(h.pkg, {
    say: (l) => lines.push(l), copy: h.copy, pollMs: 10,
    stop: async () => void calls.push(`stop ${currentRelease(h.place)}`),
    restart: async () => void calls.push(`start ${currentRelease(h.place)}`),
    wait: async () => {
      release = takeRestoreLock(h.home, process.ppid)!;
      setTimeout(() => void restoreKept(h.home, h.place).then(() => release!()), 50);
      throw new Error("It did not say within 15 minutes that both engines run.");
    },
  }), /did not start, so release 1\.2\.3 runs as before/);
  assert.match(lines.join("\n"), /Your home is going back by itself: waiting for it\./);
  assert.deepEqual(calls, ["stop 1.2.3", "start 1.2.4", "stop 1.2.3", "start 1.2.3"], "it put nothing back twice");
  assert.equal(restoredFrom(h.home)?.from, "1.2.4");
});

test("the address file is copied but rolling back never restores a withdrawn route", async (t) => {
  const h = host(t);
  const file = path.join(h.home, "front-door-ways.json");
  const before = JSON.stringify({ format: 1, hosts: ["pi.vpn.test"] });
  writeFileSync(file, before);
  await makeCopy(h.copy, "1.2.3", "1.2.4");
  pointCurrent(h.place, "1.2.4");
  assert.equal(readFileSync(path.join(copyFolder(h.home), "json", "front-door-ways.json"), "utf8"), before);
  const after = JSON.stringify({ format: 1, hosts: [] });
  writeFileSync(file, after);
  await restoreKept(h.home, h.place);
  assert.equal(readFileSync(file, "utf8"), after);
  assert.equal(readFileSync(path.join(h.home, "supervisor.json"), "utf8"), '{"configuration":1}');
});

test("putting the copy back is both or neither: when one part cannot be put back, the parts already moved go back too", async (t) => {
  const h = host(t);
  await makeCopy(h.copy, "1.2.3", "1.2.4");
  pointCurrent(h.place, "1.2.4");
  h.migrate();
  const after = h.snapshot();
  const disk = path.dirname(h.data);
  chmodSync(disk, 0o500);
  await assert.rejects(restoreKept(h.home, h.place), /the copy from before it could not be put back \(.*\); everything is as it was, and the copy stays in .*before-update$/);
  chmodSync(disk, 0o700);
  assert.deepEqual(h.snapshot(), after, "neither");
  assert.equal(currentRelease(h.place), "1.2.4");
  assert.ok(existsSync(path.join(copyFolder(h.home), "copy.json")), "the copy stays for another try");
  assert.equal(existsSync(path.join(updatesFolder(h.home), "restoring.json")), false, "no journal left to resume");
  assert.equal(await restoreKept(h.home, h.place), "1.2.3");
  assert.equal(readFileSync(path.join(h.ae, "engine.db"), "utf8"), "store at step 21");
  assert.equal(currentRelease(h.place), "1.2.3");
});

test("a Mac copies as an APFS clone with its own cp; Linux clones where it can and else copies, keeping the data disk's holes", async (t) => {
  assert.deepEqual(copyCommand("/a", "/b", "darwin"), ["/bin/cp", ["-c", "-R", "-p", "/a", "/b"]]);
  assert.deepEqual(copyCommand("/a", "/b", "linux"), ["cp", ["-a", "--reflink=auto", "/a", "/b"]]);
  const dir = testDir(t);
  const from = path.join(dir, "data.img");
  const fd = openSync(from, "w");
  ftruncateSync(fd, 2 * 1024 ** 3);
  writeSync(fd, "profile", 1024 ** 3);
  closeSync(fd);
  await cloneCopy(from, path.join(dir, "copy.img"));
  const copied = statSync(path.join(dir, "copy.img"));
  assert.equal(copied.size, 2 * 1024 ** 3);
  assert.ok(copied.blocks * 512 < 16 * 1024 * 1024, `sparse: ${copied.blocks} blocks`);
  const read = Buffer.alloc(7);
  const c = openSync(path.join(dir, "copy.img"), "r");
  readSync(c, read, 0, 7, 1024 ** 3);
  closeSync(c);
  assert.equal(read.toString(), "profile");
});

test("the room the copy needs: the set's allocated bytes where cp copies (not the data disk's size), nothing where it clones, and a margin", (t) => {
  const h = host(t);
  writeFileSync(path.join(h.ae, "engine.db"), Buffer.alloc(3_000_000, 1));
  const set = allocated(h.ae) + allocated(h.data) + ["supervisor.json", "devices.json", "logins.json.sealed"].reduce((n, f) => n + allocated(path.join(h.home, f)), 0);
  assert.ok(set >= 3_000_000 && set < 16 * 1024 * 1024, `allocated, not the 64 MiB the disk says: ${set}`);
  assert.equal(copySize(h.copy, process.platform, false), set);
  assert.deepEqual(shortOfRoom(h.copy, { clones: false, free: () => set + COPY_MARGIN - 1 }), { need: set + COPY_MARGIN, free: set + COPY_MARGIN - 1, at: h.home });
  assert.equal(shortOfRoom(h.copy, { clones: false, free: () => set + COPY_MARGIN }), undefined);
  assert.equal(copySize(h.copy, process.platform, true), 0);
  assert.equal(shortOfRoom(h.copy, { clones: true, free: () => COPY_MARGIN }), undefined);
  assert.equal(shortOfRoom(h.copy, { clones: true, free: () => COPY_MARGIN - 1 })?.need, COPY_MARGIN);
  assert.equal(shortOfRoom(h.copy, { clones: true, free: () => COPY_MARGIN, release: { place: h.place, bytes: 3e9 } })?.need, COPY_MARGIN + 3e9);
  // This system's own answer: the Mac's temporary folder is APFS.
  if (process.platform === "darwin") assert.equal(clones(h.home), true);
});

test("an update with too little free disk for the copy is refused in one line before anything stops; an old or cut-off copy goes first", async (t) => {
  const h = host(t);
  const before = h.snapshot();
  mkdirSync(path.join(h.home, "before-update.making", "assistant-engine"), { recursive: true });
  mkdirSync(path.join(h.home, "before-update"));
  const calls: string[] = [];
  await assert.rejects(takeOver(h.pkg, {
    say: () => {}, copy: h.copy, room: { clones: false, free: () => 600_000_000 },
    stop: async () => void calls.push("stop"),
    restart: async () => void calls.push("start"),
    wait: async () => "running",
  }), /^Error: The update to release 1\.2\.4 needs 1\.0 GB of free disk in .*\/home for a copy of your data, and there is 0\.6 GB: free some, then update again\. Nothing changed; release 1\.2\.3 runs as before\.$/);
  assert.deepEqual(calls, [], "nothing stopped");
  assert.equal(currentRelease(h.place), "1.2.3");
  assert.deepEqual(h.snapshot(), before);
  assert.deepEqual(readdirSync(h.home).filter((f) => f.startsWith("before-update")), []);
});

test("a copy that fails halfway leaves nothing of itself: the parts copied already go too", async (t) => {
  const h = host(t);
  chmodSync(h.data, 0o000);
  await assert.rejects(makeCopy(h.copy, "1.2.3", "1.2.4"), /^Error: a copy of your data could not be made \(.*Permission denied\)$/);
  chmodSync(h.data, 0o600);
  assert.deepEqual(readdirSync(h.home).filter((f) => f.startsWith("before-update")), []);
});

test("a rollback keeps every device paired and revoked since the copy, including a pairing reset and a first device paired after the update", async (t) => {
  const h = host(t);
  const key = (n: number) => Buffer.alloc(32, n).toString("base64url");
  const device = (id: string, n: number) => ({ id, name: id, publicKey: key(n), pairedAt: "2026-12-01T10:00:00.000Z", addedBy: "host", revokedAt: null, revokedBy: null });
  const tablet = { ...device("tablet", 3), pairedAt: "2026-12-03T09:01:00.000Z", addedBy: "laptop" };
  const watch = { ...device("watch", 4), pairedAt: "2026-12-03T09:02:00.000Z", addedBy: "laptop", revokedAt: "2026-12-03T09:03:00.000Z", revokedBy: "laptop" };
  writeFileSync(path.join(h.home, "devices.json"), `${JSON.stringify({ resetAt: null, devices: [device("phone", 1), device("laptop", 2)] }, null, 2)}\n`);
  await assert.rejects(takeOver(h.pkg, {
    say: () => {}, copy: h.copy, stop: async () => {},
    restart: async () => {
      if (currentRelease(h.place) !== "1.2.4") return;
      const list = deviceList(h.home, { now: () => new Date("2026-12-03T09:00:00.000Z") });
      list.revoke("phone", "laptop");
      const kept = JSON.parse(readFileSync(path.join(h.home, "devices.json"), "utf8"));
      kept.devices.push(tablet, watch);
      writeFileSync(path.join(h.home, "devices.json"), JSON.stringify(kept));
    },
    wait: async () => { throw new Error("The assistant engine does not start."); },
  }), /did not start, so release 1\.2\.3 runs as before/);
  const back = deviceList(h.home);
  assert.deepEqual(back.paired().map((d) => d.id), ["laptop", "tablet"], "the phone stays revoked and the tablet paired meanwhile stays paired");
  assert.deepEqual(back.find("phone"), { ...device("phone", 1), revokedAt: "2026-12-03T09:00:00.000Z", revokedBy: "laptop" });
  assert.deepEqual(back.find("tablet"), tablet);
  assert.deepEqual(back.find("watch"), watch, "a device paired and revoked meanwhile stays revoked");

  const resetOnly = host(t);
  writeFileSync(path.join(resetOnly.home, "devices.json"), `${JSON.stringify({ resetAt: null, devices: [device("phone", 1)] }, null, 2)}\n`);
  await makeCopy(resetOnly.copy, "1.2.3", "1.2.4");
  pointCurrent(resetOnly.place, "1.2.4");
  deviceList(resetOnly.home, { now: () => new Date("2026-12-03T09:00:00.000Z") }).reset();
  await restoreKept(resetOnly.home, resetOnly.place);
  assert.deepEqual([deviceList(resetOnly.home).paired(), deviceList(resetOnly.home).resetAt(), deviceList(resetOnly.home).hostMayPair()], [[], "2026-12-03T09:00:00.000Z", true]);

  const r = host(t);
  writeFileSync(path.join(r.home, "devices.json"), `${JSON.stringify({ resetAt: null, devices: [device("phone", 1)] }, null, 2)}\n`);
  await makeCopy(r.copy, "1.2.3", "1.2.4");
  pointCurrent(r.place, "1.2.4");
  deviceList(r.home, { now: () => new Date("2026-12-03T09:00:00.000Z") }).reset();
  const afterReset = JSON.parse(readFileSync(path.join(r.home, "devices.json"), "utf8"));
  const fresh = { ...device("fresh-phone", 5), pairedAt: "2026-12-03T09:05:00.000Z", addedBy: "host" };
  afterReset.devices.push(fresh);
  writeFileSync(path.join(r.home, "devices.json"), JSON.stringify(afterReset));
  await restoreKept(r.home, r.place);
  const reset = deviceList(r.home);
  assert.deepEqual(reset.paired().map((d) => d.id), ["fresh-phone"]);
  assert.equal(reset.resetAt(), "2026-12-03T09:00:00.000Z");
  assert.equal(reset.hostMayPair(), false, "a device paired after the reset keeps host pairing closed");

  const empty = host(t);
  rmSync(path.join(empty.home, "devices.json"));
  await makeCopy(empty.copy, "1.2.3", "1.2.4");
  pointCurrent(empty.place, "1.2.4");
  writeFileSync(path.join(empty.home, "devices.json"), JSON.stringify({ resetAt: null, devices: [fresh] }));
  await restoreKept(empty.home, empty.place);
  assert.deepEqual(deviceList(empty.home).paired(), [fresh], "a first device paired after the update survives a restore");

  const cut = host(t);
  writeFileSync(path.join(cut.home, "devices.json"), `${JSON.stringify({ resetAt: null, devices: [device("laptop", 2)] }, null, 2)}\n`);
  await makeCopy(cut.copy, "1.2.3", "1.2.4");
  pointCurrent(cut.place, "1.2.4");
  writeFileSync(path.join(cut.home, "devices.json"), JSON.stringify({ resetAt: null, devices: [device("laptop", 2), tablet] }));
  await assert.rejects(restoreKept(cut.home, cut.place, { step: cutAt("revocations") }), CutOff);
  await resumeRestore(cut.home);
  assert.deepEqual(deviceList(cut.home).all().map((d) => d.id), ["laptop", "tablet"], "resuming after merging devices never duplicates them");

  for (const bad of [
    { ...tablet, revokedAt: undefined },
    { ...tablet, revokedAt: 123 },
    { ...tablet, revokedAt: true },
    { ...tablet, revokedAt: "" },
    { ...tablet, revokedAt: null, revokedBy: "laptop" },
    { ...tablet, revokedAt: "2026-12-03T09:05:00.000Z", revokedBy: 42 },
  ]) {
    const m = host(t);
    writeFileSync(path.join(m.home, "devices.json"), `${JSON.stringify({ resetAt: null, devices: [] }, null, 2)}\n`);
    await makeCopy(m.copy, "1.2.3", "1.2.4");
    pointCurrent(m.place, "1.2.4");
    writeFileSync(path.join(m.home, "devices.json"), JSON.stringify({ resetAt: null, devices: [bad] }));
    if (bad.revokedAt !== null) assert.equal(deviceList(m.home).paired().length, 0, `malformed entry not paired before restore: ${JSON.stringify(bad)}`);
    await assert.rejects(restoreKept(m.home, m.place), /the device list is not as the supervisor writes it/, JSON.stringify(bad));
    if (bad.revokedAt !== null) assert.equal(deviceList(m.home).paired().length, 0, `malformed entry never becomes paired after failed restore: ${JSON.stringify(bad)}`);
  }
});

test("a rollback with nothing revoked since leaves the device list as it was, byte for byte", async (t) => {
  const h = host(t);
  writeFileSync(path.join(h.home, "devices.json"), '{"resetAt":null,"devices":[]}');
  await makeCopy(h.copy, "1.2.3", "1.2.4");
  pointCurrent(h.place, "1.2.4");
  writeFileSync(path.join(h.home, "devices.json"), '{"resetAt":null,"devices":[],"format":2}');
  await restoreKept(h.home, h.place);
  assert.equal(readFileSync(path.join(h.home, "devices.json"), "utf8"), '{"resetAt":null,"devices":[]}');
});

async function updated(t: TestContext) {
  const h = host(t);
  const before = h.snapshot();
  await makeCopy(h.copy, "1.2.3", "1.2.4");
  pointCurrent(h.place, "1.2.4");
  h.migrate();
  return { ...h, before, after: h.snapshot() };
}

async function restoreSteps(t: TestContext): Promise<string[]> {
  const h = await updated(t);
  const steps: string[] = [];
  await restoreKept(h.home, h.place, { step: (s) => void steps.push(s) });
  return steps;
}

const cutAt = (at: string) => (s: string) => {
  if (s === at) throw new CutOff(`the power went at ${at}`);
};

function clean(home: string): void {
  assert.equal(existsSync(path.join(updatesFolder(home), "restoring.json")), false, "no journal");
  assert.deepEqual(readdirSync(home, { recursive: true }).map(String).filter((f) => /\.after-update|\.restoring/.test(f)), [], "nothing set aside");
  assert.equal(existsSync(copyFolder(home)), false, "the copy is used");
}

test("a going back cut off at any step goes on at the next start: the data of before the update and its release, never a mix", async (t) => {
  const steps = await restoreSteps(t);
  assert.deepEqual(steps.filter((s) => !/^(aside|place) /.test(s)), ["journal", "revocations", "synced", "placed", "current", "cleanup"], "what was put back is on disk before the journal says placed");
  assert.ok(steps.filter((s) => s.startsWith("aside ")).length >= 5 && steps.filter((s) => s.startsWith("place ")).length >= 5, steps.join(", "));
  for (const at of steps) {
    const h = await updated(t);
    await assert.rejects(restoreKept(h.home, h.place, { step: cutAt(at) }), CutOff, at);
    assert.equal(await resumeRestore(h.home), "1.2.3", at);
    assert.deepEqual(h.snapshot(), h.before, `cut off at ${at}`);
    assert.equal(currentRelease(h.place), "1.2.3", at);
    assert.equal(restoredFrom(h.home)?.from, "1.2.4", at);
    clean(h.home);
    assert.equal(await resumeRestore(h.home), undefined, "once only");
  }
});

test("a going back cut off, whose copy lost a part meanwhile, goes back to how it was before it began: the new data, its release, the copy kept", async (t) => {
  for (const at of ["journal", "aside 0", "place 0"]) {
    const h = await updated(t);
    await assert.rejects(restoreKept(h.home, h.place, { step: cutAt(at) }), CutOff);
    rmSync(path.join(copyFolder(h.home), "data.img"));
    await assert.rejects(resumeRestore(h.home), /the copy from before it could not be put back \(the copy of data\.img is gone\); everything is as it was/);
    assert.deepEqual(h.snapshot(), h.after, `cut off at ${at}`);
    assert.equal(currentRelease(h.place), "1.2.4");
    assert.equal(existsSync(path.join(updatesFolder(h.home), "restoring.json")), false);
    assert.equal(existsSync(path.join(copyFolder(h.home), "assistant-engine", "engine.db")), true, "what was placed went back into the copy");
    assert.equal(await resumeRestore(h.home), undefined);
    await assert.rejects(restoreKept(h.home, h.place), /the copy of your data lacks data\.img, so it is no way back; nothing changed/);
    assert.deepEqual(h.snapshot(), h.after, "nothing moved");
    assert.equal(existsSync(h.data), true);
  }
});

test("a start that waited while another process went back starts that release, not its own (review round 2, S7)", async (t) => {
  const h = await updated(t);
  const other = takeRestoreLock(h.home, process.ppid)!;
  const starting = resumeAtStart(h.home, h.place, "1.2.4", { say: () => {}, pollMs: 10 });
  await restoreKept(h.home, h.place);
  other();
  assert.equal(await starting, "another release");
  assert.equal(await resumeAtStart(h.home, h.place, "1.2.3", { say: () => {} }), "run", "the release `current` names runs");
});

test("a going back waits for the lock while another process that runs holds it, at a start and at an update (review S6)", async (t) => {
  const h = await updated(t);
  const other = takeRestoreLock(h.home, process.ppid)!;
  let resumed = false;
  const waiting = withRestoreLock(h.home, async () => void (resumed = true), { pollMs: 10 });
  let tookOver = false;
  const updating = takeOver(h.pkg, { say: () => {}, copy: h.copy, pollMs: 10, stop: async () => {}, restart: async () => {}, wait: async () => "running" }).then(() => void (tookOver = true));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(resumed, false, "waits");
  assert.equal(tookOver, false, "the update waits too");
  other();
  await waiting;
  await updating;
  assert.equal(resumed, true);
});

test("an update cut off at any step: before `current` moves the old release runs on its own data and the copy goes; after, the new release checks itself and can go back", async (t) => {
  for (const at of ["removed", "stopped", "copied", "current", "restarted"]) {
    const h = host(t);
    const before = h.snapshot();
    mkdirSync(path.join(h.home, "before-update.making"), { recursive: true });
    await assert.rejects(takeOver(h.pkg, {
      say: () => {}, copy: h.copy, step: cutAt(at), stop: async () => {}, restart: async () => {}, wait: async () => "running",
    }), CutOff, at);
    assert.equal(await resumeRestore(h.home), undefined, "no going back was under way");
    if (["removed", "stopped", "copied"].includes(at)) {
      assert.equal(currentRelease(h.place), "1.2.3", at);
      assert.deepEqual(h.snapshot(), before, `${at}: the old release's data, untouched`);
      if (at === "stopped") mkdirSync(path.join(h.home, "before-update.making"), { recursive: true });
      sweepKept(h.home, h.place);
      assert.deepEqual(readdirSync(h.home).filter((f) => f.startsWith("before-update")), [], `${at}: a copy of no use goes`);
    } else {
      assert.equal(currentRelease(h.place), "1.2.4", at);
      assert.equal(readCopy(h.home)?.runs, false, `${at}: the new release checks itself at its start`);
      assert.equal(sweepKept(h.home, h.place, { now: Date.now() + 2 * KEEP_MS, free: () => 0 }), undefined, `${at}: unchecked, the copy stays whatever`);
      h.migrate();
      await restoreKept(h.home, h.place);
      assert.deepEqual(h.snapshot(), before, at);
      assert.equal(currentRelease(h.place), "1.2.3");
    }
  }
});

test("the pair goes after 7 days or when the disk runs short, but only once its new release ran; a pair of no release goes at once", async (t) => {
  const made = new Date("2026-12-08T10:00:00.000Z");
  const pair = async () => {
    const h = host(t);
    await makeCopy(h.copy, "1.2.3", "1.2.4", process.platform, made);
    pointCurrent(h.place, "1.2.4");
    return h;
  };
  const h = await pair();
  const plenty = { free: () => 10 * COPY_MARGIN };
  assert.equal(kept(h.home, h.place)?.until, "2026-12-15T10:00:00.000Z");
  assert.equal(sweepKept(h.home, h.place, { now: made.getTime() + KEEP_MS, ...plenty }), undefined, "not checked yet");
  markRuns(h.home);
  assert.equal(sweepKept(h.home, h.place, { now: made.getTime() + KEEP_MS - 1, ...plenty }), undefined, "6 days and 23 hours");
  assert.equal(sweepKept(h.home, h.place, { now: made.getTime() + KEEP_MS, ...plenty }), "The copy of your data from before release 1.2.4, and release 1.2.3, were removed: it was kept 7 days.");
  assert.deepEqual([existsSync(copyFolder(h.home)), existsSync(path.join(h.place, "1.2.3")), existsSync(path.join(h.place, "1.2.4"))], [false, false, true]);
  const short = await pair();
  markRuns(short.home);
  assert.match(sweepKept(short.home, short.place, { now: made.getTime(), free: () => COPY_MARGIN - 1 }) ?? "", /removed: the disk has less than 1\.0 GB free\.$/);
  const stale = await pair();
  pointCurrent(stale.place, "1.2.3");
  assert.match(sweepKept(stale.home, stale.place, plenty) ?? "", /removed: it belongs to no release that runs/);
  assert.ok(existsSync(path.join(stale.place, "1.2.3")), "the release that runs stays");
  const gone = await pair();
  rmSync(path.join(gone.place, "1.2.3"), { recursive: true });
  assert.equal(kept(gone.home, gone.place), undefined, "a copy without its own program is no way back");
});

test("one going back at a time: the lock names its pid and this boot, and one of a process that ended is taken over", (t) => {
  const h = host(t);
  const release = takeRestoreLock(h.home);
  assert.ok(release);
  assert.equal(readFileSync(path.join(updatesFolder(h.home), "restore.lock"), "utf8"), `${process.pid} ${bootId()}`);
  assert.equal(takeRestoreLock(h.home, process.pid + 1), undefined, "held by a process that runs");
  release!();
  writeFileSync(path.join(updatesFolder(h.home), "restore.lock"), `999999999 ${bootId()}`);
  assert.equal(runs(999999999, bootId()), false);
  assert.ok(takeRestoreLock(h.home), "a dead holder's lock is taken over");
});

test("a lock or an update's run kept from before the computer restarted is not held, even when its pid runs again now", (t) => {
  const h = host(t);
  const before = "4c1a7e2e-0000-4000-8000-000000000000";
  assert.notEqual(bootId(), before);
  assert.equal(runs(process.ppid, before), false, "a pid of another boot");
  mkdirSync(updatesFolder(h.home), { recursive: true });
  writeFileSync(path.join(updatesFolder(h.home), "update.lock"), `${process.ppid} ${before}`);
  assert.equal(updateLocked(h.home), false, "no update runs forever after a restart");
  assert.equal(typeof takeUpdateLock(h.home, process.pid, 1), "function");
  writeFileSync(path.join(updatesFolder(h.home), "restore.lock"), `${process.ppid} ${before}`);
  assert.ok(takeRestoreLock(h.home));
  setRun(h.home, { version: "1.2.4", stage: "switch" }, process.ppid);
  assert.equal(readRun(h.home)?.failed, undefined, "this boot's run that goes on");
  setRun(h.home, { version: "1.2.4", stage: "switch" }, process.ppid, before);
  assert.equal(readRun(h.home)?.failed, "It stopped on the way.", "one from before the restart stopped with it");
});

test("a copy of 0.0.36 its own updater reused (kept until unlocked, made before the release that runs) is never swept: its rollback still needs it (bridge review S1)", async (t) => {
  const h = host(t);
  await makeCopy(h.copy, "1.2.2", "1.2.3");
  const file = path.join(copyFolder(h.home), "copy.json");
  const { madeAt: _m, stores: _s, runs: _r, ...older } = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify(older));
  writeFileSync(path.join(copyFolder(h.home), "until-unlocked"), "");
  pointCurrent(h.place, "1.2.4");
  assert.equal(sweepKept(h.home, h.place, { now: Date.now() + 2 * KEEP_MS, free: () => 0 }), undefined);
  assert.ok(existsSync(file) && existsSync(path.join(copyFolder(h.home), "assistant-engine")), "kept whole for 0.0.36's rollback");
  assert.equal(readCopy(h.home)?.older, true);
});

test("a copy.json of another shape is no copy, so nothing is offered that would stop the home and then fail (bridge review S2)", async (t) => {
  const h = host(t);
  await makeCopy(h.copy, "1.2.3", "1.2.4");
  pointCurrent(h.place, "1.2.4");
  const file = path.join(copyFolder(h.home), "copy.json");
  const good = JSON.parse(readFileSync(file, "utf8"));
  for (const wrong of [{ json: [null] }, { json: ["../x.json"] }, { json: ["engine.db"] }, { data: 7 }, { stores: ["x"] }, { madeAt: "never" }, { runs: "yes" }, { from: "" }]) {
    writeFileSync(file, JSON.stringify({ ...good, ...wrong }));
    assert.equal(readCopy(h.home), undefined, JSON.stringify(wrong));
    assert.equal(kept(h.home, h.place), undefined, JSON.stringify(wrong));
  }
  writeFileSync(file, JSON.stringify(good));
  assert.equal(kept(h.home, h.place)?.from, "1.2.3");
});
