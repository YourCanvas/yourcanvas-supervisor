import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { Kept } from "../src/kept.ts";
import { startSupervisor } from "../src/supervisor.ts";
import { testConfiguration, testDir, until } from "./support/home.ts";
import { standInMachine } from "./support/stand-in-machine.ts";
import { supervised } from "./support/supervised.ts";

test("an assistant engine that takes connections and never answers: the state still answers within seconds, without its health", async (t) => {
  const { dir, supervisor, running } = await supervised(t);
  await until(running);
  writeFileSync(path.join(dir, "assistant-wedged"), "");
  const began = Date.now();
  const state = await supervisor.state();
  assert.ok(Date.now() - began < 5_000, `the state took ${Date.now() - began} ms`);
  assert.equal(state.assistantEngine.health, null);
  assert.ok(state.connectionEngine.health, "the connection engine's health is still said");
});

test("the assistant engine counts as running only once it answers its health, not once its socket takes a connection", async (t) => {
  const dir = testDir(t);
  writeFileSync(path.join(dir, "assistant-wedged"), "");
  const supervisor = await startSupervisor({ home: path.join(dir, "home"), configuration: testConfiguration(dir), machine: standInMachine(dir) });
  t.after(() => supervisor.stop());
  await until(async () => (await supervisor.state()).connectionEngine.state === "running");
  await new Promise((resolve) => setTimeout(resolve, 4_000));
  assert.equal((await supervisor.state()).assistantEngine.state, "starting");
  rmSync(path.join(dir, "assistant-wedged"));
  await until(async () => (await supervisor.state()).assistantEngine.state === "running");
});

test("an engine that runs but stops answering its health is stopped after three checks in a row, so that it starts again", async (t) => {
  const { dir, supervisor, running, log } = await supervised(t, {}, {}, async () => {}, { everyMs: 50 });
  await until(running);
  writeFileSync(path.join(dir, "assistant-wedged"), "");
  await until(() => log().includes("The assistant engine did not answer its health check, 3 checks in a row: it stops, and starts again."));
  rmSync(path.join(dir, "assistant-wedged"));
  await until(async () => (await supervisor.state()).assistantEngine.restarts === 1 && (await running()));
});

test("an engine machine whose clock is more than a minute off this computer's is started again, which sets its clock anew", async (t) => {
  const { dir, machine, supervisor, running, log } = await supervised(t, {}, {}, async () => {}, { everyMs: 50 });
  await until(running);
  writeFileSync(path.join(dir, "engine-clock-ms"), String(-182_000));
  await until(() => /The connection engine had a clock 18\d s behind this computer's, 3 checks in a row: it stops, and starts again\./.test(log()));
  rmSync(path.join(dir, "engine-clock-ms"));
  await until(async () => machine.starts.length === 2 && (await running()));
  writeFileSync(path.join(dir, "engine-clock-ms"), String(50_000));
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(machine.starts.length, 2, "less than a minute off is left alone");
  assert.equal((await supervisor.state()).connectionEngine.restarts, 1);
});

test("an engine that keeps failing its health backs off even when the checks take longer than STEADY_MS", async (t) => {
  const pauses: number[] = [];
  const kept = new Kept(
    "test engine",
    async () => {
      let end!: (why: string) => void;
      const exited = new Promise<string>((r) => (end = r));
      return { exited, stop: async () => end("stopped for health") };
    },
    () => {},
    () => {},
    async (ms) => {
      pauses.push(ms);
      if (pauses.length >= 3) throw new Error("done");
    },
    { check: async () => "did not answer its health check", everyMs: 15, steadyMs: 30 },
  );
  t.after(() => kept.stop());
  kept.keep();
  await until(() => pauses.length >= 3);
  assert.deepEqual(pauses, [1_000, 2_000, 4_000], "unhealthy restarts back off instead of resetting to 1 s");
});
