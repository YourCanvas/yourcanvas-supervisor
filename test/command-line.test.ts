import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { COMMANDS, OVERVIEW } from "../src/help.ts";
import { prepareHome } from "../src/home.ts";
import { readConfiguration } from "../src/configuration.ts";
import { markBuilt, pieces, prepare } from "../src/prepare.ts";
import { startSupervisor } from "../src/supervisor.ts";
import { STAND_IN_ASSISTANT, testConfiguration, testDir, until } from "./support/home.ts";
import { inATerminal, terminalText } from "./support/terminal.ts";
import { assertMachinePrepared, machinePieces } from "./support/prepared.ts";
import { standInMachine } from "./support/stand-in-machine.ts";

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));

async function cli(...args: string[]) {
  return cliWith(process.env, ...args);
}

async function cliWith(env: NodeJS.ProcessEnv, ...args: string[]) {
  try {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [MAIN, ...args], { env });
    return { stdout, stderr, code: 0 };
  } catch (error) {
    const e = error as { stdout: string; stderr: string; code: number };
    return { stdout: e.stdout, stderr: e.stderr, code: e.code };
  }
}

async function running(t: test.TestContext) {
  const dir = testDir(t);
  const home = path.join(dir, "home");
  const configuration = testConfiguration(dir);
  const supervisor = await startSupervisor({ home, configuration, machine: standInMachine(dir) });
  t.after(() => supervisor.stop());
  await until(async () => (await supervisor.state()).assistantEngine.state === "running");
  return { home, port: configuration.frontDoor.port };
}

test("status says whether the supervisor runs and how both engines are", async (t) => {
  const { home } = await running(t);
  const { stdout, code } = await cli("status", "--home", home);
  assert.equal(code, 0);
  assert.match(stdout, /^The supervisor 0\.0\.0 runs, since .+\. Engine machine: stand-in\.\nConnection engine: running since .+, 0 restarts, version 9\.9\.9\nAssistant engine: running since .+, 0 restarts, version 8\.8\.8\n$/);
  const json = JSON.parse((await cli("status", "--home", home, "--json")).stdout);
  assert.equal(json.connectionEngine.state, "running");
});

test("status of a home whose supervisor does not run says so, and exits 3", async (t) => {
  const { stderr, code } = await cli("status", "--home", path.join(testDir(t), "home"));
  assert.equal(code, 3);
  assert.match(stderr, /^The supervisor is not running/);
});

function askWith(home: string, input: string) {
  const child = spawn(process.execPath, [MAIN, "ask", "--home", home]);
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (d) => (stdout += d));
  child.stderr.setEncoding("utf8").on("data", (d) => (stderr += d));
  child.stdin.end(input);
  return new Promise<{ stdout: string; stderr: string; code: number | null }>((done) => child.once("close", (code) => done({ stdout, stderr, code })));
}

test("ask passes one JSON line to the running home and prints its answer as one JSON line; no home exits 3, a wrong line 2", async (t) => {
  const { home } = await running(t);
  const said = await askWith(home, '{"command":"state"}\n');
  assert.equal(said.code, 0);
  const reply = JSON.parse(said.stdout);
  assert.deepEqual([reply.ok, reply.answer.assistantEngine.state, said.stdout.trim().includes("\n")], [true, "running", false]);
  const refused = JSON.parse((await askWith(home, '{"command":"no-such"}')).stdout);
  assert.deepEqual(refused, { ok: false, error: 'There is no command "no-such".' });
  assert.equal((await askWith(path.join(testDir(t), "home"), '{"command":"state"}\n')).code, 3);
  for (const input of ["", "state\n", "[1]\n", '{"command":5}\n']) {
    const wrong = await askWith(home, input);
    assert.deepEqual([wrong.code, wrong.stdout], [2, ""], input);
    assert.match(wrong.stderr, /^ask takes one JSON line with a command on standard input/);
  }
});

test("pairing-link prints a new link; logs prints the operator log, without the code", async (t) => {
  const { home, port } = await running(t);
  const link = await cli("pairing-link", "--home", home);
  assert.equal(link.code, 0);
  const code = new RegExp(`^https://127\\.0\\.0\\.1:${port}/#code=([A-Z0-9]{5}(?:-[A-Z0-9]{5}){3})&certificate=[0-9a-f]{64}\\n$`).exec(link.stdout)?.[1];
  assert.ok(code, link.stdout);
  const logs = await cli("logs", "--home", home);
  assert.equal(logs.code, 0);
  assert.match(logs.stdout, /The supervisor 0\.0\.0 starts, with an engine machine of the kind stand-in\./);
  assert.match(logs.stdout, /A pairing link was made\./);
  assert.ok(!logs.stdout.includes(code));
});

test("run refuses a configuration whose engine machine this supervisor cannot start", async (t) => {
  const home = path.join(testDir(t), "home");
  prepareHome(home);
  writeFileSync(path.join(home, "supervisor.json"), JSON.stringify({ engineMachine: { kind: "docker" }, assistantEngine: { code: STAND_IN_ASSISTANT } }));
  const { stderr, code } = await cli("run", "--home", home);
  assert.equal(code, 2);
  assert.match(stderr, /There is no engine machine of the kind "docker"; the kind is krun\./);
});

test("install takes other ports for a first configuration only, and never one port for both, before it makes a job", async (t) => {
  const home = path.join(testDir(t), "home");
  const same = await cli("install", "--home", home, "--port", "7543", "--engine-port", "7543");
  assert.equal(same.code, 2);
  assert.match(same.stderr, /^The front door and the engine cannot both have one port/);
  const low = await cli("install", "--home", home, "--port", "80");
  assert.equal(low.code, 2);
  assert.equal(low.stderr, '--port takes a number from 1024 to 65535.\nRun "yourcanvas help install" for usage.\n');
  prepareHome(home);
  writeFileSync(path.join(home, "supervisor.json"), JSON.stringify({ engineMachine: { kind: "docker" }, assistantEngine: { code: STAND_IN_ASSISTANT } }));
  const kept = await cli("install", "--home", home, "--engine-port", "7210");
  assert.equal(kept.code, 2);
  assert.match(kept.stderr, /^--port and --engine-port go into a first configuration, and this home has one: change the ports in /);
});

test("from a checkout without --home, a command refuses the default home when another release's configuration is in it", async (t) => {
  const dir = testDir(t);
  const env = { ...process.env, HOME: dir, XDG_DATA_HOME: path.join(dir, "data") };
  const home = process.platform === "darwin" ? path.join(dir, "Library", "Application Support", "yourcanvas-supervisor") : path.join(dir, "data", "yourcanvas-supervisor");
  prepareHome(home);
  const installed = path.join(dir, "Your Canvas", "runtime", "current", "yourcanvas-assistant-engine");
  writeFileSync(path.join(home, "supervisor.json"), JSON.stringify({ engineMachine: { kind: "krun" }, assistantEngine: { code: installed } }));
  const refused = await cliWith(env, "status");
  assert.equal(refused.code, 2);
  assert.equal(refused.stderr, `The home at ${home} is set up for ${installed}, not for this checkout: without --home a command here would act on it. Give a home of your own (--home <folder>), or name this one (--home "${home}").\n`);
  writeFileSync(path.join(home, "supervisor.json"), JSON.stringify({ engineMachine: { kind: "krun" }, assistantEngine: { code: "" } }));
  assert.match((await cliWith(env, "status")).stderr, /^The home at .+ is set up for another release, not for this checkout/);
  assert.equal((await cliWith(env, "status", "--home", home)).code, 3);
  const own = fileURLToPath(new URL("../../yourcanvas-assistant-engine", import.meta.url));
  writeFileSync(path.join(home, "supervisor.json"), JSON.stringify({ engineMachine: { kind: "krun" }, assistantEngine: { code: own } }));
  assert.equal((await cliWith(env, "status")).code, 3);
});

test("help prints to stdout and exits 0, before any home is read; a wrong command line prints to stderr and exits 2", async (t) => {
  const dir = testDir(t);
  const env = { ...process.env, HOME: dir, XDG_DATA_HOME: path.join(dir, "data") };
  const home = process.platform === "darwin" ? path.join(dir, "Library", "Application Support", "yourcanvas-supervisor") : path.join(dir, "data", "yourcanvas-supervisor");
  prepareHome(home);
  writeFileSync(path.join(home, "supervisor.json"), JSON.stringify({ engineMachine: { kind: "krun" }, assistantEngine: { code: "/another/release" } }));
  for (const args of [[], ["help"], ["--help"], ["-h"]]) assert.deepEqual(await cliWith(env, ...args), { stdout: `${OVERVIEW}\n`, stderr: "", code: 0 }, args.join(" "));
  assert.deepEqual(await cliWith(env, "help", "save-login"), { stdout: `${COMMANDS["save-login"]!.help}\n`, stderr: "", code: 0 });
  assert.deepEqual(await cliWith(env, "status", "--help"), { stdout: `${COMMANDS.status!.help}\n`, stderr: "", code: 0 }, "before the checkout's guard");
  assert.deepEqual(await cliWith(env, "begin"), { stdout: "", stderr: 'Unknown command "begin".\nRun "yourcanvas help" to see the available commands.\n', code: 2 });
  assert.deepEqual(await cliWith(env, "status", "--remove"), { stdout: "", stderr: 'Unknown option "--remove" for "status".\nRun "yourcanvas help status" to see its options.\n', code: 2 });
  assert.deepEqual(await cliWith(env, "save-login"), { stdout: "", stderr: '"save-login" requires --account <id>.\nRun "yourcanvas help save-login" for usage.\n', code: 2 });
});

test("prepare --check says of each piece whether it is ready, and of a missing one how it is built and how long that takes", async (t) => {
  const dir = testDir(t);
  const home = path.join(dir, "home");
  const files = { built: path.join(dir, "built"), engine: path.join(dir, "engine"), code: path.join(dir, "code"), agentVm: path.join(dir, "agent-vm") };
  for (const file of ["built/bin/yce-machine-launch", "built/engine-root.img", "engine/src/main.ts", "engine/vm/disk-inputs", "code/src/main.ts", "agent-vm/bin/yce-starter", "agent-vm/agent-root.img"]) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), "");
  }
  const env = { ...process.env };
  if (process.platform === "darwin") {
    const absent = pieces(home, null, files.code, env, "darwin").slice(0, 2).find((p) => !existsSync(p.file));
    if (absent) return t.skip(`covers a Mac with ${absent.what}`);
  } else {
    for (const file of ["libkrun/lib64/libkrun.so.1", "bin/passt"]) {
      mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      writeFileSync(path.join(dir, file), "");
    }
    Object.assign(env, { YCE_LIBKRUN: path.join(dir, "libkrun"), PATH: `${path.join(dir, "bin")}${path.delimiter}${env.PATH}` });
  }
  prepareHome(home);
  writeFileSync(path.join(home, "supervisor.json"), JSON.stringify({
    engineMachine: { kind: "krun", built: files.built, code: files.engine }, assistantEngine: { code: files.code, agentVm: files.agentVm },
  }));
  for (const piece of pieces(home, readConfiguration(home), files.code, env)) if (piece.sources) markBuilt(piece);
  const missing = await cliWith(env, "prepare", "--check", "--home", home);
  assert.equal(missing.code, 1);
  assert.deepEqual(missing.stdout.trim().split("\n").slice(2), [
    "Ready: the engine machine's launcher.",
    "Ready: the engine machine's root disk.",
    `Missing: the connection engine's packages (${files.engine}/node_modules). Build it in ${files.engine} with: pnpm install --frozen-lockfile (about a minute).`,
    `Missing: the assistant engine's packages (${files.code}/node_modules). Build it in ${files.code} with: pnpm install --frozen-lockfile (about a minute).`,
    "Ready: the agent VM's starter.",
    "Ready: the agent VM's guest image.",
    "Not everything is ready; see above.",
  ]);
  mkdirSync(path.join(files.code, "node_modules"));
  mkdirSync(path.join(files.engine, "node_modules"));
  const ready = await cliWith(env, "prepare", "--check", "--home", home);
  assert.equal(ready.code, 0);
  assert.match(ready.stdout, /Everything is ready\. Next: install\n$/);
  assert.doesNotMatch(ready.stdout, /Claude Code/, "the assistant engine fetches it once someone picks it");
});

test("on Linux prepare names libkrun built from source and passt instead of Homebrew's, and builds the launcher against that libkrun", (t) => {
  const dir = testDir(t);
  const bin = path.join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(path.join(bin, "passt"), "");
  const env = { PATH: `/nowhere:${bin}`, YCE_MACHINE: path.join(dir, "machine"), YCE_AGENTVM: path.join(dir, "agentvm"), YCE_LIBKRUN: path.join(dir, "libkrun") };
  const list = pieces(path.join(dir, "home"), null, path.join(dir, "code"), env, "linux");
  assert.deepEqual(list.slice(0, 2).map((p) => [p.what, p.file]), [
    ["libkrun 1.19.8 with block devices and networking", path.join(dir, "libkrun", "lib64", "libkrun.so.1")],
    ["passt", path.join(bin, "passt")],
  ]);
  assert.match(list[0]!.install!, /docs\/running-on-a-pi\.md/);
  const launcher = list.find((p) => p.what === "the engine machine's launcher")!;
  assert.equal(launcher.file, path.join(dir, "machine", "bin", "yce-machine-launch"), "YCE_MACHINE before a configuration names another");
  assert.deepEqual(launcher.build!.env, { YCE_LIBKRUN: path.join(dir, "libkrun") });
  assert.equal(list.find((p) => p.what === "the agent VM's starter")!.file, path.join(dir, "agentvm", "bin", "yce-starter"));
  assert.equal(pieces(path.join(dir, "home"), null, path.join(dir, "code"), { PATH: "/nowhere" }, "linux")[1]!.file, "/usr/bin/passt", "missing: where it would be");
});

function standInCheckout(root: string, files: Record<string, string>) {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  }
}

async function prepareLines(list: ReturnType<typeof pieces>, check: boolean) {
  const lines: string[] = [];
  await prepare(list, { check, say: (line) => lines.push(line) });
  return lines.filter((line) => !/^Built .* in \d+ s\.$/.test(line));
}

test("prepare builds the agent VM's starter or guest image again once a file in agentvm/ it is built from changed after it; the guest's start is not in the image", async (t) => {
  const dir = testDir(t);
  const code = path.join(dir, "code");
  const agentVm = path.join(dir, "agent-vm");
  standInCheckout(code, {
    "agentvm/build.sh": 'mkdir -p "$YCE_AGENTVM/bin"\ncase $1 in starter) touch "$YCE_AGENTVM/bin/yce-starter" ;; image) touch "$YCE_AGENTVM/agent-root.img" ;; esac\n',
    "agentvm/starter.c": "int main(void) { return 0; }\n", "agentvm/starter.entitlements": "<plist/>\n", "agentvm/claude-code.json": '{ "version": "1" }\n',
    "agentvm/image/Dockerfile": "FROM debian\n", "agentvm/image/init.sh": "exec /agent/run/init.sh\n", "agentvm/guest/init.sh": "exec agent\n",
  });
  const list = pieces(path.join(dir, "home"), null, code, { PATH: "/nowhere", YCE_AGENTVM: agentVm }, "linux").filter((p) => p.what.startsWith("the agent VM's"));
  list[1]!.build!.docker = false;
  const ready = ["Ready: the agent VM's starter.", "Ready: the agent VM's guest image.", "Everything is ready. Next: install"];
  await prepareLines(list, false);
  assert.deepEqual(await prepareLines(list, true), ready);
  writeFileSync(path.join(code, "agentvm", "claude-code.json"), '{ "version": "2" }\n');
  assert.deepEqual(await prepareLines(list, true), ready, "Claude Code is fetched beside the image, not built into it");
  writeFileSync(path.join(code, "agentvm", "guest", "init.sh"), "exec agent --again\n");
  assert.deepEqual(await prepareLines(list, true), ready, "the guest's start comes with each run");
  writeFileSync(path.join(code, "agentvm", "starter.c"), "int main(void) { return 1; }\n");
  writeFileSync(path.join(code, "agentvm", "image", "init.sh"), "exec /agent/run/init.sh --again\n");
  assert.deepEqual(await prepareLines(list, true), [
    `Out of date: the agent VM's starter (${agentVm}/bin/yce-starter): agentvm/starter.c changed after it was built. Run prepare to build it (a few seconds).`,
    `Out of date: the agent VM's guest image (${agentVm}/agent-root.img): agentvm/image/init.sh changed after it was built. Run prepare to build it (about ten minutes, with Docker; it fetches Codex and OpenCode).`,
    "Not everything is ready; see above.",
  ]);
  list.splice(1);
  assert.deepEqual(await prepareLines(list, false), [
    `Out of date: the agent VM's starter (${agentVm}/bin/yce-starter): agentvm/starter.c changed after it was built.`,
    "Building the agent VM's starter: a few seconds.",
    "Everything is ready. Next: install",
  ]);
  assert.deepEqual(await prepareLines(list, true), ["Ready: the agent VM's starter.", "Everything is ready. Next: install"]);
});

test("prepare builds the engine machine's launcher or root disk again once a file it is built from changed after it, as it does the agent VM's", async (t) => {
  const dir = testDir(t);
  const machine = path.join(dir, "machine");
  const supervisor = path.join(dir, "supervisor");
  const engine = path.join(dir, "engine");
  standInCheckout(supervisor, {
    "krun/build.sh": 'mkdir -p "$1/bin" && touch "$1/bin/yce-machine-launch"\n',
    "krun/launcher.c": "int main(void) { return 0; }\n", "krun/launcher.entitlements": "<plist/>\n", "krun/machine.ts": "export {};\n",
  });
  standInCheckout(engine, {
    "vm/build.sh": 'mkdir -p "$1" && touch "$1/engine-root.img"\n', "image/Dockerfile": "FROM node AS base\n", "vm/Dockerfile": "FROM base\n", "vm/disk-inputs": "image/Dockerfile\nvm/Dockerfile\nvm/build.sh\nvm/account\nvm/boot\n",
    "vm/boot/init.sh": "exec /app/vm/guest/init.sh\n", "vm/guest/init.sh": "nft\n", "vm/account/yce-account.c": "int main(void) { return 0; }\n", "src/server.ts": "export {};\n",
  });
  const list = pieces(path.join(dir, "home"), null, path.join(dir, "code"), { PATH: "/nowhere", YCE_MACHINE: machine }, "linux").filter((p) => p.what.startsWith("the engine machine's"));
  list[0]!.build!.cwd = supervisor;
  list[1]!.build!.cwd = engine;
  list[1]!.build!.docker = false;
  const ready = ["Ready: the engine machine's launcher.", "Ready: the engine machine's root disk.", "Everything is ready. Next: install"];
  await prepareLines(list, false);
  assert.deepEqual(await prepareLines(list, true), ready);
  writeFileSync(path.join(engine, "src", "server.ts"), "export const changed = 1;\n");
  writeFileSync(path.join(engine, "vm", "guest", "init.sh"), "nft --again\n");
  writeFileSync(path.join(supervisor, "krun", "machine.ts"), "export const changed = 1;\n");
  assert.deepEqual(await prepareLines(list, true), ready, "the guest's scripts come with the engine's code, not on the disk");
  writeFileSync(path.join(supervisor, "krun", "launcher.c"), "int main(void) { return 1; }\n");
  writeFileSync(path.join(engine, "vm", "boot", "init.sh"), "exec /app/vm/guest/init.sh --again\n");
  const out = await prepareLines(list, true);
  assert.match(out[0]!, /^Out of date: the engine machine's launcher \(.*\): krun\/launcher\.c changed after it was built\. Run prepare to build it /);
  assert.match(out[1]!, /^Out of date: the engine machine's root disk \(.*\): vm\/boot\/init\.sh changed after it was built\. Run prepare to build it /);
  writeFileSync(path.join(engine, "vm", "boot", "init.sh"), "exec /app/vm/guest/init.sh\n");
  writeFileSync(path.join(engine, "image", "Dockerfile"), "FROM node:27 AS base\n");
  assert.match((await prepareLines(list, true))[1]!, /: image\/Dockerfile changed after it was built\./, "the base the disk is built on");
  writeFileSync(path.join(engine, "image", "Dockerfile"), "FROM node AS base\n");
  writeFileSync(path.join(engine, "image", "chromium-policy.json"), "{}\n");
  writeFileSync(path.join(engine, "vm", "disk-inputs"), "image/Dockerfile\nimage/chromium-policy.json\nvm/Dockerfile\nvm/build.sh\nvm/account\nvm/boot\n");
  assert.match((await prepareLines(list, true))[1]!, /: image\/chromium-policy\.json was added after it was built\./, "the files the connection engine lists for its disk");
});

test("prepare sees a root disk built from another commit of the connection engine than the checkout's, whatever the files' times say", async (t) => {
  const dir = testDir(t);
  const engine = path.join(dir, "engine");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" }).trim();
  standInCheckout(engine, {
    "vm/build.sh": 'mkdir -p "$1" && touch "$1/engine-root.img"\n', "image/Dockerfile": "FROM node AS base\n", "vm/Dockerfile": "FROM base\n", "vm/disk-inputs": "image/Dockerfile\nvm/Dockerfile\nvm/build.sh\nvm/account\nvm/boot\n",
    "vm/boot/init.sh": "exec /app/vm/guest/init.sh\n", "vm/boot/firewall.sh": "nft -f /app/src/not-internet.txt\n",
    "vm/account/yce-account.c": "int main(void) { return 0; }\n", "src/not-internet.txt": "10.0.0.0/8\n",
  });
  git(engine, "init", "-q");
  git(engine, "add", "-A");
  git(engine, "commit", "-qm", "A");
  const a = git(engine, "rev-parse", "HEAD");
  git(engine, "rm", "-q", "vm/boot/firewall.sh", "src/not-internet.txt");
  git(engine, "commit", "-qm", "B");
  const atA = path.join(dir, "engine-at-a");
  git(engine, "worktree", "add", "-q", "--detach", atA, a);
  const old = (folder: string): void => {
    for (const name of readdirSync(folder)) if (name !== ".git") (statSync(path.join(folder, name)).isDirectory() ? old : (f: string) => utimesSync(f, 1000, 1000))(path.join(folder, name));
    utimesSync(folder, 1000, 1000);
  };
  old(engine);
  old(atA);
  const machine = path.join(dir, "machine");
  const [disk] = pieces(path.join(dir, "home"), null, path.join(dir, "code"), { PATH: "/nowhere", YCE_MACHINE: machine }, "linux").filter((p) => p.what === "the engine machine's root disk");
  disk!.build!.docker = false;
  disk!.build!.cwd = atA;
  await prepareLines([disk!], false);
  disk!.build!.cwd = engine;
  assert.match((await prepareLines([disk!], true))[0]!, /^Out of date: the engine machine's root disk \(.*\): vm\/boot\/firewall\.sh was removed after it was built\. /, "built at A from a worktree after the checkout was at B");
  await prepareLines([disk!], false);
  assert.equal((await prepareLines([disk!], true))[0], "Ready: the engine machine's root disk.");
  writeFileSync(path.join(engine, "vm", "boot", "init.sh"), "exec /app/vm/guest/init.sh --changed\n");
  utimesSync(path.join(engine, "vm", "boot", "init.sh"), 1000, 1000);
  assert.match((await prepareLines([disk!], true))[0]!, /: vm\/boot\/init\.sh changed after it was built\. /, "a change that keeps an older time");
  git(engine, "checkout", "-q", "--", ".");
  git(engine, "checkout", "-q", a);
  assert.match((await prepareLines([disk!], true))[0]!, /: vm\/boot\/firewall\.sh was added after it was built\. /, "a checkout of an older commit");
});

test("the heavy suites start only on an engine machine and agent VM prepare --check calls ready, with prepare's own words when they are not", async (t) => {
  const dir = testDir(t);
  const built = path.join(dir, "machine");
  const engine = path.join(dir, "engine");
  const code = path.join(dir, "code");
  const agentVm = path.join(dir, "agentvm");
  standInCheckout(engine, { "vm/build.sh": "true\n", "vm/disk-inputs": "vm/build.sh\nvm/boot\n", "vm/boot/init.sh": "exec /app/vm/guest/init.sh\n", "vm/boot/firewall.sh": "nft\n" });
  standInCheckout(code, { "agentvm/build.sh": "true\n", "agentvm/starter.c": "int main(){}\n", "agentvm/image/init.sh": "exec agent\n" });
  standInCheckout(built, { "bin/yce-machine-launch": "", "engine-root.img": "" });
  standInCheckout(agentVm, { "bin/yce-starter": "", "agent-root.img": "" });
  const from = { engine, code, agentVm };
  assert.deepEqual(machinePieces(built, from).map((p) => path.basename(p.file)), ["yce-machine-launch", "engine-root.img", "yce-starter", "agent-root.img"]);
  await assert.rejects(assertMachinePrepared(built, from), /^AssertionError.*: prepare has no record of what it was built from\. Run prepare to build it .*\nRun prepare first\.$/s, "built by hand");
  for (const piece of machinePieces(built, from)) markBuilt(piece);
  await assertMachinePrepared(built, from);
  rmSync(path.join(engine, "vm", "boot", "firewall.sh"));
  await assert.rejects(assertMachinePrepared(built, from), (error: Error) => {
    assert.match(error.message, /^Out of date: the engine machine's root disk \(.*engine-root\.img\): vm\/boot\/firewall\.sh was removed after it was built\. Run prepare to build it .*\nRun prepare first\.$/);
    return true;
  });
  writeFileSync(path.join(engine, "vm", "boot", "firewall.sh"), "nft\n");
  writeFileSync(path.join(code, "agentvm", "image", "init.sh"), "exec agent --changed\n");
  await assert.rejects(assertMachinePrepared(built, from), /^AssertionError.*Out of date: the agent VM's guest image \(.*agent-root\.img\): agentvm\/image\/init\.sh changed after it was built\. /s);
});

test("a command in a terminal reads as it printed it, wherever its input ended", async () => {
  const child = inATerminal(["sh", "-c", "printf 'one\\n'; sleep 0.3; printf 'Locked since\\n'"]);
  let output = "";
  child.stdout.on("data", (d) => ((output += d), child.stdin.end()));
  await new Promise((resolve) => child.once("close", resolve));
  assert.equal(terminalText(output), "one\nLocked since\n");
});
