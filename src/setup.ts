import { execFileSync, spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { ConfigurationError, DEFAULT_PORT, firstConfiguration, parseConfiguration } from "./configuration.ts";
import { ask } from "./control.ts";
import { freeBytes } from "./disk.ts";
import { homePaths, prepareHome } from "./home.ts";
import { machineFor } from "./krun-machine.ts";
import { imagesToFetch, type ServerPackage } from "./server-package.ts";
import { runCommand, type Runner, type ServiceManager } from "./service.ts";
import type { Terminal } from "./terminal.ts";
import { currentRelease, pointCurrent, takeOver, UPDATE_STEADY_MS, waitForEngines, waitUntilServes, type Started } from "./update.ts";
import { COPY_MARGIN, copySize, GB, gb } from "./update-copy.ts";

/** A Raspberry Pi 4 with 4 GB says about 3.9 GB; the engine machine alone takes 2 GiB on it. */
const MIN_MEMORY = 3.5 * 1024 ** 3;
const DISK_IMAGES = 3 * GB;
export const DISK_IMAGE = DISK_IMAGES / 2;
const DISK_DATA = 1 * GB;
export const GLIBC_FLOOR = "2.34";
export const SYSTEM_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
export const DEFAULT_ENGINE_PORT = 7110;

export interface Host {
  arch: string;
  glibc: string | undefined;
  user: string;
  uid: number;
  kvm: { uid: number; gid: number; group: string; mode: number } | undefined;
  groups: number[];
  managerGroups: number[] | undefined;
  manager: boolean;
  linger: boolean;
  memory: number;
  free: number;
}

export interface Check {
  fine: boolean;
  says: string;
}

const older = (have: string, need: string) => {
  const [h1 = 0, h2 = 0] = have.split(".").map(Number);
  const [n1 = 0, n2 = 0] = need.split(".").map(Number);
  return h1 < n1 || (h1 === n1 && h2 < n2);
};

function opensKvm(kvm: NonNullable<Host["kvm"]>, uid: number, groups: number[]): boolean {
  if ((kvm.mode & 0o006) === 0o006) return true;
  if (kvm.uid === uid && (kvm.mode & 0o600) === 0o600) return true;
  return groups.includes(kvm.gid) && (kvm.mode & 0o060) === 0o060;
}

export function checks(h: Host, o: { images: number; root: string; busy: { port: number; flag: string; what: string }[]; copy?: number }): Check[] {
  const list: Check[] = [];
  if (h.uid === 0) list.push({ fine: false, says: "You run setup as root: run it as the person whose Your Canvas this is, logged in as yourself. It asks for root where it needs it." });
  list.push({ fine: true, says: `Processor: ${h.arch === "arm64" ? "64-bit ARM" : "64-bit Intel or AMD"}, as this package is for. Fine.` });
  if (!h.glibc) list.push({ fine: false, says: `C library: this system has no glibc; Your Canvas needs glibc ${GLIBC_FLOOR} or later, as Ubuntu 22.04 and Debian 12 and later have.` });
  else if (older(h.glibc, GLIBC_FLOOR)) list.push({ fine: false, says: `C library: glibc ${h.glibc}, older than the ${GLIBC_FLOOR} Your Canvas needs; Ubuntu 22.04 and Debian 12 and later have it.` });
  else list.push({ fine: true, says: `C library: glibc ${h.glibc}. Fine.` });
  if (!h.kvm) {
    list.push({ fine: false, says: "Virtualisation: this server has no /dev/kvm, so it cannot run the two small virtual machines Your Canvas works in. Turn virtualisation on in its firmware; in a virtual machine, turn on nested virtualisation." });
  } else if (h.kvm.gid === 0 && !opensKvm(h.kvm, h.uid, [])) {
    list.push({ fine: false, says: "Virtualisation: /dev/kvm opens for root only on this server, so no group gives it to you. Give it a group of its own, kvm, as most systems do, then run setup again." });
  } else list.push({ fine: true, says: "Virtualisation: /dev/kvm is there. Fine." });
  list.push(h.memory < MIN_MEMORY
    ? { fine: false, says: `Memory: ${gb(h.memory)}; Your Canvas needs a server with 4 GB or more (a Raspberry Pi 4 or 5 with 4 GB will do).` }
    : { fine: true, says: `Memory: ${gb(h.memory)}. Fine.` });
  const need = o.images * DISK_IMAGE + (o.copy ?? DISK_DATA);
  const images = o.images === 2 ? "about 3 GB for the two images" : "about 1.5 GB for one image";
  const data = o.copy === undefined ? "for your data to start with" : "for a copy of your data before the update";
  list.push(h.free < need
    ? { fine: false, says: `Free disk: ${gb(h.free)} where the package is (${o.root}), and it needs ${gb(need)}${o.images ? `: ${images} and ${o.copy === undefined ? "1 GB" : gb(o.copy)} ${data}` : ` ${data}`}. Free some, or unpack the package on a larger disk.` }
    : { fine: true, says: `Free disk: ${gb(h.free)} where the package is; it needs ${gb(need)}. Fine.` });
  list.push(h.manager
    ? { fine: true, says: "Your service manager (systemd) answers. Fine." }
    : { fine: false, says: `Your service manager (systemd --user) does not answer in this shell. Log in as ${h.user} yourself, over ssh or at the server's screen, not with su or sudo, and run setup there.` });
  for (const b of o.busy) list.push({ fine: false, says: `Port ${b.port}, ${b.what}, is in use by another program: choose another with ${b.flag} <number>.` });
  return list;
}

export interface RootCommand {
  argv: string[];
}

interface RootStep {
  keep?: "kvmGroup" | "linger";
  why: string;
  commands: RootCommand[];
  undo?: RootCommand[];
}

export function shown(c: RootCommand, sudo = ""): string {
  const quote = (a: string) => (/^[A-Za-z0-9@%+=:,./_-]+$/.test(a) ? a : `'${a.replace(/'/g, "'\\''")}'`);
  return `${sudo}${c.argv.map(quote).join(" ")}`;
}

type KvmAccess = Pick<Host, "user" | "uid" | "kvm" | "groups" | "managerGroups">;

const joinKvm = (h: KvmAccess): RootStep | undefined => h.kvm && !opensKvm(h.kvm, h.uid, h.groups) ? {
  keep: "kvmGroup",
  why: `You join the group ${h.kvm.group}, which opens /dev/kvm: Your Canvas works in two small virtual machines.`,
  commands: [{ argv: ["gpasswd", "-a", h.user, h.kvm.group] }],
  undo: [{ argv: ["gpasswd", "-d", h.user, h.kvm.group] }],
} : undefined;

// A service manager that started before its person joined the group keeps the groups it started with.
const restartManager = (h: KvmAccess): RootStep | undefined => h.kvm && h.managerGroups && !opensKvm(h.kvm, h.uid, h.managerGroups) ? {
  why: `Your service manager, which runs Your Canvas, started before you were in ${h.kvm.group}: it starts again to take the group. Your login stays; services of your own start again.`,
  commands: [{ argv: ["systemctl", "restart", `user@${h.uid}.service`] }],
} : undefined;

const lingerOn = (h: Host): RootStep | undefined => h.linger ? undefined : {
  keep: "linger",
  why: "Your services keep running while you are logged out, and start when the server starts (lingering).",
  commands: [{ argv: ["loginctl", "enable-linger", h.user] }],
  undo: [{ argv: ["loginctl", "disable-linger", h.user] }],
};

const steps = (list: (RootStep | undefined)[]) => list.filter((s): s is RootStep => s !== undefined);

export const rootSteps = (h: Host): RootStep[] => steps([joinKvm(h), lingerOn(h), restartManager(h)]);

export function kvmRefusal(h: KvmAccess): string | undefined {
  const needed = steps([joinKvm(h), restartManager(h)]);
  if (needed.length === 0) return undefined;
  const commands = needed.flatMap((s) => s.commands.map((c) => `  ${shown(c, "sudo ")}`));
  return ["Your service manager runs the job, and it cannot open /dev/kvm. The engine machine would not start.", "Run this as root, then install again.", ...commands].join("\n");
}

/** Asked inside the service manager, which runs the job: an ACL (a desktop's uaccess, or setfacl) counts, not only groups. */
export const jobOpensKvm = async (run: Runner = runCommand): Promise<boolean> =>
  (await run("systemd-run", ["--user", "--wait", "--quiet", "--collect", "--", "/bin/sh", "-c", "test -r /dev/kvm && test -w /dev/kvm"])).code === 0;

/** macOS 26 is Darwin 25: before it, the engine machine's network (vmnet-helper) needs root. */
const DARWIN_FLOOR = 25;

export function macRefusal(arch: string, release: string): string | undefined {
  if (arch !== "arm64") return "This Mac has an Intel processor. A home needs a Mac with Apple silicon.";
  if (Number(release.split(".")[0]) < DARWIN_FLOOR) return "A home needs macOS 26 or newer. Update macOS, then install again.";
  return undefined;
}

export type Made = Partial<Record<NonNullable<RootStep["keep"]>, string | true>>;

export function readMade(place: string): Made {
  try {
    return JSON.parse(readFileSync(path.join(place, "setup.json"), "utf8")).made ?? {};
  } catch {
    return {};
  }
}

function writeMade(place: string, made: Made): void {
  const file = path.join(place, "setup.json");
  if (Object.keys(made).length === 0) rmSync(file, { force: true });
  else {
    mkdirSync(place, { recursive: true, mode: 0o700 });
    writeFileSync(file, `${JSON.stringify({ made }, null, 2)}\n`);
  }
}

export function intoPlace(pkg: ServerPackage, place: string): string {
  const dir = path.join(place, pkg.list.version);
  if (existsSync(path.join(dir, "manifest.json"))) return dir;
  const copying = path.join(place, `.${pkg.list.version}.copying`);
  rmSync(copying, { recursive: true, force: true });
  mkdirSync(place, { recursive: true, mode: 0o700 });
  cpSync(pkg.root, copying, { recursive: true, verbatimSymlinks: true, filter: (f) => path.basename(f) !== "setup.json" });
  rmSync(dir, { recursive: true, force: true });
  renameSync(copying, dir);
  return dir;
}

export function undoSteps(h: Host, made: Made): RootStep[] {
  const steps: RootStep[] = [];
  const group = typeof made.kvmGroup === "string" ? made.kvmGroup : undefined;
  if (group && h.kvm?.group === group && h.groups.includes(h.kvm.gid)) {
    steps.push({ why: `You leave the group ${group}, which setup put you in.`, commands: [{ argv: ["gpasswd", "-d", h.user, group] }] });
  }
  if (made.linger && h.linger) {
    steps.push({ why: "Lingering, which setup turned on, goes off: your services stop when you log out.", commands: [{ argv: ["loginctl", "disable-linger", h.user] }] });
  }
  return steps;
}

export function homeServerConfiguration(json: Record<string, any>, o: { client: string; port?: number; enginePort?: number }): { json: Record<string, any>; changed: string[] } {
  const next = structuredClone(json);
  const door = (next.frontDoor ??= {});
  const changed: string[] = [];
  if (door.network !== true) {
    door.network = true;
    changed.push("the front door opens to the home network");
  }
  if (!door.client) {
    door.client = o.client;
    changed.push("it serves the screens");
  }
  if (o.port !== undefined && (door.port ?? DEFAULT_PORT) !== o.port) {
    door.port = o.port;
    changed.push(`its port is ${o.port}`);
  }
  if (o.enginePort !== undefined && (next.engineMachine?.port ?? DEFAULT_ENGINE_PORT) !== o.enginePort) {
    next.engineMachine.port = o.enginePort;
    changed.push(`the engine's port is ${o.enginePort}`);
  }
  return { json: next, changed };
}

const out = (command: string, args: string[]) => {
  try {
    return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return undefined;
  }
};

export function readKvmAccess(): KvmAccess {
  const me = os.userInfo();
  const numbers = (text: string | undefined) => (text ?? "").split(/\s+/).filter(Boolean).map(Number);
  let kvm: Host["kvm"];
  try {
    const s = statSync("/dev/kvm");
    kvm = { uid: s.uid, gid: s.gid, mode: s.mode & 0o777, group: out("getent", ["group", String(s.gid)])?.split(":")[0] ?? String(s.gid) };
  } catch {
    kvm = undefined;
  }
  const pid = out("systemctl", ["show", `user@${me.uid}.service`, "--property=MainPID", "--value"]);
  let managerGroups: number[] | undefined;
  try {
    if (pid && pid !== "0") managerGroups = numbers(/^Groups:(.*)$/m.exec(readFileSync(`/proc/${pid}/status`, "utf8"))?.[1]);
  } catch {
    managerGroups = undefined;
  }
  return { user: me.username, uid: me.uid, kvm, groups: numbers(out("id", ["-G", me.username])), managerGroups };
}

export function readHost(pkg: ServerPackage): Host {
  const access = readKvmAccess();
  return {
    ...access,
    arch: process.arch,
    glibc: (process.report.getReport() as { header?: { glibcVersionRuntime?: string } }).header?.glibcVersionRuntime,
    manager: out("systemctl", ["--user", "show", "--property=Version", "--value"]) !== undefined,
    linger: existsSync(`/var/lib/systemd/linger/${access.user}`),
    memory: os.totalmem(),
    free: freeBytes(pkg.root),
  };
}

export const portFree = (port: number, host: string) => new Promise<boolean>((resolve) => {
  const s = net.createServer();
  s.once("error", () => resolve(false));
  s.listen(port, host, () => s.close(() => resolve(true)));
});

export const sudo = (c: RootCommand) => new Promise<number>((resolve) => {
  const child = spawn("sudo", c.argv, { stdio: "inherit" });
  child.once("error", () => resolve(127));
  child.once("exit", (code) => resolve(code ?? 1));
});

export interface SetupParts {
  pkg: ServerPackage;
  place: string;
  home: string;
  host: () => Host;
  say: (line: string) => void;
  terminal: () => Terminal | undefined;
  root: (c: RootCommand) => Promise<number>;
  jobs: ServiceManager;
  jobRuns: () => Promise<boolean>;
  restartJob: () => Promise<void>;
  version?: string;
  prepare: () => Promise<boolean>;
  portFree: (port: number, host: string) => Promise<boolean>;
  engineWaitMs?: number;
  pollMs?: number;
  steadyMs?: number;
  port?: number;
  enginePort?: number;
}

class Stopped extends Error {}


async function asRoot(p: SetupParts, steps: RootStep[], left: () => RootStep[], what: string, again: string): Promise<void> {
  p.say("");
  p.say(`${what} only root can do, each the smallest that works:`);
  for (const step of steps) {
    p.say(`  - ${step.why}`);
    for (const c of step.commands) p.say(`      ${shown(c, "sudo ")}`);
    if (step.undo) p.say(`    Undone by setup --remove: ${step.undo.map((c) => shown(c, "sudo ")).join(" && ")}`);
  }
  const t = p.terminal();
  let withSudo = false;
  if (t) {
    const answer = (await t.ask("Run these now with sudo? It asks for your password itself. [Y/n] ", { echo: true })).trim().toLowerCase();
    t.close();
    withSudo = answer === "" || answer === "y" || answer === "yes";
  }
  if (withSudo) {
    for (const step of steps) {
      for (const c of step.commands) {
        if ((await p.root(c)) !== 0) {
          p.say(`sudo did not run: ${shown(c)}`);
          withSudo = false;
          break;
        }
      }
      if (!withSudo) break;
    }
  }
  if (left().length === 0) return;
  p.say("");
  p.say("Ask someone with root on this server to run these, as root:");
  for (const step of left()) for (const c of step.commands) p.say(`  ${shown(c)}`);
  p.say(`setup goes on once they are done (Ctrl-C stops it; run ${again} again later).`);
  while (left().length) await sleep(p.pollMs ?? 2_000);
  p.say("Done.");
}

export async function setUp(p: SetupParts): Promise<void> {
  const { pkg, home, say } = p;
  const paths = homePaths(home);
  say(`Your Canvas setup: this server becomes a Your Canvas home (release ${pkg.list.version}).`);
  say("It checks that the server can run it, then asks once for the few steps only root can do, fetches and checks the");
  say("two disk images of this release, sets Your Canvas up to start with the server, and gives you a link that pairs");
  say(`your own device with it. Your data will be in ${home}.`);
  say("");

  const existing = existsSync(paths.configuration) ? readJson(paths.configuration) : undefined;
  const through = path.join(p.place, "current");
  if (typeof existing?.assistantEngine?.code === "string" && !existing.assistantEngine.code.startsWith(`${through}${path.sep}`)) {
    throw new Stopped(`The configuration at ${paths.configuration} does not name its release through ${through}: it was set up before releases had folders of their own. Remove Your Canvas (setup --remove) and set it up again.`);
  }
  const running = (await ask(paths.socket, "state", 3_000)) !== null;
  const port = p.port ?? existing?.frontDoor?.port ?? DEFAULT_PORT;
  const enginePort = p.enginePort ?? existing?.engineMachine?.port ?? DEFAULT_ENGINE_PORT;
  const busy = [];
  const mine = (n: number, held: number) => running && n === held;
  if (!mine(port, existing?.frontDoor?.port ?? DEFAULT_PORT) && !(await p.portFree(port, "0.0.0.0"))) {
    busy.push({ port, flag: "--port", what: "where your devices reach Your Canvas" });
  }
  if (!mine(enginePort, existing?.engineMachine?.port ?? DEFAULT_ENGINE_PORT) && !(await p.portFree(enginePort, "127.0.0.1"))) {
    busy.push({ port: enginePort, flag: "--engine-port", what: "the engine's own on this server" });
  }
  let host = p.host();
  const before = currentRelease(p.place);
  let copy: number | undefined;
  if (existing && before !== undefined && before !== pkg.list.version) {
    try {
      const c = parseConfiguration(existing, home);
      copy = copySize({ home, assistantEngineHome: c.assistantEngine.home, data: machineFor(c, home).data }) + COPY_MARGIN;
    } catch (error) {
      if (!(error instanceof ConfigurationError)) throw error;
    }
  }
  const found = checks(host, { images: imagesToFetch(pkg.list, pkg.root, pkg.place, pkg.keys).length, root: pkg.root, busy, copy });
  if (port === enginePort) found.push({ fine: false, says: `Ports: the front door and the engine cannot both have port ${port}: choose another with --port or --engine-port.` });
  for (const c of found) say(`${c.fine ? "  ok  " : "  NO  "}${c.says}`);
  if (found.some((c) => !c.fine)) throw new Stopped("setup stopped before changing anything on this server.");

  const needed = rootSteps(host);
  if (needed.length === 0) say("The steps only root can do are done already.");
  else {
    const made = readMade(p.place);
    for (const step of needed) if (step.keep) made[step.keep] = step.keep === "kvmGroup" ? host.kvm!.group : true;
    writeMade(p.place, made);
    await asRoot(p, needed, () => rootSteps((host = p.host())), "Next, the steps", "setup");
  }

  say("");
  if (!(await p.prepare())) throw new Stopped("setup stopped: not everything is ready, see above. What is there stays; run setup again once that is fixed.");

  say("");
  const old = currentRelease(p.place);
  const switching = old !== undefined && old !== pkg.list.version;
  if (old === undefined) pointCurrent(p.place, pkg.list.version);
  prepareHome(home);
  const first = existing ?? firstConfiguration(path.join(pkg.root, "yourcanvas-assistant-engine"), process.env, pkg);
  const { json, changed } = homeServerConfiguration(first, { client: pkg.client, port: p.port, enginePort: p.enginePort });
  let parsed;
  try {
    parsed = parseConfiguration(json, home);
  } catch (error) {
    if (error instanceof ConfigurationError) throw new Stopped(`The configuration at ${paths.configuration} is not valid: ${error.message} Fix it or move it away, then run setup again.`);
    throw error;
  }
  if (!existing || changed.length) {
    writeFileSync(paths.configuration, `${JSON.stringify(json, null, 2)}\n`, { mode: 0o600 });
    say(existing ? `The configuration changed: ${changed.join("; ")}.` : `Wrote the configuration for your home: ${paths.configuration}.`);
  } else say("The configuration is right already.");

  const job = async (again: boolean) => {
    const jobFile = existsSync(p.jobs.file) ? readFileSync(p.jobs.file, "utf8") : undefined;
    const runs = await p.jobRuns();
    if (jobFile !== p.jobs.content || !runs) {
      await p.jobs.install();
      if (runs) await p.restartJob();
      say("The job is in place: Your Canvas runs now, and starts with the server.");
    } else if (changed.length || again) {
      await p.restartJob();
      say(again ? `The job started again, with release ${pkg.list.version}.` : "The job started again, with the configuration.");
    } else say("The job runs already, and starts with the server.");
    say("Waiting for both engines to run (about a minute the first time on a Raspberry Pi)...");
  };
  const engines = () => waitForEngines(paths.socket, {
    version: switching ? p.version : undefined, waitMs: p.engineWaitMs ?? 600_000, pollMs: p.pollMs ?? 1_000, steadyMs: switching ? p.steadyMs ?? UPDATE_STEADY_MS : 0,
    logs: "what Your Canvas says: yourcanvas logs (and journalctl --user -u yourcanvas-supervisor)",
  });
  const began = Date.now();
  let started: Started;
  try {
    if (switching) {
      say(`Release ${pkg.list.version} takes over from release ${old}.`);
      started = await takeOver(pkg, {
        say, stop: async () => void await p.jobs.stop(), restart: () => job(true),
        wait: (back) => (back ? waitUntilServes(paths.socket, { version: pkg.list.version, back, waitMs: p.engineWaitMs ?? 900_000, pollMs: p.pollMs ?? 1_000 }) : engines()),
        copy: { home, assistantEngineHome: parsed.assistantEngine.home, data: machineFor(parsed, home).data },
      });
    } else {
      await job(false);
      started = await engines();
    }
  } catch (error) {
    throw new Stopped((error as Error).message);
  }
  if (started === "locked") throw new Stopped("This server is locked: encryption is on. Unlock it (yourcanvas unlock), then run setup again.");
  const waited = Math.round((Date.now() - began) / 1000);
  say(waited > 1 ? `Both engines run, after ${waited} s.` : "Both engines run.");
  say("");

  const link = await ask(paths.socket, "pairing-link", 30_000);
  if (!link?.ok) {
    if (/already paired/.test(link?.error ?? "")) {
      say("Your Canvas is set up. A device of yours is paired with it already, so setup shows no new pairing link.");
      say("Add another device from a paired one: Settings › Devices › Add a device.");
      return;
    }
    throw new Stopped(`No pairing link: ${link?.error ?? "the supervisor did not answer"}`);
  }
  say("Your Canvas is set up. Your pairing link, for your own device only (it holds a one-time code, share it with nobody):");
  say("");
  say(`  ${link.answer}`);
  say("");
  if (String(link.answer).endsWith("&trust=ca")) {
    say("Open it on your computer, in a browser, or paste it on the Your Canvas app's pairing screen. The link works once,");
    say("for ten minutes; run setup again for a new one. Further devices you add from a paired one.");
    return;
  }
  say("Open it on your computer, in a browser, or paste it on the Your Canvas app's pairing screen. The browser warns once");
  say("about this server's own certificate: go on when its SHA-256 fingerprint is the certificate= in the link. The link");
  say("works once, for ten minutes; run setup again for a new one. Further devices you add from a paired one.");
}

export async function remove(p: SetupParts): Promise<void> {
  const { pkg, home, say } = p;
  let host = p.host();
  const made = readMade(p.place);
  const undo = undoSteps(host, made);
  const releases = existsSync(p.place);
  say("Remove Your Canvas from this server: it stops, its job goes, and with it what setup put on this server:");
  say(`  - the job that starts it with the server${existsSync(p.jobs.file) ? "" : " (there is none)"}`);
  if (releases) say(`  - its releases, with their disk images, in ${p.place}`);
  if (undo.length) say("  - the steps it made as root, undone as shown below");
  say(`Your home, with your data (your sites' sessions, sign-ins, tasks, conversations), stays: ${home}.`);
  const t = p.terminal();
  if (!t) throw new Stopped("setup --remove asks you to confirm, so it runs in a terminal only. Nothing was removed.");
  const answer = (await t.ask("Remove it? [y/N] ", { echo: true })).trim().toLowerCase();
  t.close();
  if (answer !== "y" && answer !== "yes") throw new Stopped("Nothing was removed.");
  if (existsSync(p.jobs.file)) say(await p.jobs.uninstall());
  if (undo.length) {
    await asRoot(p, undo, () => undoSteps((host = p.host()), made), "Then the steps", "setup --remove");
  }
  if (releases) {
    rmSync(p.place, { recursive: true, force: true });
    say(`Removed its releases from ${p.place}.`);
  }
  say("");
  say(`Your Canvas is removed. Your data stays in ${home}; to remove it too: rm -rf '${home}'.`);
  if (!pkg.place) say(`The package stays as you unpacked it, in ${pkg.root}; remove it when you like: rm -rf '${pkg.root}'.`);
}

export { Stopped };

function readJson(file: string): Record<string, any> {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new Stopped(`The configuration at ${file} is not valid JSON. Fix it or move it away, then run setup again.`);
  }
}
