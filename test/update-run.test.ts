import assert from "node:assert/strict";
import { test } from "node:test";
import { progressOf, readRun, setRun } from "../src/update-run.ts";
import { testDir } from "./support/home.ts";

test("an update's run says what its downloads take and what came, summed over the update and the switch it starts, a piece tried again adding to what came", (t) => {
  const home = testDir(t);
  setRun(home, { version: "1.2.4", stage: "fetch", pieces: { "package.tar.xz": { total: 900, fetched: 0 }, "engine-root.img.zst": { total: 5_000, fetched: 0 } } });
  assert.deepEqual(readRun(home), { version: "1.2.4", stage: "fetch", download: 5_900, fetched: 0 }, "the listed sizes before anything came");
  const update = progressOf(home, 0);
  const small = update("package.tar.xz");
  small({ fetched: 0, total: 100 });
  small({ fetched: 40, total: 100 });
  assert.deepEqual(readRun(home), { version: "1.2.4", stage: "fetch", download: 5_100, fetched: 40 }, "a small update's own size replaces the listed one");
  const whole = update("package.tar.xz");
  whole({ fetched: 900, total: 900 });
  assert.deepEqual(readRun(home), { version: "1.2.4", stage: "fetch", download: 5_940, fetched: 940 }, "what came of a try that stopped stays counted");

  setRun(home, { version: "1.2.4", stage: "fetch" });
  const image = progressOf(home, 60_000)("engine-root.img.zst");
  image({ fetched: 0, total: 1_000 });
  image({ fetched: 500, total: 1_000 });
  assert.equal(readRun(home)!.fetched, 940, "written at most every so often");
  image({ fetched: 1_000, total: 1_000 });
  assert.deepEqual(readRun(home), { version: "1.2.4", stage: "fetch", download: 1_940, fetched: 1_940 }, "and when a piece is done");

  setRun(home, { version: "1.2.4", stage: "fetch", failed: "It stopped." });
  assert.equal(readRun(home)!.download, 1_940, "a failed run keeps what it fetched");
  setRun(home, { version: "1.2.4", stage: "fetch" });
  assert.deepEqual(readRun(home), { version: "1.2.4", stage: "fetch" }, "trying the same release again starts fresh");
  setRun(home, { version: "1.2.5", stage: "fetch" });
  assert.deepEqual(readRun(home), { version: "1.2.5", stage: "fetch" }, "another release's run starts with nothing known");
});
