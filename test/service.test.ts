import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { defaultHome } from "../src/home.ts";
import { HOME_APP_EXECUTABLE, HOME_APP_ID, HOME_APP_NAME, homeApp, serverPackage } from "../src/server-package.ts";
import { jobNames, LSREGISTER, serviceManager, type Runner } from "../src/service.ts";
import { currentRelease, takeOver } from "../src/update.ts";
import { testDir } from "./support/home.ts";
import { KEYS, writeSignedList } from "./support/release.ts";

function recorder(loaded = false, lingers = 0) {
  const calls: string[] = [];
  let left = 0;
  const run: Runner = async (command, args) => {
    calls.push([command, ...args].join(" "));
    if (command !== "launchctl") return { code: 0, stdout: "", stderr: "" };
    if (args[0] === "print") {
      const found = loaded || left > 0;
      if (left > 0) left -= 1;
      return { code: found ? 0 : 113, stdout: "", stderr: "" };
    }
    if (args[0] === "bootout") [loaded, left] = [false, lingers];
    if (args[0] === "bootstrap") {
      if (left > 0) return { code: 5, stdout: "", stderr: "Bootstrap failed: 5: Input/output error\n" };
      loaded = true;
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  return { calls, run };
}

const job = (dir: string, run: Runner, platform: NodeJS.Platform = "darwin") => ({
  home: defaultHome(platform), run, dir, uid: 501,
  pathVariable: "/opt/homebrew/bin:/usr/bin:/bin", node: "/opt/homebrew/bin/node", main: "/code/yourcanvas-supervisor/src/main.ts",
});

test("on a Mac the job is a launchd user agent that runs the supervisor, keeps it going and gives it time to stop", async (t) => {
  const dir = testDir(t);
  const { calls, run } = recorder();
  const jobs = serviceManager("darwin", job(dir, run));
  assert.equal(jobs.kind, "launchd");
  assert.equal(existsSync(jobs.file), false);
  await assert.rejects(jobs.start(), /The supervisor is not installed\. Run: install/);
  assert.match(await jobs.install(), /Installed the launchd user agent ai\.yourcanvas\.supervisor/);
  const plist = readFileSync(path.join(dir, "ai.yourcanvas.supervisor.plist"), "utf8");
  for (const line of [
    "<string>/opt/homebrew/bin/node</string>", "<string>/code/yourcanvas-supervisor/src/main.ts</string>", "<string>run</string>",
    "<string>--home</string>", `<string>${defaultHome("darwin")}</string>`, "<key>Label</key>\n  <string>ai.yourcanvas.supervisor</string>",
    "<key>PATH</key>\n    <string>/opt/homebrew/bin:/usr/bin:/bin</string>", "<key>RunAtLoad</key>\n  <true/>",
    "<key>SuccessfulExit</key>\n    <false/>", "<key>ExitTimeOut</key>\n  <integer>150</integer>",
  ]) assert.ok(plist.includes(line), line);
  assert.deepEqual(calls, ["launchctl print gui/501/ai.yourcanvas.supervisor", `launchctl bootstrap gui/501 ${jobs.file}`]);
});

test("on a Mac, start, stop and uninstall go through launchctl, and the job's file goes at uninstall", async (t) => {
  const dir = testDir(t);
  const { calls, run } = recorder(true);
  const jobs = serviceManager("darwin", job(dir, run));
  await jobs.install();
  calls.length = 0;
  await jobs.start();
  await jobs.stop();
  await jobs.start();
  await jobs.uninstall();
  const print = "launchctl print gui/501/ai.yourcanvas.supervisor";
  assert.deepEqual(calls, [
    print, "launchctl kickstart gui/501/ai.yourcanvas.supervisor",
    print, "launchctl bootout gui/501/ai.yourcanvas.supervisor", print,
    print, `launchctl bootstrap gui/501 ${jobs.file}`,
    print, "launchctl bootout gui/501/ai.yourcanvas.supervisor", print,
  ]);
  assert.equal(existsSync(jobs.file), false);
});

test("on Linux the job is a systemd user service that stops the supervisor alone first and gives it time", async (t) => {
  const dir = testDir(t);
  const { calls, run } = recorder();
  const lingerDir = testDir(t);
  const jobs = serviceManager("linux", { ...job(dir, run, "linux"), lingerDir, user: "anna" });
  assert.equal(jobs.kind, "systemd");
  assert.match(await jobs.install(), /loginctl enable-linger/);
  writeFileSync(path.join(lingerDir, "anna"), "");
  const lingering = serviceManager("linux", { ...job(dir, run, "linux"), lingerDir, user: "anna" });
  const said = await lingering.install();
  assert.ok(!said.includes("loginctl enable-linger"), `already lingering: ${said}`);
  rmSync(path.join(lingerDir, "anna"));
  calls.length = 0;
  assert.match(await jobs.install(), /loginctl enable-linger/);
  assert.equal(readFileSync(path.join(dir, "yourcanvas-supervisor.service"), "utf8"), `[Unit]
Description=Your Canvas supervisor: both engines and the front door

[Service]
ExecStart="/opt/homebrew/bin/node" "/code/yourcanvas-supervisor/src/main.ts" "run" "--home" "${defaultHome("linux")}"
Environment="PATH=/opt/homebrew/bin:/usr/bin:/bin"
Restart=on-failure
RestartSec=5
KillMode=mixed
TimeoutStopSec=150

[Install]
WantedBy=default.target
`);
  await jobs.start();
  await jobs.stop();
  await jobs.uninstall();
  assert.deepEqual(calls, [
    "systemctl --user daemon-reload", "systemctl --user enable --now yourcanvas-supervisor.service",
    "systemctl --user start yourcanvas-supervisor.service", "systemctl --user stop yourcanvas-supervisor.service",
    "systemctl --user disable --now yourcanvas-supervisor.service", "systemctl --user daemon-reload",
  ]);
  assert.equal(existsSync(jobs.file), false);
});

test("on Linux the job's file is where the systemd user manager reads it, whatever XDG_CONFIG_HOME the shell has", () => {
  const before = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = "/elsewhere/config";
  try {
    const jobs = serviceManager("linux", { home: defaultHome("linux"), run: recorder().run });
    assert.equal(jobs.file, path.join(os.homedir(), ".config", "systemd", "user", "yourcanvas-supervisor.service"));
  } finally {
    if (before === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = before;
  }
});

test("a home of its own has a job of its own: installing it never replaces the default home's job, on a Mac or on Linux", async (t) => {
  const other = "/Users/anna/yc-try";
  const { label, unit } = jobNames(other, "darwin");
  assert.match(label, /^ai\.yourcanvas\.supervisor\.[0-9a-f]{16}$/);
  assert.match(unit, /^yourcanvas-supervisor-[0-9a-f]{16}\.service$/);
  assert.equal(label.slice(-16), unit.slice(-24, -8), "one hash of the home");
  assert.deepEqual(jobNames(`${other}/`, "darwin"), { label, unit }, "the same home however it is written");
  assert.deepEqual(jobNames(defaultHome("darwin"), "darwin"), { label: "ai.yourcanvas.supervisor", unit: "yourcanvas-supervisor.service" });
  const dir = testDir(t);
  const { calls, run } = recorder();
  const jobs = serviceManager("darwin", { ...job(dir, run), home: other });
  assert.equal(jobs.name, label);
  assert.match(await jobs.install(), new RegExp(`Installed the launchd user agent ${label.replace(/\./g, "\\.")}:`));
  assert.equal(jobs.file, path.join(dir, `${label}.plist`));
  assert.ok(readFileSync(jobs.file, "utf8").includes(`<key>Label</key>\n  <string>${label}</string>`));
  assert.deepEqual(calls, [`launchctl print gui/501/${label}`, `launchctl bootstrap gui/501 ${jobs.file}`], "the default home's job is never booted out");
  const linux = serviceManager("linux", { ...job(dir, recorder().run, "linux"), home: other });
  assert.equal(linux.name, jobNames(other, "linux").unit);
  assert.equal(linux.file, path.join(dir, jobNames(other, "linux").unit));
});

test("install over a running job on a Mac waits until launchctl no longer finds it before bootstrapping, within a time limit", async (t) => {
  const service = "gui/501/ai.yourcanvas.supervisor";
  const { calls, run } = recorder(true, 3);
  const jobs = serviceManager("darwin", job(testDir(t), run));
  await jobs.install();
  assert.deepEqual(calls, [
    `launchctl print ${service}`, `launchctl bootout ${service}`,
    `launchctl print ${service}`, `launchctl print ${service}`, `launchctl print ${service}`, `launchctl print ${service}`,
    `launchctl bootstrap gui/501 ${jobs.file}`,
  ]);
  const stuck = recorder(true, Number.POSITIVE_INFINITY);
  const started = Date.now();
  await assert.rejects(serviceManager("darwin", { ...job(testDir(t), stuck.run), goneWithinMs: 300 }).install(), /^Error: launchctl bootout gui\/501\/ai\.yourcanvas\.supervisor returned, but the job was still there after /);
  assert.ok(Date.now() - started < 2000);
  assert.ok(!stuck.calls.some((call) => call.includes("bootstrap")), stuck.calls.join("\n"));
});

test("a failing service manager command is refused with its own words", async (t) => {
  const run: Runner = async () => ({ code: 5, stdout: "", stderr: "Bootstrap failed: 5: Input/output error\n" });
  await assert.rejects(serviceManager("darwin", job(testDir(t), run)).install(), /^Error: launchctl bootstrap gui\/501 \S+ failed: Bootstrap failed: 5: Input\/output error$/);
});

test("a job started from a checkout runs `/usr/bin/env node` with its saved PATH, so a Node update that removes a versioned folder on it does not break the job", async (t) => {
  const dir = testDir(t);
  const versioned = path.join(dir, "js_runtime", "node", "26.13.1", "bin");
  mkdirSync(versioned, { recursive: true });
  writeFileSync(path.join(versioned, "node"), "#!/bin/sh\n", { mode: 0o755 });
  const { run } = recorder();
  const pathVariable = `${versioned}:/usr/bin:/bin`;
  const parts = { home: "/Users/anna/Library/Application Support/yourcanvas-supervisor", run, uid: 501, pathVariable, main: "/code/src/main.ts" };
  const launchd = serviceManager("darwin", { ...parts, dir: path.join(dir, "agents") });
  await launchd.install();
  const plist = readFileSync(launchd.file, "utf8");
  assert.ok(plist.includes("<array>\n    <string>/usr/bin/env</string>\n    <string>node</string>\n    <string>/code/src/main.ts</string>"), plist);
  assert.ok(plist.includes(`<key>PATH</key>\n    <string>${pathVariable}</string>`), plist);
  assert.ok(!plist.includes(path.join(versioned, "node")), plist);
  const systemd = serviceManager("linux", { ...parts, dir: path.join(dir, "units") });
  assert.match(systemd.content, /^ExecStart="\/usr\/bin\/env" "node" "\/code\/src\/main\.ts" "run"/m);
  const bare = serviceManager("darwin", { home: "/h", run, dir: path.join(dir, "agents2"), uid: 501, pathVariable: path.join(dir, "empty"), main: "/code/src/main.ts" });
  assert.ok(bare.content.includes(`<array>\n    <string>${process.execPath}</string>\n    <string>/code/src/main.ts</string>`), bare.content);
});

test("on a Mac with a home app bundle, launchd runs it through the stable bundle, registers it, refreshes it safely, and keeps it on per-home uninstall", async (t) => {
  const dir = testDir(t);
  const place = path.join(dir, "runtime");
  const source = path.join(place, "1.0.0", "home", HOME_APP_NAME);
  const bundle = path.join(place, HOME_APP_NAME);
  const executable = path.join(bundle, "Contents", "MacOS", HOME_APP_EXECUTABLE);
  const writeBundle = (at: string, version: string) => {
    mkdirSync(path.join(at, "Contents", "MacOS"), { recursive: true });
    writeFileSync(path.join(at, "Contents", "MacOS", HOME_APP_EXECUTABLE), version);
  };
  writeBundle(source, "v1");

  let failCopy = false;
  const { calls, run: base } = recorder();
  const run: Runner = async (command, args) => {
    if (command === "/bin/cp") {
      calls.push(`/bin/cp ${args[2] === source ? "source" : args[2]} -> staging`);
      if (failCopy) return { code: 1, stdout: "", stderr: "disk full\n" };
      writeBundle(args[3]!, readFileSync(path.join(args[2]!, "Contents", "MacOS", HOME_APP_EXECUTABLE), "utf8"));
      return { code: 0, stdout: "", stderr: "" };
    }
    return base(command, args);
  };

  const agents = path.join(dir, "agents");
  const app = { id: HOME_APP_ID, bundle, executable, source };
  const jobs = serviceManager("darwin", { ...job(agents, run), app });
  assert.equal(existsSync(bundle), false, "constructing serviceManager writes nothing to disk");
  assert.ok(jobs.content.includes(`<key>AssociatedBundleIdentifiers</key>\n  <array>\n    <string>${HOME_APP_ID}</string>\n  </array>`), jobs.content);
  assert.ok(jobs.content.includes(`<array>\n    <string>${executable}</string>\n    <string>/opt/homebrew/bin/node</string>`), jobs.content);

  await jobs.install();
  assert.equal(readFileSync(executable, "utf8"), "v1");
  assert.deepEqual(calls, [
    "launchctl print gui/501/ai.yourcanvas.supervisor",
    "/bin/cp source -> staging",
    `${LSREGISTER} -f ${bundle}`,
    `launchctl bootstrap gui/501 ${jobs.file}`,
  ]);

  calls.length = 0;
  writeBundle(source, "v2");
  await jobs.restart();
  assert.equal(readFileSync(executable, "utf8"), "v2");
  assert.deepEqual(calls, [
    "launchctl print gui/501/ai.yourcanvas.supervisor",
    "launchctl bootout gui/501/ai.yourcanvas.supervisor",
    "launchctl print gui/501/ai.yourcanvas.supervisor",
    "/bin/cp source -> staging",
    `${LSREGISTER} -f ${bundle}`,
    `launchctl bootstrap gui/501 ${jobs.file}`,
  ]);

  failCopy = true;
  await assert.rejects(jobs.restart(), /disk full/);
  assert.equal(readFileSync(executable, "utf8"), "v2", "failed refresh preserves the working bundle");
  failCopy = false;

  await jobs.uninstall();
  assert.equal(existsSync(jobs.file), false);
  assert.equal(existsSync(executable), true, "per-home uninstall leaves the shared bundle for any other home in the place");
});

test("on a Mac, rename failure restores the previous bundle, start handles all three branches, and concurrent homes serialize shared-bundle swaps", async (t) => {
  const dir = testDir(t);
  const place = path.join(dir, "runtime");
  const source = path.join(place, "1.0.0", "home", HOME_APP_NAME);
  const bundle = path.join(place, HOME_APP_NAME);
  const executable = path.join(bundle, "Contents", "MacOS", HOME_APP_EXECUTABLE);
  const writeBundle = (at: string, version: string) => {
    mkdirSync(path.join(at, "Contents", "MacOS"), { recursive: true });
    writeFileSync(path.join(at, "Contents", "MacOS", HOME_APP_EXECUTABLE), version);
  };
  writeBundle(source, "v1");

  const loaded = new Map<string, boolean>();
  const calls: string[] = [];
  let copyDelayMs = 0;
  const run: Runner = async (command, args) => {
    if (command === "/bin/cp") {
      calls.push("cp");
      if (copyDelayMs) await new Promise((r) => setTimeout(r, copyDelayMs));
      writeBundle(args[3]!, readFileSync(path.join(args[2]!, "Contents", "MacOS", HOME_APP_EXECUTABLE), "utf8"));
      return { code: 0, stdout: "", stderr: "" };
    }
    if (command === LSREGISTER) {
      calls.push("lsregister");
      return { code: 0, stdout: "", stderr: "" };
    }
    if (command === "launchctl") {
      calls.push(`launchctl ${args[0]}`);
      const svc = args[0] === "bootstrap" ? `gui/501/${path.basename(args[2]!, ".plist")}` : args[1]!;
      if (args[0] === "print") return { code: loaded.get(svc) ? 0 : 113, stdout: "", stderr: "" };
      if (args[0] === "bootout") loaded.set(svc, false);
      if (args[0] === "bootstrap") {
        assert.equal(existsSync(executable), true, "bundle is always present during bootstrap");
        loaded.set(svc, true);
      }
    }
    return { code: 0, stdout: "", stderr: "" };
  };

  const agents = path.join(dir, "agents");
  const app = { id: HOME_APP_ID, bundle, executable, source };
  const homeA = path.join(dir, "home-a");
  const homeB = path.join(dir, "home-b");
  let failStagingRename = false;
  const rename = (from: string, to: string) => {
    if (failStagingRename && path.basename(from).startsWith(`.${HOME_APP_NAME}.staging-`)) throw Object.assign(new Error("ENOTEMPTY"), { code: "ENOTEMPTY" });
    renameSync(from, to);
  };

  const jobsA = serviceManager("darwin", { ...job(agents, run), home: homeA, app, rename });
  const jobsB = serviceManager("darwin", { ...job(agents, run), home: homeB, app });
  await jobsA.install();
  assert.equal(readFileSync(executable, "utf8"), "v1");

  writeBundle(source, "v2");
  failStagingRename = true;
  await assert.rejects(jobsA.restart(), /ENOTEMPTY/);
  failStagingRename = false;
  assert.equal(readFileSync(executable, "utf8"), "v1");

  calls.length = 0;
  await jobsA.start();
  assert.deepEqual(calls, ["launchctl print", "lsregister", "launchctl bootstrap"], "booted out by failed restart, bundle present: registers and bootstraps without cp");

  calls.length = 0;
  await jobsA.start();
  assert.deepEqual(calls, ["launchctl print", "launchctl kickstart"], "already loaded: kickstarts without touching bundle");

  await jobsA.stop();
  rmSync(bundle, { recursive: true, force: true });
  calls.length = 0;
  await jobsA.start();
  assert.deepEqual(calls, ["launchctl print", "cp", "lsregister", "launchctl bootstrap"], "missing bundle: restores before bootstrap");
  assert.equal(readFileSync(executable, "utf8"), "v2");

  copyDelayMs = 40;
  writeBundle(source, "v3");
  await Promise.all([jobsA.restart(), jobsB.install()]);
  assert.equal(readFileSync(executable, "utf8"), "v3");
});

test("on a Mac, update rollback recovers from a persistent bundle copy failure and restores the previous release's launcher", async (t) => {
  const dir = testDir(t);
  const place = path.join(dir, "runtime");
  const home = path.join(dir, "home");
  const agents = path.join(dir, "agents");
  mkdirSync(path.join(home, "assistant-engine"), { recursive: true });
  const writeBundle = (at: string, label: string) => {
    mkdirSync(path.join(at, "Contents", "MacOS"), { recursive: true });
    writeFileSync(path.join(at, "Contents", "MacOS", HOME_APP_EXECUTABLE), label);
  };
  const makePkg = (version: string, label: string) => {
    const root = path.join(place, version);
    mkdirSync(root, { recursive: true });
    writeSignedList(root, { version, releases: `https://releases.invalid/v${version}`, files: [] });
    writeBundle(path.join(root, "home", HOME_APP_NAME), label);
    return serverPackage(root, KEYS)!;
  };
  const p1 = makePkg("1.0.0", "v1");
  const p2 = makePkg("2.0.0", "v2");
  symlinkSync("1.0.0", path.join(place, "current"));

  let failCopy = false;
  let running = false;
  const run: Runner = async (command, args) => {
    if (command === "/bin/cp") {
      if (failCopy) return { code: 1, stdout: "", stderr: "no space left\n" };
      writeBundle(args[3]!, readFileSync(path.join(args[2]!, "Contents", "MacOS", HOME_APP_EXECUTABLE), "utf8"));
      return { code: 0, stdout: "", stderr: "" };
    }
    if (command === "launchctl") {
      if (args[0] === "print") return { code: running ? 0 : 113, stdout: "", stderr: "" };
      if (args[0] === "bootout") running = false;
      if (args[0] === "bootstrap") running = true;
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  const managerFor = (pkg: ReturnType<typeof makePkg>) =>
    serviceManager("darwin", { ...job(agents, run), home, app: homeApp(pkg) });
  await managerFor(p1).install();
  const sharedExe = path.join(place, HOME_APP_NAME, "Contents", "MacOS", HOME_APP_EXECUTABLE);
  assert.equal(readFileSync(sharedExe, "utf8"), "v1");

  const restartFor = (version: string) => async () => {
    const active = currentRelease(place);
    const rollingBack = active !== undefined && active !== version;
    const target = managerFor(rollingBack ? serverPackage(path.join(place, active!), KEYS)! : p2);
    const opts = rollingBack ? { keepAppOnError: true } : undefined;
    const anew = !existsSync(target.file) || readFileSync(target.file, "utf8") !== target.content;
    if (anew) await target.install(opts);
    if (!anew) await target.restart(opts);
  };

  failCopy = true;
  await assert.rejects(takeOver(p2, {
    say: () => {},
    copy: { home, assistantEngineHome: path.join(home, "assistant-engine") },
    stop: () => managerFor(p2).stop().then(() => {}),
    restart: restartFor("2.0.0"),
    wait: async () => "running",
    room: { clones: true, free: () => 10_000_000_000 },
  }), /release 1\.0\.0 runs as before/);
  assert.equal(currentRelease(place), "1.0.0");
  assert.equal(running, true, "previous release is running again after persistent copy failure");
  assert.equal(readFileSync(sharedExe, "utf8"), "v1");

  failCopy = false;
  await assert.rejects(takeOver(p2, {
    say: () => {},
    copy: { home, assistantEngineHome: path.join(home, "assistant-engine") },
    stop: () => managerFor(p2).stop().then(() => {}),
    restart: restartFor("2.0.0"),
    wait: async () => {
      assert.equal(readFileSync(sharedExe, "utf8"), "v2");
      throw new Error("v2 launcher failed");
    },
    room: { clones: true, free: () => 10_000_000_000 },
  }), /release 1\.0\.0 runs as before/);
  assert.equal(currentRelease(place), "1.0.0");
  assert.equal(running, true);
  assert.equal(readFileSync(sharedExe, "utf8"), "v1", "rollback restored v1 launcher over broken v2");
});

test("the shared bundle lock uses kernel locking across separate processes and releases immediately when a holder is SIGKILLed", async (t) => {
  const dir = testDir(t);
  const bundle = path.join(dir, "runtime", HOME_APP_NAME);
  const serviceModule = fileURLToPath(new URL("../src/service.ts", import.meta.url));
  const events = path.join(dir, "events.log");
  const holderReady = path.join(dir, "holder.ready");
  const script = path.join(dir, "worker.mjs");
  writeFileSync(script, `
    import { appendFileSync, writeFileSync } from "node:fs";
    import { withBundleLock } from ${JSON.stringify(serviceModule)};
    const [name, mode] = process.argv.slice(2);
    await withBundleLock(${JSON.stringify(bundle)}, async () => {
      appendFileSync(${JSON.stringify(events)}, name + ":enter\\n");
      if (mode === "hold") {
        writeFileSync(${JSON.stringify(holderReady)}, String(process.pid));
        await new Promise(() => {});
      }
      await new Promise((r) => setTimeout(r, 80));
      appendFileSync(${JSON.stringify(events)}, name + ":leave\\n");
    });
  `);

  const runWorker = (name: string, mode = "short") => {
    const child = spawn(process.execPath, [script, name, mode], { stdio: "pipe" });
    const done = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
    return { child, done };
  };

  const holder = runWorker("holder", "hold");
  const until = Date.now() + 5_000;
  while (!existsSync(holderReady) && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
  assert.ok(existsSync(holderReady), "holder acquired the lock");

  const a = runWorker("A");
  const b = runWorker("B");
  await new Promise((r) => setTimeout(r, 80));
  holder.child.kill("SIGKILL");
  await holder.done;

  assert.deepEqual(await Promise.all([a.done, b.done]), [0, 0]);
  const lines = readFileSync(events, "utf8").trim().split("\n");
  assert.equal(lines[0], "holder:enter");
  const rest = lines.slice(1);
  assert.equal(rest.length, 4, `both contenders entered and left: ${lines.join(", ")}`);
  const first = rest[0]!.split(":")[0];
  const second = first === "A" ? "B" : "A";
  assert.deepEqual(rest, [`${first}:enter`, `${first}:leave`, `${second}:enter`, `${second}:leave`], `strictly serialized after SIGKILL: ${lines.join(", ")}`);
});
