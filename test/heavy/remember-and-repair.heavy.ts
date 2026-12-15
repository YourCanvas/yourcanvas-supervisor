import { PROTOCOL, PROTOCOL_HEADER } from "@yourcanvas/protocol/signing";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ask } from "../../src/control.ts";
import { readEncryption } from "../../src/encryption.ts";
import { homePaths } from "../../src/home.ts";
import { newKey, signatureHeaders, type DeviceKey } from "../../src/signing.ts";
import type { SupervisorState } from "../../src/supervisor.ts";
import { AGENT_VM, assistantCode, BUILT, ENGINE_REPO, freePort, holdsAny, testHooks, untilOffered, webmailAccount } from "../../krun/test/support.ts";
import { until } from "../support/home.ts";
import { assertMachinePrepared } from "../support/prepared.ts";

const MAIN = fileURLToPath(new URL("../../src/main.ts", import.meta.url));
const PASSWORD = `heavy horse ${randomBytes(6).toString("hex")}`;

function run(home: string, hooks: string): { child: ChildProcess; exited: Promise<number | null> } {
  const child = spawn(process.execPath, [MAIN, "run", "--home", home, "--test-hooks", hooks], { stdio: ["ignore", "ignore", "ignore"] });
  return { child, exited: new Promise((resolve) => child.once("exit", (code) => resolve(code))) };
}

const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

function erase(home: string): Promise<{ output: string; code: number | null }> {
  return new Promise((resolve) => {
    const command = [process.execPath, MAIN, "erase", "--home", home];
    // A terminal for erase's question: BSD script takes the command as its arguments, util-linux's as one -c string.
    const line = process.platform === "darwin" ? 'cat | script -q /dev/null "$@"'
      : `cat | script -q -e -c ${quote(command.map(quote).join(" "))} /dev/null`;
    const child = spawn("sh", ["-c", line, "sh", ...command], { stdio: ["pipe", "pipe", "pipe"] });
    let output = "";
    const read = (d: Buffer) => {
      output += d;
      if (output.includes("to go on")) child.stdin.end("erase everything\r");
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    child.once("exit", (code) => resolve({ output: output.replaceAll("\r", ""), code }));
  });
}

async function holdingAny(dir: string, texts: string[]): Promise<string[]> {
  const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name));
  const holding: string[] = [];
  for (const file of files) if (await holdsAny(file, texts)) holding.push(file);
  return holding;
}

test("a remembering device unlocks the real set-up after a restart, a revoked one does not; pairing again on a locked host keeps the data; erase leaves an empty engine", { timeout: 900_000 }, async (t) => {
  // Short: a Unix socket's path has at most 104 bytes on macOS.
  const dir = mkdtempSync(path.join(os.homedir(), ".cache", "yct-r-"));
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
  const hooks = await testHooks(t, dir);
  const enginePort = await freePort();
  writeFileSync(paths.configuration, JSON.stringify({
    engineMachine: { kind: "krun", built: BUILT, code: ENGINE_REPO, port: enginePort, cpus: 2, memoryMiB: 2048 },
    connectionEngine: { gallery: hooks.address },
    assistantEngine: { code, agentVm: AGENT_VM },
    frontDoor: { port },
  }));
  const cert = () => readFileSync(paths.certificate, "utf8");
  const state = async () => (await ask(paths.socket, "state", 5_000))?.answer as SupervisorState | undefined;
  const bothRunning = async () => {
    const s = await state();
    return s?.connectionEngine.state === "running" && s.assistantEngine.state === "running";
  };
  const through = (target: string, o: { method?: string; headers?: Record<string, string>; body?: string } = {}) =>
    new Promise<{ status: number; json: any }>((resolve, reject) => {
      const req = https.request({
        host: "127.0.0.1", port, path: target, method: o.method ?? "GET", ca: cert(), servername: "localhost",
        headers: { host: `127.0.0.1:${port}`, [PROTOCOL_HEADER]: String(PROTOCOL), ...o.headers },
      }, (res) => {
        let text = "";
        res.on("data", (d) => (text += d));
        res.on("end", () => resolve({ status: res.statusCode!, json: text ? JSON.parse(text) : null }));
      });
      req.on("error", reject);
      req.end(o.body);
    });
  const signed = async (key: DeviceKey, method: string, target: string, input?: unknown) => {
    const body = input === undefined ? "" : JSON.stringify(input);
    return through(target, { method, body, headers: { ...(await signatureHeaders(key, method, target, body)), ...(body ? { "content-type": "application/json" } : {}) } });
  };
  const pair = async (name: string, code: string): Promise<DeviceKey & { publicKey: string }> => {
    const { privateKey, publicKey } = newKey();
    const paired = await through("/supervisor/pair", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, publicKey, code }) });
    assert.equal(paired.status, 201, JSON.stringify(paired.json));
    return { device: paired.json.id, privateKey, publicKey };
  };
  const firstLink = async () => new URLSearchParams(new URL(String((await ask(paths.socket, "pairing-link", 30_000))!.answer)).hash.slice(1)).get("code")!;
  const start = async () => {
    supervisor = run(home, hooks.file);
    await until(async () => (await state()) !== undefined);
  };
  const stop = async () => {
    supervisor!.child.kill("SIGTERM");
    assert.equal(await supervisor!.exited, 0);
  };

  await start();
  await until(bothRunning);
  await until(() => readFileSync(paths.log, "utf8").includes("The assistant engine's key is on the connection engine's key list."));
  const mac = await pair("mac", await firstLink());
  const given = await signed(mac, "POST", "/supervisor/devices/code");
  assert.equal(given.status, 200, JSON.stringify(given.json));
  const phone = await pair("phone", given.json.code);
  await untilOffered({ json: async (method, target) => (await signed(mac, method, target)).json });
  assert.equal((await signed(mac, "POST", "/packages", { source: "webmail" })).status, 201);
  const accounts = [await webmailAccount(`http://127.0.0.1:${enginePort}`, mac, hooks.users[0]!)];
  assert.equal((await ask(paths.socket, "this-machine", 10_000, { device: mac.device }))?.ok, true);

  const on = (await ask(paths.socket, "encrypt-on", 30_000, { password: PASSWORD }))!;
  const { phrase, ask: two } = on.answer as { phrase: string[]; ask: [number, number] };
  assert.equal((await ask(paths.socket, "encrypt-on-confirm", 120_000, { words: two.map((n) => phrase[n - 1]) }))?.ok, true);
  await until(bothRunning);
  const macSecret: string = (await signed(mac, "POST", "/supervisor/encryption/remember", { password: PASSWORD })).json.secret;
  const phoneSecret: string = (await signed(phone, "POST", "/supervisor/encryption/remember", { password: PASSWORD })).json.secret;
  assert.deepEqual((await signed(mac, "GET", "/supervisor/state")).json.remembered, [mac.device, phone.device]);
  assert.equal((await signed(mac, "GET", "/supervisor/state")).json.thisMachine, true);
  assert.equal((await signed(phone, "GET", "/supervisor/state")).json.thisMachine, false);

  const revoked = await signed(mac, "DELETE", `/supervisor/devices/${phone.device}`);
  assert.equal(revoked.status, 200, JSON.stringify(revoked.json));
  assert.deepEqual(readEncryption(home)!.rememberers.map((r) => r.device), [mac.device]);

  await stop();
  await start();
  assert.equal((await state())!.lock, "locked");
  const phoneTries = await signed(phone, "POST", "/supervisor/unlock", { secret: phoneSecret });
  assert.equal(phoneTries.status, 401, JSON.stringify(phoneTries.json));
  assert.equal((await state())!.lock, "locked");
  const opened = await signed(mac, "POST", "/supervisor/unlock", { secret: macSecret });
  assert.equal(opened.status, 200, JSON.stringify(opened.json));
  await until(bothRunning);
  assert.deepEqual((await signed(mac, "GET", "/accounts")).json.map((a: { id: string }) => a.id), accounts);
  assert.match(readFileSync(paths.log, "utf8"), new RegExp(`The host was unlocked from the device ${mac.device}, with the password it remembers\\.`));

  await stop();
  await start();
  assert.equal((await state())!.lock, "locked");
  const runs = () => readFileSync(paths.log, "utf8").split("The connection engine runs.").length;
  const reset = await ask(paths.socket, "reset-pairing", 300_000, { confirm: "reset pairing", secret: PASSWORD });
  assert.equal(reset?.ok, true, reset?.error ?? "");
  assert.deepEqual(readEncryption(home)!.rememberers, []);
  const before = runs();
  await until(() => runs() > before);
  await until(bothRunning);
  const tablet = await pair("tablet", await firstLink());
  assert.deepEqual((await signed(tablet, "GET", "/accounts")).json.map((a: { id: string }) => a.id), accounts, "the data stayed");
  const listed = (await signed(tablet, "GET", "/supervisor/devices")).json.devices as Array<{ id: string; revokedBy: string | null }>;
  assert.deepEqual([mac.device, phone.device].map((id) => listed.find((d) => d.id === id)?.revokedBy), ["pairing reset", mac.device], "the devices of before are still listed, revoked, with who did it");
  assert.equal((await signed(mac, "GET", "/supervisor/state")).status, 401);

  await stop();
  await start();
  assert.equal((await signed(mac, "POST", "/supervisor/unlock", { secret: macSecret })).status, 401);
  assert.equal((await state())!.lock, "locked");
  await stop();
  assert.deepEqual(await holdingAny(dir, [PASSWORD, macSecret, phoneSecret, phrase.join(" ")]), [], "the password and the secrets are in no file");

  const erased = await erase(home);
  assert.equal(erased.code, 0, erased.output);
  await start();
  await until(bothRunning);
  assert.equal((await state())!.lock, "off");
  const fresh = await pair("fresh", await firstLink());
  assert.deepEqual((await signed(fresh, "GET", "/accounts")).json, [], "nothing of before");
  const after = (await signed(fresh, "GET", "/supervisor/devices")).json.devices as Array<{ id: string }>;
  assert.ok(!after.some((d) => [mac.device, phone.device, tablet.device].includes(d.id)), "no device of before");
  await stop();
});
