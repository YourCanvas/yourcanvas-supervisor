import { PROTOCOL, PROTOCOL_HEADER } from "@yourcanvas/protocol/signing";
import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, createPrivateKey, X509Certificate } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { ask } from "../../src/control.ts";
import { homePaths } from "../../src/home.ts";
import { newKey, signatureHeaders, type DeviceKey } from "../../src/signing.ts";
import type { SupervisorState } from "../../src/supervisor.ts";
import { AGENT_VM, assistantCode, BUILT, ENGINE_REPO, freePort, testHooks, untilOffered, webmailAccount } from "../../krun/test/support.ts";
import { until } from "../support/home.ts";
import { assertMachinePrepared } from "../support/prepared.ts";

const MAIN = fileURLToPath(new URL("../../src/main.ts", import.meta.url));

const cli = async (...args: string[]) => (await promisify(execFile)(process.execPath, [MAIN, ...args])).stdout.trim();

function run(home: string, dir: string, hooks: string): { child: ChildProcess; exited: Promise<number | null> } {
  const err = path.join(dir, "run.err");
  const child = spawn(process.execPath, [MAIN, "run", "--home", home, "--test-hooks", hooks], { stdio: ["ignore", "ignore", "pipe"] });
  child.stderr!.on("data", (d) => writeFileSync(err, d, { flag: "a" }));
  const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
  return { child, exited };
}

const state = async (home: string) => (await ask(homePaths(home).socket, "state", 5_000))?.answer as SupervisorState | undefined;
const bothRunning = async (home: string) => {
  const s = await state(home);
  return s?.connectionEngine.state === "running" && s.assistantEngine.state === "running";
};

function through(port: number, cert: string, target: string, o: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
  return new Promise<{ status: number; json: any }>((resolve, reject) => {
    const req = https.request({
      host: "127.0.0.1", port, path: target, method: o.method ?? "GET", ca: cert, servername: "localhost",
      headers: { host: `127.0.0.1:${port}`, [PROTOCOL_HEADER]: String(PROTOCOL), ...o.headers },
    }, (res) => {
      let text = "";
      res.on("data", (d) => (text += d));
      res.on("end", () => resolve({ status: res.statusCode!, json: text ? JSON.parse(text) : null }));
    });
    req.on("error", reject);
    req.end(o.body);
  });
}

const signed = async (port: number, cert: string, key: DeviceKey, method: string, target: string, body = "") =>
  through(port, cert, target, { method, body, headers: { ...(await signatureHeaders(key, method, target, body)), ...(body ? { "content-type": "application/json" } : {}) } });

const lines = (file: string) => readFileSync(file, "utf8").split("\n");
const digest = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

test("from an empty home to a paired person's device on the real set-up; a restart keeps the host key, the device list and the engine's home", { timeout: 900_000 }, async (t) => {
  // Short: a Unix socket's path has at most 104 bytes on macOS.
  const dir = mkdtempSync(path.join(os.homedir(), ".cache", "yct-s-"));
  // Removed once every supervisor of the test has stopped (the hooks run in the order they were added).
  let supervisor: ReturnType<typeof run> | undefined;
  t.after(async () => {
    if (supervisor && supervisor.child.exitCode === null && supervisor.child.signalCode === null) supervisor.child.kill("SIGTERM");
    await supervisor?.exited;
    rmSync(dir, { recursive: true, force: true });
  });
  const code = assistantCode(dir);
  await assertMachinePrepared(BUILT, { engine: ENGINE_REPO, code, agentVm: AGENT_VM });
  const home = path.join(dir, "h");
  const paths = homePaths(home);
  const port = await freePort();
  mkdirSync(home, { mode: 0o700 });
  const enginePort = await freePort();
  const hooks = await testHooks(t, dir);
  writeFileSync(paths.configuration, JSON.stringify({
    engineMachine: { kind: "krun", built: BUILT, code: ENGINE_REPO, port: enginePort, cpus: 2, memoryMiB: 2048 },
    connectionEngine: { gallery: hooks.address },
    assistantEngine: { code, agentVm: AGENT_VM },
    frontDoor: { port },
  }));

  supervisor = run(home, dir, hooks.file);
  await until(() => bothRunning(home));
  await until(() => readFileSync(paths.log, "utf8").includes("The assistant engine's key is on the connection engine's key list."));
  const log = readFileSync(paths.log, "utf8");
  assert.match(log, /Test hooks are on: the engine trusts 1 test gallery key\(s\)/);
  assert.doesNotMatch(log, /did not take the key list|could not be had/);
  assert.ok(existsSync(paths.hostKey));
  assert.match(await cli("status", "--home", home), /Connection engine: running .*version \d+\.\d+\.\d+/);

  const link = new URL(await cli("pairing-link", "--home", home));
  const fragment = new URLSearchParams(link.hash.slice(1));
  const cert = readFileSync(paths.certificate, "utf8");
  assert.equal(fragment.get("certificate"), new X509Certificate(cert).fingerprint256.replace(/:/g, "").toLowerCase());
  assert.equal(link.host, `127.0.0.1:${port}`);
  const { privateKey, publicKey } = newKey();
  const paired = await through(port, cert, "/supervisor/pair", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "test device", publicKey, code: fragment.get("code") }),
  });
  assert.equal(paired.status, 201, JSON.stringify(paired.json));
  assert.equal(paired.json.addedBy, "host");
  const person: DeviceKey = { device: paired.json.id, privateKey };

  const reads = async () => {
    const s = await signed(port, cert, person, "GET", "/supervisor/state");
    assert.equal(s.status, 200, JSON.stringify(s.json));
    assert.equal(s.json.engineMachine.kind, "krun");
    assert.equal(s.json.connectionEngine.state, "running");
    assert.equal(s.json.assistantEngine.state, "running");
    assert.match(s.json.connectionEngine.health.version, /^\d+\.\d+\.\d+/);
    assert.match(s.json.assistantEngine.health.version, /^\d+\.\d+\.\d+/);
    const health = await signed(port, cert, person, "POST", "/assistant/health");
    assert.equal(health.status, 200, JSON.stringify(health.json));
    assert.equal(health.json.version, s.json.assistantEngine.health.version);
    const tasks = await signed(port, cert, person, "POST", "/assistant/task.list");
    assert.equal(tasks.status, 200, JSON.stringify(tasks.json));
    assert.deepEqual(tasks.json, { tasks: [] });
    assert.equal((await signed(port, cert, person, "GET", "/accounts")).status, 200);
    assert.equal(await asAssistant("/accounts"), 200, "the assistant engine's key is on the real connection engine's key list");
  };
  const asAssistant = async (target: string) => {
    const { privateKey: jwk } = JSON.parse(readFileSync(path.join(paths.assistantEngineHome, "device-key.json"), "utf8"));
    const key = { device: "assistant-engine", privateKey: createPrivateKey({ key: jwk, format: "jwk" }) };
    return (await fetch(`http://127.0.0.1:${enginePort}${target}`, { headers: await signatureHeaders(key, "GET", target) })).status;
  };
  await reads();
  const devices = await signed(port, cert, person, "GET", "/supervisor/devices");
  assert.deepEqual(devices.json.devices.map((d: { id: string }) => d.id), [person.device]);

  const stopping = Date.now();
  supervisor.child.kill("SIGTERM");
  assert.equal(await supervisor.exited, 0);
  t.diagnostic(`the supervisor stopped in ${Date.now() - stopping} ms`);
  const stopLines = lines(paths.log).filter((l) => /Stopping the|has stopped/.test(l)).map((l) => l.replace(/^\S+ /, ""));
  assert.deepEqual(stopLines.slice(0, 2).sort(), ["Stopping the assistant engine.", "Stopping the connection engine."], "both asked at once");
  assert.deepEqual(stopLines.slice(2, 4).sort(), ["The assistant engine has stopped.", "The connection engine has stopped."]);
  assert.equal(stopLines[4], "The supervisor has stopped.");
  assert.match(readFileSync(path.join(home, "engine-machine", "console.log"), "utf8"), /engine machine: stopped/);
  await assert.rejects(cli("status", "--home", home), /The supervisor is not running/);

  const key = digest(paths.hostKey);
  supervisor = run(home, dir, hooks.file);
  await until(() => bothRunning(home));
  await reads();
  assert.equal(digest(paths.hostKey), key, "the supervisor kept its host key");

  await assert.rejects(cli("pairing-link", "--home", home), /A device is already paired with this host, so a new device pairs only with a code from a paired device/);
  const given = await signed(port, cert, person, "POST", "/supervisor/devices/code");
  assert.equal(given.status, 200, JSON.stringify(given.json));
  const second = newKey();
  const added = await through(port, cert, "/supervisor/pair", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "second device", publicKey: second.publicKey, code: given.json.code }),
  });
  assert.deepEqual([added.status, added.json.addedBy], [201, person.device]);
  await untilOffered({ json: async (method, target) => (await signed(port, cert, person, method, target)).json });
  assert.equal((await signed(port, cert, person, "POST", "/packages", JSON.stringify({ source: "webmail" }))).status, 201);
  const account = await webmailAccount(`http://127.0.0.1:${enginePort}`, { ...person, publicKey }, hooks.users[0]!);

  const reset = await ask(paths.socket, "reset-pairing", 60_000, { confirm: "reset pairing" });
  assert.equal(reset?.ok, true, reset?.error ?? "");
  assert.match(String(reset!.answer), /^Pairing was reset: 2 devices were revoked/);
  await until(() => lines(paths.log).filter((l) => l.endsWith("The connection engine runs.")).length === 3);
  await until(() => bothRunning(home));
  const revokedAt = (id: string) => Date.parse(JSON.parse(readFileSync(paths.devices, "utf8")).devices.find((d: { id: string }) => d.id === id).revokedAt);
  const toEngine = await signed(port, cert, person, "GET", "/accounts");
  assert.equal(toEngine.status, 401);
  assert.deepEqual(toEngine.json, { code: "device revoked", at: revokedAt(person.device) }, "the front door says why, for the connection engine too");
  const toSupervisor = await signed(port, cert, { device: added.json.id, privateKey: second.privateKey }, "GET", "/supervisor/state");
  assert.equal(toSupervisor.status, 401);
  assert.deepEqual(toSupervisor.json, { code: "device revoked", at: revokedAt(added.json.id) }, "the supervisor says the same");
  const fresh = new URL(await cli("pairing-link", "--home", home));
  const third = newKey();
  const repaired = await through(port, cert, "/supervisor/pair", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "test device again", publicKey: third.publicKey, code: new URLSearchParams(fresh.hash.slice(1)).get("code") }),
  });
  assert.equal(repaired.status, 201, JSON.stringify(repaired.json));
  const again = { device: repaired.json.id, privateKey: third.privateKey };
  const accounts = await signed(port, cert, again, "GET", "/accounts");
  assert.deepEqual(accounts.json.map((a: { id: string }) => a.id), [account], "the data stayed");
  const listed = (await signed(port, cert, again, "GET", "/supervisor/devices")).json.devices as Array<{ id: string; revokedBy: string | null }>;
  assert.deepEqual([person.device, added.json.id].map((id) => listed.find((d) => d.id === id)?.revokedBy), ["pairing reset", "pairing reset"], "the devices of before are still listed, revoked");
  assert.equal(await asAssistant("/accounts"), 200, "the assistant engine's key is on the new engine's key list");
  await assert.rejects(cli("pairing-link", "--home", home), /A device is already paired with this host/);
  supervisor.child.kill("SIGTERM");
  assert.equal(await supervisor.exited, 0);
});
