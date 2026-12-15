import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { HOME_APP_EXECUTABLE, HOME_APP_ID, HOME_APP_NAME } from "../src/server-package.ts";
import { RESTART_EXIT } from "../src/service.ts";
import { testDir } from "./support/home.ts";

const BUILD = fileURLToPath(new URL("../mac/build.sh", import.meta.url));
const mac = process.platform === "darwin";

function buildLauncher(dir: string, env: NodeJS.ProcessEnv = process.env): { app: string; bin: string } {
  execFileSync("sh", [BUILD, dir], { stdio: "pipe", env });
  const app = path.join(dir, HOME_APP_NAME);
  return { app, bin: path.join(app, "Contents", "MacOS", HOME_APP_EXECUTABLE) };
}

test("mac/build.sh builds a signed home app bundle with its own UUID and Local Network description", { skip: !mac }, (t) => {
  const { app, bin } = buildLauncher(testDir(t));
  assert.ok(existsSync(bin));
  const plist = readFileSync(path.join(app, "Contents", "Info.plist"), "utf8");
  for (const snippet of [
    `<key>CFBundleIdentifier</key><string>${HOME_APP_ID}</string>`,
    "<key>CFBundleName</key><string>Your Canvas</string>",
    "<key>CFBundleDisplayName</key><string>Your Canvas</string>",
    `<key>CFBundleExecutable</key><string>${HOME_APP_EXECUTABLE}</string>`,
    "<key>LSUIElement</key><true/>",
    "<key>NSLocalNetworkUsageDescription</key><string>So Your Canvas can reach devices and services on your local network.</string>",
  ]) assert.ok(plist.includes(snippet), snippet);
  execFileSync("codesign", ["--verify", "--deep", "--strict", app], { stdio: "pipe" });
  const uuidOf = (file: string) => /\buuid ([0-9A-F-]{36})/.exec(execFileSync("otool", ["-l", file], { encoding: "utf8" }))?.[1];
  const own = uuidOf(bin);
  assert.ok(own, "launcher has an LC_UUID");
  assert.notEqual(own, uuidOf(process.execPath), "launcher UUID is distinct from node");
});

test("mac/build.sh keeps the launcher's UUID across toolchains, so the Local Network grant survives updates", { skip: !mac }, (t) => {
  const uuidOf = (file: string) => /\buuid ([0-9A-F-]{36})/.exec(execFileSync("otool", ["-l", file], { encoding: "utf8" }))?.[1];
  const a = buildLauncher(path.join(testDir(t), "a"));
  const b = buildLauncher(path.join(testDir(t), "b"), { ...process.env, YC_HOME_CC: "clang -O1 -g" });
  assert.notDeepEqual(readFileSync(a.bin), readFileSync(b.bin), "the two toolchains build different code");
  assert.equal(uuidOf(b.bin), uuidOf(a.bin));
});

test("yourcanvas-home forwards exit codes, signals and clean SIGTERM shutdown to its child", { skip: !mac }, async (t) => {
  const dir = testDir(t);
  const { bin } = buildLauncher(dir);

  const noArgs = spawnSync(bin, [], { encoding: "utf8" });
  assert.equal(noArgs.status, 2);
  assert.match(noArgs.stderr, /^usage: yourcanvas-home /);

  const missing = spawnSync(bin, [path.join(dir, "no-such-program")], { encoding: "utf8" });
  assert.equal(missing.status, 127);

  assert.equal(spawnSync(bin, [process.execPath, "-e", "process.exit(0)"]).status, 0);
  assert.equal(spawnSync(bin, [process.execPath, "-e", `process.exit(${RESTART_EXIT})`]).status, RESTART_EXIT);

  const killed = spawnSync(bin, [process.execPath, "-e", "process.kill(process.pid, 'SIGABRT')"]);
  assert.equal(killed.status, null);
  assert.equal(killed.signal, "SIGABRT");

  const ready = path.join(dir, "ready");
  const script = path.join(dir, "trap.mjs");
  writeFileSync(script, `
    import { writeFileSync } from "node:fs";
    process.on("SIGTERM", () => {
      writeFileSync(${JSON.stringify(path.join(dir, "got-term"))}, "yes");
      process.exit(0);
    });
    writeFileSync(${JSON.stringify(ready)}, String(process.pid));
    setInterval(() => {}, 1000);
  `);
  const child = spawn(bin, [process.execPath, script], { stdio: "pipe" });
  const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    child.once("exit", (code, signal) => resolve({ code, signal })));
  const deadline = Date.now() + 5_000;
  while (!existsSync(ready) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  assert.ok(existsSync(ready), "child started and installed SIGTERM handler");
  child.kill("SIGTERM");
  const ended = await done;
  assert.deepEqual(ended, { code: 0, signal: null });
  assert.equal(readFileSync(path.join(dir, "got-term"), "utf8"), "yes");

  const early = spawn(bin, [process.execPath, "-e", "setInterval(() => {}, 1000)"], { stdio: "pipe" });
  const earlyDone = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    early.once("exit", (code, signal) => resolve({ code, signal })));
  early.kill("SIGTERM");
  const earlyEnded = await earlyDone;
  assert.ok(earlyEnded.signal === "SIGTERM" || earlyEnded.code !== 0, `immediate SIGTERM stops launcher and child: ${JSON.stringify(earlyEnded)}`);
});
