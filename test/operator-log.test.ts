import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, writeFileSync, writeSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { assistantSocket } from "@yourcanvas/protocol/socket-folder";
import { freePort } from "../krun/test/support.ts";
import { startAssistantEngine } from "../src/children.ts";
import { homePaths, prepareHome } from "../src/home.ts";
import { cappedWriter, MAX_BYTES, rotateLog, trimInPlace } from "../src/operator-log.ts";
import { STAND_IN_ASSISTANT, testDir, until } from "./support/home.ts";

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));

test("cappedWriter rotates on open and live during writes, keeping file and .1 within the cap at mode 0600", (t) => {
  const dir = testDir(t);
  const file = path.join(dir, "out.log");
  writeFileSync(file, "0".repeat(350));
  const write = cappedWriter(file, 100);
  assert.equal(existsSync(file), false, "oversized file rotated before first write");
  assert.equal(statSync(`${file}.1`).size, 100, "oversized backup trimmed to cap");
  assert.equal(statSync(`${file}.1`).mode & 0o777, 0o600);

  const mid = path.join(dir, "mid.log");
  writeFileSync(mid, `${"m".repeat(140)}0123456789`);
  assert.equal(rotateLog(mid, 100), true);
  assert.equal(existsSync(mid), false);
  assert.equal(statSync(`${mid}.1`).size, 100, "file between cap and 2x cap also trimmed to cap");
  assert.ok(readFileSync(`${mid}.1`, "utf8").endsWith("0123456789"));

  for (let i = 0; i < 10; i++) write(`${String(i).padStart(2, "0")}-${"a".repeat(37)}\n`);
  assert.ok(statSync(file).size <= 100, `active size ${statSync(file).size}`);
  assert.ok(statSync(`${file}.1`).size <= 100, `backup size ${statSync(`${file}.1`).size}`);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.match(readFileSync(file, "utf8"), /09-/);

  write("x".repeat(250));
  assert.equal(statSync(file).size, 100, "a single chunk larger than the cap keeps only its tail");
});

test("trimInPlace leaves small files alone and copy-truncates oversized O_APPEND files so writers resume at offset 0", (t) => {
  const dir = testDir(t);
  const file = path.join(dir, "live.log");
  writeFileSync(file, "small\n");
  assert.equal(trimInPlace(file, 100), false);
  assert.equal(existsSync(`${file}.1`), false);

  const fd = openSync(file, "a", 0o600);
  t.after(() => closeSync(fd));
  writeSync(fd, `${"a".repeat(120)}TAIL-END\n`);
  assert.equal(trimInPlace(file, 50), true);
  assert.equal(statSync(file).size, 0);
  assert.equal(statSync(`${file}.1`).size, 50);
  assert.equal(statSync(`${file}.1`).mode & 0o777, 0o600);
  assert.ok(readFileSync(`${file}.1`, "utf8").endsWith("TAIL-END\n"));

  writeSync(fd, "after-trim\n");
  assert.equal(readFileSync(file, "utf8"), "after-trim\n", "O_APPEND resumes at 0 with no sparse hole");
  assert.equal(rotateLog(path.join(dir, "missing.log"), 50), false);
});

test("run with non-TTY stderr does not duplicate supervisor.log into supervisor.out and trims an oversized supervisor.out at start", async (t) => {
  const dir = testDir(t);
  const home = path.join(dir, "home");
  prepareHome(home);
  const paths = homePaths(home);
  const out = path.join(home, "supervisor.out");
  writeFileSync(out, "old-noise\n".repeat(Math.ceil((MAX_BYTES + 4096) / 10)));
  writeFileSync(paths.configuration, JSON.stringify({
    engineMachine: { kind: "krun", built: path.join(dir, "no-machine"), port: await freePort() },
    connectionEngine: { gallery: "https://127.0.0.1:1/gallery/" },
    assistantEngine: { code: STAND_IN_ASSISTANT },
    frontDoor: { port: await freePort(), network: false },
  }));
  const fd = openSync(out, "a", 0o600);
  const child = spawn(process.execPath, [MAIN, "run", "--home", home], { stdio: ["ignore", fd, fd] });
  closeSync(fd);
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await exited;
  });
  await until(() => existsSync(`${out}.1`) && existsSync(paths.log) && readFileSync(paths.log, "utf8").includes("The front door listens"));
  assert.equal(statSync(`${out}.1`).size, MAX_BYTES, "oversized supervisor.out moved to .1 at cap");
  assert.ok(statSync(out).size < 4096, `supervisor.out stayed small (${statSync(out).size} bytes)`);
  assert.ok(!readFileSync(out, "utf8").includes("The front door listens"), "supervisor.log lines are not duplicated to supervisor.out");
});

test("assistant-engine.out rotates live while the assistant engine runs without restarting", async (t) => {
  const dir = testDir(t);
  const code = path.join(dir, "noisy-ae");
  const aeHome = path.join(dir, "ae-home");
  const socket = assistantSocket(aeHome);
  mkdirSync(path.join(code, "src"), { recursive: true });
  writeFileSync(path.join(code, "src", "main.ts"), `
import { mkdirSync, rmSync } from "node:fs";
import net from "node:net";
import path from "node:path";
const socket = ${JSON.stringify(socket)};
mkdirSync(path.dirname(socket), { recursive: true, mode: 0o700 });
rmSync(socket, { force: true });
const server = net.createServer((c) => {
  c.on("data", () => {
    process.stdout.write("stdout-" + "x".repeat(60) + "\\n");
    process.stderr.write("stderr-" + "y".repeat(60) + "\\n");
    c.end(JSON.stringify({ ok: true, data: { version: "1" } }) + "\\n");
  });
});
server.listen(socket);
for (let i = 0; i < 8; i++) process.stdout.write("line-" + i + "-" + "z".repeat(45) + "\\n");
process.on("SIGTERM", () => server.close(() => process.exit(0)));
`);
  const output = path.join(dir, "assistant-engine.out");
  const started = await startAssistantEngine({
    code, home: aeHome, agentVm: null, connectionEngine: "http://127.0.0.1:1", frontDoor: "https://127.0.0.1:1",
    output, maxOutputBytes: 200,
  }, new AbortController().signal);
  t.after(() => started.stop());
  await until(() => existsSync(`${output}.1`) && existsSync(output));
  assert.ok(statSync(output).size <= 200, `active size ${statSync(output).size}`);
  assert.ok(statSync(`${output}.1`).size <= 200, `backup size ${statSync(`${output}.1`).size}`);
});
