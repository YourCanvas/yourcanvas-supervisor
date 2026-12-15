import { existsSync, readFileSync, statSync, watch } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { ConfigurationError, readConfiguration, writeFirstConfiguration } from "./configuration.ts";
import { answersSocket } from "./children.ts";
import { putCommandOnPath } from "./command.ts";
import { ask } from "./control.ts";
import type { AddressList } from "./home-addresses.ts";
import { readEncryption } from "./encryption.ts";
import { ERASE_WORDS, eraseHost } from "./erase.ts";
import { operatorLog } from "./operator-log.ts";
import { defaultHome, homePaths, prepareHome } from "./home.ts";
import { badValue, parseCommandLine, unknownCommand } from "./help.ts";
import { machineFor } from "./krun-machine.ts";
import { pieces, prepare } from "./prepare.ts";
import { homeApp, imagesToFetch, isAddress, lasting, serverPackage } from "./server-package.ts";
import { RESTART_EXIT, runCommand, serviceManager, STOP_TIMEOUT_S } from "./service.ts";
import { DISK_IMAGE, intoPlace, jobOpensKvm, kvmRefusal, macRefusal, portFree, readHost, readKvmAccess, remove, setUp, type SetupParts, Stopped, sudo, SYSTEM_PATH } from "./setup.ts";
import { gb, kept, removeAside, restoreKept, resumeRestore, shortOfRoom, takeUpdateLock, withRestoreLock } from "./update-copy.ts";
import { compareVersions } from "@yourcanvas/protocol/release";
import { currentRelease, DRAIN_MS, fetchRelease, inherit, linuxPlace, newerRelease, newestFrom, planned, resumeAtStart, switchWait, takeOver, waitForEngines } from "./update.ts";
import { clearRun, progressOf, readRun, setRun } from "./update-run.ts";
import { FROM_CHECKOUT, VERSION } from "./version.ts";
import { fromPhrase, PhraseRefused } from "./recovery-phrase.ts";
import { NOT_ENCRYPTED, RESET_PAIRING_WORDS, startSupervisor, type EngineState, type SupervisorState } from "./supervisor.ts";
import { terminal, type Terminal } from "./terminal.ts";

const CLEAR_SCREEN_AND_SCROLLBACK = "\x1b[2J\x1b[3J\x1b[H";

function fail(message: string, code = 2): never {
  process.stderr.write(`${message}\n`);
  process.exit(code);
}

async function testHooks(file: string) {
  const refused = "--test-hooks is for the heavy tests, from a checkout. This supervisor runs from a release, which refuses it.";
  if (VERSION !== FROM_CHECKOUT) fail(refused);
  let read: typeof import("../test/support/test-hooks.ts").readTestHooks;
  try {
    ({ readTestHooks: read } = await import("../test/support/test-hooks.ts"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ERR_MODULE_NOT_FOUND") fail(refused);
    throw error;
  }
  let hooks;
  try {
    hooks = read(path.resolve(file));
  } catch (error) {
    fail((error as Error).message);
  }
  operatorLog(homePaths(home).log, { also: (line) => process.stderr.write(`${line}\n`) })(
    `Test hooks are on: the engine trusts ${hooks.galleryKeys.length} test gallery key(s), with ${hooks.hostServices.length} host service(s). Never in a release.`);
  return hooks;
}

const line = parseCommandLine(process.argv.slice(2));
if ("help" in line) {
  await new Promise((done) => process.stdout.write(`${line.help}\n`, done));
  process.exit(0);
}
if ("error" in line) fail(line.error);
const { command, values, positionals, args: rest } = line;
const MAIN = fileURLToPath(import.meta.url);
const home = path.resolve(values.home ?? defaultHome());
const paths = homePaths(home);
const jobFor = (pkg = serverPackage(), appPkg = pkg) => {
  const app = appPkg && process.platform === "darwin" ? homeApp(appPkg) : undefined;
  return serviceManager(process.platform, {
    home,
    ...(pkg ? { node: lasting(pkg, process.execPath), main: lasting(pkg, MAIN), ...(app ? { app } : {}), ...(process.platform === "linux" ? { pathVariable: SYSTEM_PATH } : {}) } : {}),
  });
};
const jobs = () => jobFor();
const assistantEngineCode = () => path.resolve(fileURLToPath(new URL("../../yourcanvas-assistant-engine", import.meta.url)));

function describe(name: string, e: EngineState): string {
  const health = e.health as { version?: string } | null;
  const parts = [`${name}: ${e.state} since ${e.since}`, `${e.restarts} restart${e.restarts === 1 ? "" : "s"}`];
  if (health?.version) parts.push(`version ${health.version}`);
  if (e.lastExit) parts.push(`last stop: ${e.lastExit}`);
  return parts.join(", ");
}

async function running(): Promise<SupervisorState> {
  const reply = await ask(paths.socket, "state", 5_000);
  if (!reply) fail("The supervisor is not running. Start it: start", 3);
  if (!reply.ok) fail(reply.error ?? "The supervisor did not say.", 1);
  return reply.answer as SupervisorState;
}

function needTerminal(what: string): Terminal {
  const t = terminal();
  if (!t) fail(`${what} asks you to type something, so it runs in a terminal only.`);
  return t;
}

async function locked(): Promise<boolean> {
  const reply = await ask(paths.socket, "state", 5_000);
  return reply?.ok === true && (reply.answer as SupervisorState).lock === "locked";
}

async function request(name: string, fields: Record<string, unknown>, timeoutMs = 180_000): Promise<any> {
  const reply = await ask(paths.socket, name, timeoutMs, fields);
  if (!reply) fail("The supervisor did not answer; see: logs", 1);
  if (!reply.ok) fail(reply.error ?? "The supervisor did not say.", 1);
  return reply.answer;
}

async function choosePassword(t: Terminal, prompt = "Choose a password: "): Promise<string> {
  const password = await t.ask(prompt);
  if (!password.trim()) fail("A password cannot be empty. Nothing was changed.", 1);
  if ((await t.ask("Type it again: ")) !== password) fail("The two passwords are not the same. Nothing was changed.", 1);
  return password;
}

function encryptionSays(state: SupervisorState | undefined): string {
  if (!state) {
    return readEncryption(home)
      ? `Encryption is on. The supervisor is not running; after its start this host stays locked until: unlock\n${NOT_ENCRYPTED}`
      : "Encryption is off: sign-ins, saved passwords and keys are stored unencrypted on this host. Turn it on: encrypt on";
  }
  if (state.lock === "off") return "Encryption is off: sign-ins, saved passwords and keys are stored unencrypted on this host. Turn it on: encrypt on";
  if (state.lock === "locked") return `Encryption is on, and this host is locked since ${state.supervisor.startedAt}: neither engine starts until it is unlocked. Unlock from a paired device, or run: unlock\n${NOT_ENCRYPTED}`;
  return `Encryption is on, and this host is unlocked.\n${NOT_ENCRYPTED}`;
}

async function stopped(within: number): Promise<boolean> {
  const until = Date.now() + within;
  while (Date.now() < until) {
    if (!(await ask(paths.socket, "state", 2_000))) return true;
    await sleep(500);
  }
  return false;
}

function port(flag: "port" | "engine-port"): number | undefined {
  const value = values[flag];
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value) || Number(value) < 1024 || Number(value) > 65535) fail(badValue(command, `--${flag} takes a number from 1024 to 65535.`));
  return Number(value);
}

function setUpForAnother(): string | null {
  if (!existsSync(paths.configuration)) return null;
  let code: unknown;
  try {
    code = JSON.parse(readFileSync(paths.configuration, "utf8"))?.assistantEngine?.code;
  } catch {}
  if (typeof code !== "string" || !code) return "another release";
  return path.resolve(code) === assistantEngineCode() ? null : code;
}

try {
  const other = values.home === undefined && !serverPackage() ? setUpForAnother() : null;
  if (other) fail(`The home at ${home} is set up for ${other}, not for this checkout: without --home a command here would act on it. Give a home of your own (--home <folder>), or name this one (--home "${home}").`);
  if (command === "prepare") {
    const configuration = existsSync(paths.configuration) ? readConfiguration(home) : null;
    const pkg = serverPackage();
    if (values.from && !pkg) fail("prepare --from names where a server package's images come from, and this supervisor does not run from one.");
    const from = values.from ? [isAddress(values.from) ? values.from : path.resolve(values.from)] : pkg?.list.addresses;
    const ready = await prepare(pieces(home, configuration, assistantEngineCode(), process.env, process.platform, pkg), { check: values.check === true, say: (line) => console.log(line), from });
    if (!ready) process.exit(1);
  } else if (command === "setup") {
    const unpacked = serverPackage();
    if (!unpacked || process.platform !== "linux") fail("setup sets up a Linux server from its server package, and this supervisor does not run from one. From a checkout: docs/running-on-a-pi.md.");
    const place = unpacked.place ?? linuxPlace();
    if (!values.remove && !unpacked.place) {
      const dir = intoPlace(unpacked, place);
      process.exit(await inherit(path.join(dir, "node", "bin", "node"), [path.join(dir, "yourcanvas-supervisor", "src", "main.ts"), "setup", ...rest]));
    }
    const pkg = unpacked;
    const from = values.from ? [isAddress(values.from) ? values.from : path.resolve(values.from)] : pkg.list.addresses;
    const jobManager = serviceManager("linux", { home, pathVariable: SYSTEM_PATH, node: lasting(pkg, process.execPath), main: lasting(pkg, MAIN) });
    const systemctl = (...args: string[]) => runCommand("systemctl", ["--user", ...args]);
    const parts: SetupParts = {
      pkg, place, home, host: () => readHost(pkg), say: (line) => console.log(line), terminal, root: sudo, jobs: jobManager, portFree,
      jobRuns: async () => (await systemctl("is-enabled", jobManager.name)).code === 0 && (await systemctl("is-active", jobManager.name)).code === 0,
      restartJob: () => jobManager.restart(),
      prepare: () => prepare(pieces(home, existsSync(paths.configuration) ? readConfiguration(home) : null, path.join(pkg.root, "yourcanvas-assistant-engine"), process.env, "linux", pkg), { check: false, say: (line) => console.log(line), from, next: "" }),
      version: VERSION, port: port("port"), enginePort: port("engine-port"),
    };
    try {
      await (values.remove ? remove(parts) : setUp(parts));
      if (!values.remove) {
        const said = putCommandOnPath({ home, place });
        if (said) console.log(said);
      }
    } catch (error) {
      if (error instanceof Stopped) fail(error.message, 1);
      throw error;
    }
  } else if (command === "switch") {
    const pkg = serverPackage();
    if (!pkg?.place) fail("switch lets a release set up in its place take over, and this supervisor does not run from one.");
    if (!existsSync(paths.configuration)) fail(`This home has no configuration yet: set it up first (${process.platform === "linux" ? "setup" : "the app sets up this Mac"}).`);
    const configuration = readConfiguration(home);
    const through = path.join(pkg.place, "current");
    if (!configuration.assistantEngine.code.startsWith(`${through}${path.sep}`)) {
      fail(`This home's configuration does not name its release through ${through}: it was set up before releases had folders of their own. Remove Your Canvas and set it up again.`, 1);
    }
    const from = values.from ? [isAddress(values.from) ? values.from : path.resolve(values.from)] : pkg.list.addresses;
    const say = (line: string) => console.log(line);
    const version = pkg.list.version;
    const running = currentRelease(pkg.place);
    if (running === version) {
      if (values["fetch-only"]) clearRun(home);
      console.log(`Release ${version} runs already.`);
      process.exit(0);
    }
    if (running && compareVersions(version, running) < 0) fail(`Release ${running} runs, newer than ${version}: going back is restore. Nothing changed.`, 1);
    if (!takeUpdateLock(home)) fail("Another update of this home runs. Nothing changed.", 1);
    let stage: "fetch" | "switch" = "fetch";
    const failed = (why: string): never => (setRun(home, { version, stage, failed: why }), fail(why, 1));
    if (await locked()) failed(`Your home is locked. Unlock it first, then update to release ${version}. Nothing changed.`);
    const was = readRun(home);
    const keep = was?.version === version && !was.failed && was.download !== undefined;
    const plan = keep ? undefined : planned(pkg.list, pkg.root, imagesToFetch(pkg.list, pkg.root, pkg.place, pkg.keys));
    setRun(home, { version, stage, ...(plan ? { pieces: plan } : {}) });
    if (!(await prepare(pieces(home, configuration, "", process.env, process.platform, pkg), { check: false, say, from, next: "", progress: progressOf(home) }))) {
      failed(`Release ${version} is not ready, see above; release ${running ?? "before"} runs as it did.`);
    }
    if (values["fetch-only"]) {
      clearRun(home);
      console.log(`Release ${version} is ready to take over.`);
      process.exit(0);
    }
    stage = "switch";
    setRun(home, { version, stage });
    const job = jobs();
    let jobStopped = false;
    try {
      const started = await takeOver(pkg, {
        say, locked,
        copy: { home, assistantEngineHome: configuration.assistantEngine.home, data: machineFor(configuration, home).data },
        stop: async () => void (await job.stop(), jobStopped = true),
        restart: async () => {
          const active = currentRelease(pkg.place!);
          const rollingBack = active !== undefined && active !== version;
          const target = rollingBack ? jobFor(pkg, serverPackage(path.join(pkg.place!, active), pkg.keys) ?? pkg) : job;
          const opts = rollingBack ? { keepAppOnError: true } : undefined;
          const anew = !existsSync(target.file) || readFileSync(target.file, "utf8") !== target.content;
          if (anew) await target.install(opts);
          // systemctl enable --now leaves a unit that still runs as it was, so a changed one is restarted too.
          if (!anew || (target.kind === "systemd" && !jobStopped)) await target.restart(opts);
          jobStopped = false;
        },
        wait: (back) => switchWait(paths.socket, VERSION, back),
      });
      console.log(started === "locked" ? `Release ${version} runs. This host is locked: unlock it, and both engines start.` : `Release ${version} runs.`);
      putCommandOnPath({ home, place: pkg.place });
    } catch (error) {
      await removeAside(home, pkg.place).catch(() => {});
      failed((error as Error).message);
    }
  } else if (command === "update") {
    const pkg = serverPackage();
    if (!pkg?.place) fail("update updates a home set up from a release, and this supervisor does not run from one.");
    const from = newestFrom(pkg, values.from && (isAddress(values.from) ? values.from : path.resolve(values.from)));
    if (!from.length) fail(`There is no address of the newest release beside this one's (${pkg.list.addresses.join(", ")}): name one with --from.`);
    if (await locked()) fail("Your home is locked. Unlock it first, then update. Nothing changed.", 1);
    if (!takeUpdateLock(home)) fail("Another update of this home runs. Nothing changed.", 1);
    let newest: Awaited<ReturnType<typeof newerRelease>>;
    try {
      newest = await newerRelease(pkg.list.version, from);
    } catch (error) {
      fail((error as Error).message, 1);
    }
    if (values.version && (newest?.version ?? pkg.list.version) !== values.version) {
      fail(`The newest release is ${newest?.version ?? pkg.list.version}, not ${values.version}: look again. Nothing changed.`, 1);
    }
    if (!newest) {
      console.log(`Release ${pkg.list.version} is the newest: there is nothing to update.`);
    } else {
      console.log(`Release ${newest.version} is out; this home runs ${pkg.list.version}.`);
      const version = newest.version;
      const failed = (why: string): never => (setRun(home, { version, stage: "fetch", failed: why }), fail(why, 1));
      const configured = existsSync(paths.configuration);
      const fetch = configured ? imagesToFetch(newest, path.join(pkg.place, newest.version), pkg.place, pkg.keys) : [];
      setRun(home, { version, stage: "fetch", pieces: planned(newest, path.join(pkg.place, newest.version), fetch) });
      if (configured) {
        const configuration = readConfiguration(home);
        const fetched = fetch.length === 0;
        const short = shortOfRoom({ home, assistantEngineHome: configuration.assistantEngine.home, data: machineFor(configuration, home).data }, { release: { place: pkg.place, bytes: fetch.length * DISK_IMAGE } });
        const images = fetch.length === 2 ? "its two images" : "one of its images";
        const what = short?.at !== home ? `for ${images}` : fetched ? "for a copy of your data before it takes over" : `for ${images} and a copy of your data before it takes over`;
        if (short) failed(`Release ${newest.version} needs ${gb(short.need)} of free disk in ${short.at}, ${what}, and there is ${gb(short.free)}: free some, then update again. Release ${pkg.list.version} runs as before.`);
      }
      let next!: Awaited<ReturnType<typeof fetchRelease>>;
      try {
        next = await fetchRelease(pkg, newest, { from: values.from ? from : newest.addresses, say: (line) => console.log(line), progress: progressOf(home) });
      } catch (error) {
        failed((error as Error).message);
      }
      process.exit(await inherit(path.join(next.root, "node", "bin", "node"), [path.join(next.root, "yourcanvas-supervisor", "src", "main.ts"), "switch", "--home", home, ...(values.from ? ["--from", from[0]!] : []), ...(values["fetch-only"] ? ["--fetch-only"] : [])]));
    }
  } else if (command === "restore") {
    const pkg = serverPackage();
    if (!pkg?.place) fail("restore goes back to the release before in a home set up from a release, and this supervisor does not run from one.");
    const place = pkg.place;
    const reply = await ask(paths.socket, "restore", 30_000);
    if (reply?.ok) {
      const back = (reply.answer as { version: string }).version;
      console.log(`Your home goes back to release ${back}: it stops, puts your data back as it was, and starts again as that release.`);
      try {
        await waitForEngines(paths.socket, { version: back, waitMs: 600_000, pollMs: 1_000, logs: "logs" });
        console.log(`Release ${back} runs.`);
      } catch (error) {
        fail((error as Error).message, 1);
      }
    } else if (reply) {
      fail(reply.error ?? "The supervisor did not say.", 1);
    } else {
      try {
        const said = await withRestoreLock(home, async () => {
          const resumed = await resumeRestore(home);
          if (resumed) return `A going back to release ${resumed}, cut off halfway, was finished.`;
          if (!kept(home, place)) return undefined;
          return `Back to release ${await restoreKept(home, place)}, with your data as it was before the update. Start it: start`;
        }, { waiting: () => console.log("Another going back of this home runs: waiting for it.") });
        if (!said) fail("There is no release to go back to: its copy went after 7 days, at the next update, or for room.", 1);
        console.log(said);
      } catch (error) {
        fail(`Your home could not go back: ${(error as Error).message}`, 1);
      }
    }
  } else if (command === "ask") {
    process.stdin.setEncoding("utf8");
    let text = "";
    for await (const chunk of process.stdin) {
      text += chunk;
      if (text.includes("\n")) break;
    }
    let asked: unknown;
    try {
      asked = JSON.parse(text.split("\n")[0]!);
    } catch {}
    if (typeof asked !== "object" || asked === null || Array.isArray(asked) || typeof (asked as { command?: unknown }).command !== "string") {
      fail(badValue(command, 'ask takes one JSON line with a command on standard input, such as {"command":"state"}.'));
    }
    const { command: name, ...fields } = asked as Record<string, unknown> & { command: string };
    const reply = await ask(paths.socket, name, 180_000, fields);
    if (!reply) fail("The supervisor is not running. Start it: start", 3);
    console.log(JSON.stringify(reply));
  } else if (command === "run") {
    const hooks = values["test-hooks"] === undefined ? undefined : await testHooks(values["test-hooks"]);
    try {
      const at = await resumeAtStart(home, serverPackage()?.place, VERSION, { say: (line) => console.error(line) });
      if (at === "another release") process.exit(RESTART_EXIT);
    } catch (error) {
      fail(`Your home stopped halfway while going back to the release before, and could not finish it: ${(error as Error).message}. No engine starts. Run: restore`, 1);
    }
    const configuration = readConfiguration(home);
    const supervisor = await startSupervisor({
      home, configuration, ...(process.stderr.isTTY ? { also: (line) => process.stderr.write(`${line}\n`) } : {}),
      machine: machineFor(configuration, home, hooks ? { testGalleryKeys: hooks.galleryKeys, hostServices: hooks.hostServices } : {}),
      ...(hooks ? { gallery: { ca: hooks.galleryCa, index: { keys: hooks.galleryKeys } } } : {}),
    });
    const stop = () => void supervisor.stop().then(() => process.exit(0));
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
  } else if (command === "install") {
    const ports = { port: port("port"), enginePort: port("engine-port") };
    if (ports.port !== undefined && ports.port === ports.enginePort) fail("The front door and the engine cannot both have one port: choose another with --port or --engine-port.");
    if ((ports.port !== undefined || ports.enginePort !== undefined) && existsSync(paths.configuration)) {
      fail(`--port and --engine-port go into a first configuration, and this home has one: change the ports in ${paths.configuration}.`);
    }
    prepareHome(home);
    if (writeFirstConfiguration(home, assistantEngineCode(), process.env, serverPackage(), ports)) console.log(`Wrote a first configuration: ${paths.configuration}`);
    const configuration = readConfiguration(home);
    machineFor(configuration, home);
    if (configuration.engineMachine.kind === "krun") {
      const refusal = process.platform === "linux" ? (await jobOpensKvm() ? undefined : kvmRefusal(readKvmAccess())) : process.platform === "darwin" ? macRefusal(process.arch, os.release()) : undefined;
      if (refusal) fail(refusal);
    }
    console.log(await jobs().install());
    const said = putCommandOnPath({ home, place: serverPackage()?.place });
    if (said) console.log(said);
  } else if (command === "uninstall") {
    console.log(await jobs().uninstall());
  } else if (command === "start") {
    console.log(await jobs().start());
  } else if (command === "stop") {
    const said = await jobs().stop();
    if (!(await stopped(STOP_TIMEOUT_S * 1000))) fail("The supervisor still answers. See: logs", 1);
    console.log(said);
  } else if (command === "status") {
    const reply = await ask(paths.socket, "state");
    if (!reply) fail("The supervisor is not running.", 3);
    if (!reply.ok) fail(reply.error ?? "The supervisor did not say.", 1);
    const state = reply.answer as SupervisorState;
    if (values.json) console.log(JSON.stringify(state, null, 2));
    else {
      console.log(`The supervisor ${state.supervisor.version} runs, since ${state.supervisor.startedAt}. Engine machine: ${state.engineMachine.kind}.`);
      if (state.lock === "locked") console.log(`Locked since ${state.supervisor.startedAt}: neither engine starts until it is unlocked. Unlock from a paired device, or run: unlock`);
      if (state.lock === "unlocked") console.log("Encryption is on; this host is unlocked.");
      console.log(describe("Connection engine", state.connectionEngine));
      console.log(describe("Assistant engine", state.assistantEngine));
      const previous = state.supervisor.previous;
      if (previous) console.log(`Release ${previous.version} and a copy of your data from ${previous.madeAt} are kept until ${previous.until}: restore goes back to them.`);
    }
  } else if (command === "logs") {
    if (!existsSync(paths.log)) fail(`There is no operator log yet at ${paths.log}.`, 1);
    const lines = readFileSync(paths.log, "utf8").split("\n");
    process.stdout.write(lines.slice(-101).join("\n"));
    if (values.follow) {
      let at = statSync(paths.log).size;
      watch(paths.log, () => {
        if (!existsSync(paths.log)) return;
        const size = statSync(paths.log).size;
        if (size < at) at = 0;
        if (size > at) process.stdout.write(readFileSync(paths.log).subarray(at, size));
        at = size;
      });
    }
  } else if (command === "addresses") {
    const action = values.add ? "add" : values.remove ? "remove" : undefined;
    const list: AddressList = await request("addresses", { action, host: values.add ?? values.remove }, 30_000);
    if (values.json) console.log(JSON.stringify(list, null, 2));
    else if (!list.network) console.log("This home only accepts connections on this computer.");
    else {
      console.log("Home addresses");
      for (const address of list.addresses) if (!list.unavailable.includes(new URL(address).hostname)) console.log(`  ${address}`);
      for (const host of list.unavailable) console.log(`  ${host} (unavailable)`);
      if (list.suggestions.length) console.log(`Other addresses on this computer\n  ${list.suggestions.join(", ")}`);
    }
  } else if (command === "pairing-link") {
    const reply = await ask(paths.socket, "pairing-link", 30_000, { via: values.via });
    if (!reply) fail("The supervisor is not running. Start it: start", 3);
    if (!reply.ok) fail(reply.error ?? "The supervisor did not say.", 1);
    console.log(reply.answer);
  } else if (command === "reset-pairing") {
    const { lock } = await running();
    const t = terminal();
    if (!t) fail("reset-pairing asks you to type a confirmation, so it runs in a terminal only.");
    console.log([
      "Reset pairing on this host",
      "",
      "Every device of yours that is paired with this host stops working: the desktop app, each browser, each phone.",
      "Each one is told why the next time it connects. Nothing else changes: your sites stay signed in, and your saved",
      "logins, harness sign-ins, tasks, canvases and conversations stay as they are. Then one first device pairs again,",
      "with a new pairing link: pairing-link. The connection engine starts again on the way, which takes up to a minute.",
      ...(lock === "off" ? [] : [
        "Encryption is on: you type your password or your recovery phrase next, and a locked host is unlocked with it",
        "first. No device remembers the password any more afterwards.",
      ]),
      "",
    ].join("\n"));
    const typed = await t.ask(`Type "${RESET_PAIRING_WORDS}" to go on, anything else to stop: `, { echo: true });
    if (typed.trim() !== RESET_PAIRING_WORDS) fail("Nothing was reset.", 1);
    const secret = lock === "off" ? undefined : await t.ask("Your password, or your recovery phrase: ");
    t.close();
    const reply = await ask(paths.socket, "reset-pairing", 300_000, { confirm: RESET_PAIRING_WORDS, secret });
    if (!reply) fail("The supervisor did not answer; see: logs", 1);
    if (!reply.ok) fail(reply.error ?? "The supervisor did not say.", 1);
    console.log(`${reply.answer}\nPair your first device again: pairing-link --home "${home}"`);
  } else if (command === "erase") {
    const stopFirst = async () => (await answersSocket(paths.socket)) && fail("The supervisor is running. Stop it first: stop", 1);
    await stopFirst();
    const configuration = readConfiguration(home);
    const { data } = machineFor(configuration, home);
    const t = needTerminal("erase");
    console.log([
      "Erase everything on this host",
      "",
      "Everything Your Canvas keeps on this host is gone for good: your sites' sessions, the harness sign-ins, saved",
      "passwords, tasks, conversations, the encryption and its keys, every paired device and the log. Nobody can get it",
      "back. Use it when you lost both your password and your recovery phrase, or to start empty. Only the configuration",
      "stays. Then start it again (start) and pair a first device (pairing-link).",
      "",
    ].join("\n"));
    const typed = await t.ask(`Type "${ERASE_WORDS}" to go on, anything else to stop: `, { echo: true });
    t.close();
    if (typed.trim() !== ERASE_WORDS) fail("Nothing was erased.", 1);
    await stopFirst();
    eraseHost(home, configuration, data);
    operatorLog(paths.log)("Everything on this host was erased on its terminal; only the configuration stayed.");
    console.log(`Erased. Start it again (start --home "${home}"), then pair a first device: pairing-link --home "${home}"`);
  } else if (command === "encrypt" && positionals[0] === "status") {
    const reply = await ask(paths.socket, "state", 5_000);
    console.log(encryptionSays(reply?.ok ? (reply.answer as SupervisorState) : undefined));
  } else if (command === "encrypt" && positionals[0] === "on") {
    if ((await running()).lock !== "off") fail("Encryption is on already.", 1);
    const t = needTerminal("encrypt on");
    console.log([
      "Encrypt your sign-ins on this host",
      "",
      "Your harness sign-ins, your sites' saved passwords, the Your Canvas account's sign-in, your instructions and memory",
      "for the assistant, and the engines' own keys are sealed with a password you choose. After each restart of this",
      "host neither engine starts until you unlock it with that password (unlock). You type it once after a restart,",
      "never to approve something. You also get a recovery phrase of 12 words. If you lose this password and your",
      "recovery phrase, your sign-ins are gone. Nobody can get them back, we cannot either.",
      NOT_ENCRYPTED,
      "",
    ].join("\n"));
    const password = await choosePassword(t);
    const { phrase, ask: two } = await request("encrypt-on", { password }) as { phrase: string[]; ask: [number, number] };
    console.log(["", "Your recovery phrase", "", ...[0, 4, 8].map((row) => phrase.slice(row, row + 4).map((w, i) => `${String(row + i + 1).padStart(2)}. ${w.padEnd(9)}`).join("  ")), "",
      "Write these 12 words on paper and keep them somewhere safe. They open your sign-ins when you forget your password.",
      "They are shown only now. Do not save them on this computer or in a photo.", ""].join("\n"));
    await t.ask("Press Enter once you wrote them down. ");
    process.stdout.write(CLEAR_SCREEN_AND_SCROLLBACK);
    const words = [await t.ask(`From your paper, type word ${two[0]}: `), await t.ask(`And word ${two[1]}: `)];
    t.close();
    console.log("Encrypting. The assistant engine waits until this is done; keep this host on.");
    console.log(await request("encrypt-on-confirm", { words }, 180_000 + DRAIN_MS));
  } else if (command === "encrypt" && positionals[0] === "off") {
    if ((await running()).lock === "off") fail("Encryption is off already.", 1);
    const t = needTerminal("encrypt off");
    console.log("Turn off encryption? Your sign-ins will be stored unencrypted again. Type your password to go on.");
    const password = await t.ask("Password: ");
    t.close();
    console.log(await request("encrypt-off", { password }, 180_000 + DRAIN_MS));
  } else if (command === "unlock") {
    const { lock } = await running();
    if (lock === "off") fail("Encryption is off on this host, so there is nothing to unlock.", 1);
    if (lock === "unlocked") fail("This host is unlocked already.", 1);
    const t = needTerminal("unlock");
    let fields: Record<string, unknown>;
    if (values.phrase) {
      const phrase = await t.ask("Your recovery phrase, its 12 words: ");
      try {
        fromPhrase(phrase);
      } catch (error) {
        if (error instanceof PhraseRefused) fail(error.message, 1);
        throw error;
      }
      fields = { phrase, newPassword: await choosePassword(t, "Choose a new password: ") };
    } else fields = { password: await t.ask("Password (forgot it? unlock --phrase): ") };
    t.close();
    console.log(await request("unlock", fields));
  } else if (command === "save-login") {
    if ((await running()).lock === "locked") fail("This host is locked. Unlock it first: unlock", 1);
    const t = needTerminal("save-login");
    console.log("Save a login, so the guided fill can type it when you sign in again. It stays on this host and is never shown again.");
    const username = await t.ask("Username: ", { echo: true });
    const password = await t.ask("Password (not shown): ");
    t.close();
    const saved = await request("save-login", { account: values.account!, username, password }, 30_000) as { account: string };
    console.log(`Saved the login of the account ${saved.account}.`);
  } else {
    fail(unknownCommand(command));
  }
} catch (error) {
  if (error instanceof ConfigurationError) fail(error.message);
  fail(error instanceof Error ? error.message : String(error), 1);
}
