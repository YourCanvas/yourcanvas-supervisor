import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { ask } from "../src/control.ts";
import { homePaths } from "../src/home.ts";
import { host } from "./support/host.ts";
import { until } from "./support/home.ts";

async function draining(t: TestContext, updates: Record<string, unknown> = {}, more: Record<string, unknown> = {}) {
  let again = 0;
  const h = await host(t, { options: { releases: null, updates: { outside: null, again: () => void again++, drainPollMs: 20, ...updates }, ...more } });
  const running = (n: number) => writeFileSync(path.join(h.dir, "assistant-running"), String(n));
  const holds = () => (existsSync(path.join(h.dir, "commands")) ? readFileSync(path.join(h.dir, "commands"), "utf8") : "")
    .split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((c) => c.command === "runs.hold").map((c) => c.input.on);
  return { ...h, running, holds, again: () => again };
}

test("a restart the person asks for lets the running tasks end first, holds new runs, and says how many it waits for", async (t) => {
  const h = await draining(t);
  const phone = await h.device("phone");
  h.running(2);
  const asked = await h.signed(phone, "POST", "/supervisor/restart", {});
  assert.deepEqual([asked.status, asked.json], [202, { restarting: true }], "answered at once, not after the wait");
  await until(async () => (await h.state()).supervisor.waiting?.tasks === 2);
  assert.deepEqual((await h.state()).supervisor.waiting, { for: "restart", tasks: 2 });
  assert.equal(h.again(), 0);
  assert.match(h.log(), /Your home waits for 2 running tasks to finish before it restarts, at most 5 minutes\./);
  assert.deepEqual((await h.signed(phone, "POST", "/supervisor/restart", {})).json, { restarting: true }, "asked again, it still waits");
  const update = await ask(homePaths(h.home).socket, "drain", 5_000, { pid: process.pid });
  assert.deepEqual([update?.ok, update?.coded], [false, { code: "update busy" }], "an update's switch waits for it, one at a time");
  h.running(0);
  await until(() => h.again() === 1);
  assert.ok(h.holds().every((on) => on === true), "never let go: the engine stops with its hold");
});

test("Restart now restarts at once while the home waits for running tasks", async (t) => {
  const h = await draining(t);
  const phone = await h.device("phone");
  h.running(1);
  await h.signed(phone, "POST", "/supervisor/restart", {});
  await until(async () => (await h.state()).supervisor.waiting?.tasks === 1);
  assert.deepEqual((await h.signed(phone, "POST", "/supervisor/restart", { now: true })).json, { restarting: true });
  await until(() => h.again() === 1);
  assert.match(h.log(), /Your home restarts now, as asked from the device \w+, without waiting for the running tasks\./);
});

test("the wait has a limit: tasks still running after it are cut off, and the home restarts", async (t) => {
  const h = await draining(t, { drainMs: 200 });
  h.running(1);
  await h.signed(await h.device("phone"), "POST", "/supervisor/restart", {});
  await until(() => h.again() === 1);
  assert.match(h.log(), /1 running task did not finish in time: they stop now\./);
});

test("an update has the running supervisor hold new runs until the update's own process ends; meanwhile no restart starts", async (t) => {
  const h = await draining(t, { everyMs: 20 });
  const update = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"]);
  t.after(() => update.kill());
  const said = await ask(homePaths(h.home).socket, "drain", 30_000, { pid: update.pid });
  assert.deepEqual(said, { ok: true, answer: { cutOff: 0 } });
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(h.holds(), [true], "held while the update runs");
  const restart = await h.signed(await h.device("phone"), "POST", "/supervisor/restart", {});
  assert.deepEqual([restart.status, restart.json.code], [409, "update busy"]);
  const another = await ask(homePaths(h.home).socket, "drain", 5_000, { pid: process.pid });
  assert.deepEqual([another?.ok, another?.coded], [false, { code: "update busy" }], "a second update waits for the first");
  update.kill();
  await until(() => h.holds().at(-1) === false);
  await until(() => /The update did not take over, so the assistant engine starts new runs again\./.test(h.log()));
});

test("an update's hold goes with an assistant engine that no longer runs, once the update ended without taking over", { timeout: 30_000 }, async (t) => {
  const h = await draining(t, { everyMs: 20 }, { restartWait: (_ms: number, signal: AbortSignal) => new Promise<void>((_, reject) => signal.addEventListener("abort", () => reject(new Error("stopped")))) });
  const update = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"]);
  t.after(() => update.kill());
  assert.equal((await ask(homePaths(h.home).socket, "drain", 30_000, { pid: update.pid }))?.ok, true);
  process.kill(Number(readFileSync(path.join(h.dir, "assistant-pid"), "utf8")), "SIGKILL");
  await until(async () => (await h.state()).assistantEngine.state === "waiting to restart");
  update.kill();
  await until(() => /The update did not take over, so the assistant engine starts new runs again\./.test(h.log()));
  const restart = await h.signed(await h.device("phone"), "POST", "/supervisor/restart", {});
  assert.equal(restart.status, 202, "no hold is left to block a restart");
});

test("drain refuses a caller without a positive pid and takes no hold", async (t) => {
  const h = await draining(t, { everyMs: 20 });
  for (const fields of [{}, { pid: 0 }, { pid: -1 }, { pid: 1.5 }, { pid: "123" }] as Record<string, unknown>[]) {
    const reply = await ask(homePaths(h.home).socket, "drain", 5_000, fields);
    assert.equal(reply?.ok, false, JSON.stringify(fields));
    assert.match(reply?.error ?? "", /positive pid/i, JSON.stringify(fields));
  }
  assert.deepEqual(h.holds(), [], "no hold was taken");
  const valid = await ask(homePaths(h.home).socket, "drain", 5_000, { pid: process.pid });
  assert.deepEqual(valid, { ok: true, answer: { cutOff: 0 } });
});
