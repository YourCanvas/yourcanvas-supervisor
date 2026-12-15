import assert from "node:assert/strict";
import { readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { totalmem } from "node:os";
import { fingerprintOf } from "../src/certificate.ts";
import { agentVmsFor } from "../src/children.ts";
import { homePaths } from "../src/home.ts";
import { Kept, restartPause, type Wait } from "../src/kept.ts";
import { krunMachine } from "../src/krun-machine.ts";
import { publicHalf, readHostKey } from "../src/signing.ts";
import { readOptionalLines, startSupervisor } from "../src/supervisor.ts";
import { events, testConfiguration, testDir, until } from "./support/home.ts";
import { heldPauses } from "./support/pauses.ts";
import { reached, standInMachine } from "./support/stand-in-machine.ts";
import { freePort } from "../krun/test/support.ts";

async function supervised(t: test.TestContext, machineOptions: Parameters<typeof standInMachine>[1] = {}, frontDoor: Record<string, unknown> = {}, restartWait?: Wait, health?: { everyMs: number }) {
  const dir = testDir(t);
  const home = path.join(dir, "home");
  const machine = standInMachine(dir, machineOptions);
  const configuration = testConfiguration(dir, frontDoor);
  const supervisor = await startSupervisor({ home, configuration, machine, restartWait, health });
  t.after(() => supervisor.stop());
  const running = async () => {
    const s = await supervisor.state();
    return s.connectionEngine.state === "running" && s.assistantEngine.state === "running";
  };
  return { dir, home, port: configuration.frontDoor.port, machine, supervisor, running, log: () => readFileSync(homePaths(home).log, "utf8") };
}

test("the engine machine starts first, and the assistant engine once the connection engine answers, told the front door's address so it never takes that port as a model address", async (t) => {
  const { dir, home, port: door, machine, running } = await supervised(t, { lateMs: 400 }, { names: ["pi4.local"] });
  await until(running);
  const [ce, ae] = events(dir).filter((e) => !e.includes("took key list"));
  assert.equal(ce, "connection engine listens");
  const port = readFileSync(path.join(dir, "port-0"), "utf8");
  assert.equal(ae, `assistant engine starts with http://127.0.0.1:${port}; it answered: true; agent VM folder: none; agent VMs: ${agentVmsFor(totalmem())}; front door: https://127.0.0.1:${door}`);
  assert.deepEqual(machine.starts[0]!.request, {
    hosts: [`localhost:${door}`, `127.0.0.1:${door}`, `[::1]:${door}`, `pi4.local:${door}`],
    logins: homePaths(home).logins,
    hostKey: publicHalf(readHostKey(homePaths(home).hostKey)!),
  });
});

test("a machine at a fixed address: the assistant engine starts beside the connection engine, and both keys are on the key list once it answers", async (t) => {
  const port = await freePort();
  const gate = Promise.withResolvers<void>();
  const { dir, running, log } = await supervised(t, { startWhen: gate.promise, port });
  try {
    await until(() => events(dir).some((entry) => entry.startsWith("assistant engine starts")));
  } finally {
    gate.resolve();
  }
  await until(running);
  const [first, second] = events(dir).filter((e) => !e.includes("took key list"));
  assert.match(first!, new RegExp(`^assistant engine starts with http://127\\.0\\.0\\.1:${port}; it answered: false;`), "it started before the connection engine answered");
  assert.equal(second, "connection engine listens");
  await until(() => log().includes("The assistant engine's key is on the connection engine's key list."));
});

test("the assistant engine may run two agent VMs in the whole home on a host with 8 GiB or more, so a message never waits behind a task; one below", () => {
  assert.equal(agentVmsFor(8 * 1024 ** 3), 2, "a Mac with 8 GB");
  assert.equal(agentVmsFor(16 * 1024 ** 3), 2);
  assert.equal(agentVmsFor(3788 * 1024 ** 2), 1, "a home server of 4 GB, such as a Raspberry Pi 4");
});

test("the state names both engines, the engine machine's kind and what the connection engine says of its health", async (t) => {
  const { supervisor, running } = await supervised(t);
  await until(running);
  const state = await supervisor.state();
  assert.equal(state.engineMachine.kind, "stand-in");
  assert.equal(state.supervisor.version, "0.0.0");
  assert.deepEqual(state.connectionEngine.health, { version: "9.9.9", startedAt: (state.connectionEngine.health as { startedAt: string }).startedAt, store: "open" });
  assert.equal(state.connectionEngine.restarts, 0);
  assert.equal(state.connectionEngine.lastExit, null);
  assert.deepEqual(state.assistantEngine.health, { version: "8.8.8", startedAt: 1000 });
});

test("an engine that stops by itself starts again, after a pause that grows while it keeps stopping", async (t) => {
  const pauses = heldPauses();
  const { dir, machine, supervisor, running, log } = await supervised(t, {}, {}, pauses.wait);
  await until(running);
  machine.starts[0]!.child.kill("SIGKILL");
  await until(async () => (await supervisor.state()).connectionEngine.state === "waiting to restart");
  assert.equal((await supervisor.state()).connectionEngine.lastExit, "It was ended by SIGKILL.");
  assert.equal(machine.starts.length, 1, "not started again before its pause ends");
  assert.equal(await pauses.pass(), 1_000);
  assert.equal(await pauses.pass(), 1_000);
  await until(async () => (await supervisor.state()).connectionEngine.restarts === 1 && (await running()));
  machine.starts[1]!.child.kill("SIGKILL");
  assert.equal(await pauses.pass(), 2_000);
  assert.equal(await pauses.pass(), 2_000);
  await until(async () => (await supervisor.state()).connectionEngine.restarts === 2 && (await running()));
  assert.equal(machine.starts.length, 3);
  assert.deepEqual(pauses.asked(), [1_000, 1_000, 2_000, 2_000]);
  await until(() => events(dir).filter((l) => l.startsWith("assistant engine starts")).length === 3);
  assert.match(log(), /The connection engine answers at a new address: the assistant engine starts again with it\./);
  assert.match(log(), /The connection engine stopped: It was ended by SIGKILL\. It starts again in 1 s\./);
  assert.match(log(), /The connection engine stopped: It was ended by SIGKILL\. It starts again in 2 s\./);
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8].map(restartPause), [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]);
});

test("an engine machine that cannot start until the computer changes is not tried again, and the state and the log say why", async (t) => {
  const dir = testDir(t);
  const home = path.join(dir, "home");
  const kvm = path.join(dir, "kvm");
  let starts = 0;
  const lost = krunMachine({ kind: "krun", built: dir, code: dir, data: path.join(dir, "data.img") }, home, { kvm });
  const machine = { kind: "krun", start: (...a: Parameters<typeof lost.start>) => (starts++, lost.start(...a)) };
  const supervisor = await startSupervisor({ home, configuration: testConfiguration(dir), machine, restartWait: () => Promise.reject(new Error("no pause is due")) });
  t.after(() => supervisor.stop());
  const why = `This computer no longer offers virtualisation (${kvm} is gone), so the engine machine cannot start. Turn it back on, then restart your home.`;
  await until(async () => (await supervisor.state()).connectionEngine.lastExit !== null);
  const state = (await supervisor.state()).connectionEngine;
  assert.deepEqual([state.state, state.lastExit, state.restarts, starts], ["stopped", why, 0, 1]);
  assert.match(readFileSync(homePaths(home).log, "utf8"), new RegExp(`The connection engine does not start: ${why.replace(/[.()/]/g, "\\$&")} It is not tried again\\.`));
});

test("an assistant engine still starting when the connection engine moves starts again with the new address", async (t) => {
  const dir = testDir(t);
  writeFileSync(path.join(dir, "assistant-late-ms"), "2000");
  const machine = standInMachine(dir);
  const supervisor = await startSupervisor({ home: path.join(dir, "home"), configuration: testConfiguration(dir), machine });
  t.after(() => supervisor.stop());
  await until(() => events(dir).some((l) => l.startsWith("assistant engine starts")));
  machine.starts[0]!.child.kill("SIGKILL");
  await until(() => events(dir).filter((l) => l.startsWith("assistant engine starts")).length === 2);
  const second = events(dir).filter((l) => l.startsWith("assistant engine starts"))[1]!;
  assert.ok(second.includes(`127.0.0.1:${readFileSync(path.join(dir, "port-1"), "utf8")};`), second);
});

test("a stop during the engine machine's start gives the start up at once", async (t) => {
  const dir = testDir(t);
  const machine = standInMachine(dir, { lateMs: 60_000 });
  const supervisor = await startSupervisor({ home: path.join(dir, "home"), configuration: testConfiguration(dir), machine });
  await until(() => machine.starts.length === 1);
  const before = Date.now();
  await supervisor.stop();
  assert.ok(Date.now() - before < 5_000, "the stop did not wait for the start to end by itself");
  assert.equal(machine.starts[0]!.child.signalCode, "SIGKILL");
  assert.equal((await supervisor.state()).connectionEngine.state, "stopped");
});

test("both engines are asked to stop at once, after the front door; the stop waits for the connection engine, which may take its time", async (t) => {
  const { dir, supervisor, running, log } = await supervised(t, { stopMs: 1500 });
  await until(running);
  const had = events(dir).length;
  const before = Date.now();
  await supervisor.stop();
  assert.ok(Date.now() - before >= 1500, "the supervisor waited for the connection engine to close its browsers");
  const stops = events(dir).slice(had).filter((e) => /asked to stop|closed its browsers/.test(e));
  assert.deepEqual(stops.slice(0, 2).sort(), ["assistant engine asked to stop", "connection engine asked to stop"], stops.join("\n"));
  assert.equal(stops[2], "connection engine closed its browsers");
  const state = await supervisor.state();
  assert.equal(state.connectionEngine.state, "stopped");
  assert.equal(state.assistantEngine.state, "stopped");
  assert.match(log(), /The supervisor has stopped\.\n$/);
});

test("stopping while a key-list update is in flight asks the connection engine to stop once, with no spurious key-list failure", async (t) => {
  const dir = testDir(t);
  writeFileSync(path.join(dir, "assistant-late-ms"), "600");
  const home = path.join(dir, "home");
  const supervisor = await startSupervisor({ home, configuration: testConfiguration(dir), machine: standInMachine(dir, { stopMs: 500 }) });
  t.after(() => supervisor.stop());
  await until(() => reached(dir).some((r) => r.method === "PUT" && r.url === "/host/devices"));
  const port = readFileSync(path.join(dir, "port-0"), "utf8");
  await fetch(`http://127.0.0.1:${port}/stand-in/hold-keys`, { method: "POST" });
  await until(() => reached(dir).filter((r) => r.method === "PUT" && r.url === "/host/devices").length === 2);
  const had = events(dir).length;
  await supervisor.stop();
  const stops = events(dir).slice(had).filter((e) => /asked to stop|closed its browsers/.test(e));
  assert.equal(stops.filter((e) => e === "connection engine asked to stop").length, 1, stops.join("\n"));
  assert.equal(stops.at(-1), "connection engine closed its browsers", stops.join("\n"));
  assert.ok(!readFileSync(homePaths(home).log, "utf8").includes("did not take the key list"), readFileSync(homePaths(home).log, "utf8"));
});

test("a pairing link carries the front door's address, the certificate fingerprint and a new pairing code, and the log never the code", async (t) => {
  const { home, port, supervisor, running, log } = await supervised(t, {}, { names: ["192.168.1.20", "pi4.local"] });
  await until(running);
  const fingerprint = fingerprintOf(readFileSync(homePaths(home).certificate, "utf8"));
  assert.match(fingerprint, /^[0-9a-f]{64}$/);
  const link = await supervisor.pairingLink();
  const code = new RegExp(`^https://192\\.168\\.1\\.20:${port}/#code=([A-Z0-9]{5}(?:-[A-Z0-9]{5}){3})&certificate=${fingerprint}$`).exec(link)?.[1];
  assert.ok(code, link);
  assert.notEqual(new URL(await supervisor.pairingLink()).hash, new URL(link).hash, "a new code each time");
  assert.match(log(), /A pairing link was made\./);
  assert.ok(!log().includes(code));
  assert.equal(statSync(homePaths(home).certificateKey).mode & 0o077, 0);
  assert.equal(statSync(home).mode & 0o777, 0o700);
});

test("the supervisor asks the assistant engine for its key at each start and puts it on the connection engine's key list as assistant-engine", async (t) => {
  const { dir, home, supervisor, running, log } = await supervised(t);
  await until(running);
  await until(() => log().includes("The assistant engine's key is on the connection engine's key list."));
  const keyOf = () => JSON.parse(readFileSync(path.join(dir, "ae", "device-key.json"), "utf8")).privateKey.x;
  assert.match(events(dir).filter((e) => e.includes("took key list")).at(-1)!, /: assistant-engine engine$/);
  const key = keyOf();
  await supervisor.stop();

  const again = await startSupervisor({ home, configuration: testConfiguration(dir), machine: standInMachine(dir) });
  t.after(() => again.stop());
  await until(() => log().split("The assistant engine's key is on the connection engine's key list.").length === 3);
  assert.equal(keyOf(), key, "the assistant engine keeps its key");
});

test("a second supervisor with the same home is refused", async (t) => {
  const { dir, home, running } = await supervised(t);
  await until(running);
  await assert.rejects(
    startSupervisor({ home, configuration: testConfiguration(dir), machine: standInMachine(dir) }),
    /Another supervisor is already running with this home\./,
  );
});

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

test("readOptionalLines returns empty on ENOENT instead of throwing", (t) => {
  const dir = testDir(t);
  const file = path.join(dir, "rotated.log");
  assert.deepEqual(readOptionalLines(file), []);
  writeFileSync(file, "one\ntwo\n");
  assert.deepEqual(readOptionalLines(file), ["one", "two", ""]);
});
