import { compareVersions } from "@yourcanvas/protocol/release";
import { PROTOCOL, PROTOCOL_HEADER } from "@yourcanvas/protocol/signing";
import assert from "node:assert/strict";
import https from "node:https";
import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { homePaths } from "../src/home.ts";
import { readCopy } from "../src/update-copy.ts";
import type { ServerPackage } from "../src/server-package.ts";
import { serviceManager } from "../src/service.ts";
import { VERSION } from "../src/version.ts";
import {
  checks, homeServerConfiguration, intoPlace, jobOpensKvm, kvmRefusal, macRefusal, readMade, remove, rootSteps, setUp, shown, undoSteps,
  type Host, type RootCommand, type SetupParts,
} from "../src/setup.ts";
import { newKey } from "../src/signing.ts";
import { startSupervisor, type Supervisor } from "../src/supervisor.ts";
import { testConfiguration, testDir, until } from "./support/home.ts";
import { standInMachine } from "./support/stand-in-machine.ts";

const KVM = { uid: 0, gid: 109, group: "kvm", mode: 0o660 };

const bare = (change: Partial<Host> = {}): Host => ({
  arch: "arm64", glibc: "2.35", user: "anna", uid: 1001, kvm: KVM, groups: [1001, 27], managerGroups: [1001, 27], manager: true,
  linger: false, memory: 3_972_808_704, free: 400e9, ...change,
});

const says = (h: Host, o: Partial<Parameters<typeof checks>[1]> = {}) =>
  checks(h, { images: 2, root: "/home/anna/yourcanvas-server", busy: [], ...o }).map((c) => `${c.fine ? "ok" : "NO"} ${c.says}`);

test("on a bare Pi every check is fine, each in a sentence", () => {
  assert.deepEqual(says(bare()), [
    "ok Processor: 64-bit ARM, as this package is for. Fine.",
    "ok C library: glibc 2.35. Fine.",
    "ok Virtualisation: /dev/kvm is there. Fine.",
    "ok Memory: 4.0 GB. Fine.",
    "ok Free disk: 400.0 GB where the package is; it needs 4.0 GB. Fine.",
    "ok Your service manager (systemd) answers. Fine.",
  ]);
});

test("each check that fails says why and what to do", () => {
  const no = (h: Host, o = {}) => says(h, o).filter((s) => s.startsWith("NO"));
  assert.deepEqual(no(bare({ glibc: "2.31" })), ["NO C library: glibc 2.31, older than the 2.34 Your Canvas needs; Ubuntu 22.04 and Debian 12 and later have it."]);
  assert.deepEqual(no(bare({ glibc: undefined })), ["NO C library: this system has no glibc; Your Canvas needs glibc 2.34 or later, as Ubuntu 22.04 and Debian 12 and later have."]);
  assert.match(no(bare({ kvm: undefined }))[0]!, /^NO Virtualisation: this server has no \/dev\/kvm, so it cannot run the two small virtual machines Your Canvas works in\. Turn virtualisation on in its firmware/);
  assert.match(no(bare({ kvm: { ...KVM, gid: 0, group: "root", mode: 0o600 } }))[0]!, /^NO Virtualisation: \/dev\/kvm opens for root only on this server/);
  assert.deepEqual(no(bare({ memory: 2_000_000_000 })), ["NO Memory: 2.0 GB; Your Canvas needs a server with 4 GB or more (a Raspberry Pi 4 or 5 with 4 GB will do)."]);
  assert.deepEqual(no(bare({ free: 2.5e9 })), ["NO Free disk: 2.5 GB where the package is (/home/anna/yourcanvas-server), and it needs 4.0 GB: about 3 GB for the two images and 1 GB for your data to start with. Free some, or unpack the package on a larger disk."]);
  assert.deepEqual(no(bare({ free: 2.5e9 }), { images: 0 }), []);
  assert.deepEqual(no(bare({ free: 2.4e9 }), { images: 1 }), ["NO Free disk: 2.4 GB where the package is (/home/anna/yourcanvas-server), and it needs 2.5 GB: about 1.5 GB for one image and 1 GB for your data to start with. Free some, or unpack the package on a larger disk."]);
  assert.deepEqual(no(bare({ free: 2.5e9 }), { images: 1 }), []);
  assert.deepEqual(no(bare({ free: 5.5e9 }), { copy: 2.8e9 }), ["NO Free disk: 5.5 GB where the package is (/home/anna/yourcanvas-server), and it needs 5.8 GB: about 3 GB for the two images and 2.8 GB for a copy of your data before the update. Free some, or unpack the package on a larger disk."]);
  assert.deepEqual(no(bare({ free: 2.5e9 }), { images: 0, copy: 2.8e9 }), ["NO Free disk: 2.5 GB where the package is (/home/anna/yourcanvas-server), and it needs 2.8 GB for a copy of your data before the update. Free some, or unpack the package on a larger disk."]);
  assert.deepEqual(no(bare({ free: 4.5e9 }), { copy: 1e9 }), [], "a clone costs nothing but the margin");
  assert.deepEqual(no(bare({ manager: false })), ["NO Your service manager (systemd --user) does not answer in this shell. Log in as anna yourself, over ssh or at the server's screen, not with su or sudo, and run setup there."]);
  assert.deepEqual(no(bare({ uid: 0, user: "root" })), ["NO You run setup as root: run it as the person whose Your Canvas this is, logged in as yourself. It asks for root where it needs it."]);
  assert.deepEqual(no(bare(), { busy: [{ port: 7443, flag: "--port", what: "where your devices reach Your Canvas" }] }), ["NO Port 7443, where your devices reach Your Canvas, is in use by another program: choose another with --port <number>."]);
  assert.deepEqual(no(bare({ kvm: { ...KVM, gid: 0, group: "root", mode: 0o666 } })), []);
});

const commands = (h: Host) => rootSteps(h).flatMap((s) => s.commands.map((c) => shown(c, "sudo ")));

test("the root steps are those the system still needs and no more", () => {
  assert.deepEqual(commands(bare()), ["sudo gpasswd -a anna kvm", "sudo loginctl enable-linger anna", "sudo systemctl restart user@1001.service"]);
  assert.deepEqual(commands(bare({ groups: [1001, 109], linger: true })), ["sudo systemctl restart user@1001.service"]);
  assert.deepEqual(commands(bare({ groups: [1001, 109], managerGroups: [1001, 109], linger: true })), []);
  assert.deepEqual(commands(bare({ kvm: { ...KVM, mode: 0o666 }, linger: true })), []);
  assert.deepEqual(rootSteps(bare()).map((s) => s.undo?.map((c) => shown(c)).join(" && ")), ["gpasswd -d anna kvm", "loginctl disable-linger anna", undefined]);
});

test("install from a checkout stops where the job could not open /dev/kvm, with setup's root commands for it", () => {
  const why = "Your service manager runs the job, and it cannot open /dev/kvm. The engine machine would not start.\nRun this as root, then install again.\n";
  assert.equal(kvmRefusal(bare()), `${why}  sudo gpasswd -a anna kvm\n  sudo systemctl restart user@1001.service`);
  assert.equal(kvmRefusal(bare({ groups: [1001, 109] })), `${why}  sudo systemctl restart user@1001.service`);
  assert.equal(kvmRefusal(bare({ groups: [1001, 109], managerGroups: [1001, 109] })), undefined);
  assert.equal(kvmRefusal(bare({ kvm: { ...KVM, mode: 0o666 } })), undefined);
});

test("install asks the service manager itself first: an ACL on /dev/kvm (uaccess, setfacl) lets the job open it without the group", async () => {
  const asked: string[][] = [];
  const answer = (code: number) => async (command: string, args: string[]) => (asked.push([command, ...args]), { code, stdout: "", stderr: "" });
  assert.equal(await jobOpensKvm(answer(0)), true);
  assert.equal(await jobOpensKvm(answer(1)), false);
  assert.deepEqual(asked[0], ["systemd-run", "--user", "--wait", "--quiet", "--collect", "--", "/bin/sh", "-c", "test -r /dev/kvm && test -w /dev/kvm"]);
});

test("install on a Mac stops before macOS 26 and on an Intel processor, as the app does", () => {
  assert.equal(macRefusal("arm64", "25.0.0"), undefined);
  assert.equal(macRefusal("arm64", "26.1.0"), undefined);
  assert.equal(macRefusal("arm64", "24.6.0"), "A home needs macOS 26 or newer. Update macOS, then install again.");
  assert.equal(macRefusal("x64", "25.0.0"), "This Mac has an Intel processor. A home needs a Mac with Apple silicon.");
});

test("--remove undoes only the root steps setup made that are still in place", () => {
  const done = bare({ groups: [1001, 109], linger: true });
  const undo = (h: Host, made: object) => undoSteps(h, made).flatMap((s) => s.commands.map((c) => shown(c)));
  assert.deepEqual(undo(done, { kvmGroup: "kvm", linger: true }), ["gpasswd -d anna kvm", "loginctl disable-linger anna"]);
  assert.deepEqual(undo(done, {}), []);
  assert.deepEqual(undo(bare(), { kvmGroup: "kvm", linger: true }), []);
});

test("the configuration of a home server: the front door on the network, no names of its own, the screens; nothing twice", () => {
  const first = { engineMachine: { kind: "krun" }, frontDoor: { port: 7443, network: false, names: [], client: null } };
  const o = { client: "/home/anna/yourcanvas-server/client" };
  const { json, changed } = homeServerConfiguration(first, o);
  assert.deepEqual(json.frontDoor, { port: 7443, network: true, names: [], client: "/home/anna/yourcanvas-server/client" });
  assert.deepEqual(changed, ["the front door opens to the home network", "it serves the screens"]);
  assert.deepEqual(homeServerConfiguration(json, o).changed, []);
  const own = { ...json, frontDoor: { ...json.frontDoor, names: ["home.example"] } };
  assert.deepEqual(homeServerConfiguration(own, o).json.frontDoor.names, ["home.example"]);
  const ports = homeServerConfiguration(json, { ...o, port: 7543, enginePort: 7210 });
  assert.deepEqual([ports.json.frontDoor.port, ports.json.engineMachine.port, ports.changed], [7543, 7210, ["its port is 7543", "the engine's port is 7210"]]);
});

function fakePackage(dir: string, images = true, version = "1.2.3"): ServerPackage {
  const place = path.join(dir, "runtime");
  const root = path.join(place, version);
  for (const f of ["machine/bin/x", "agentvm/bin/x", "client/index.html"]) {
    mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    writeFileSync(path.join(root, f), "");
  }
  if (images) for (const f of ["machine/engine-root.img", "agentvm/agent-root.img"]) {
    mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    writeFileSync(path.join(root, f), "");
  }
  mkdirSync(path.join(root, "yourcanvas-assistant-engine", "src"), { recursive: true });
  writeFileSync(path.join(root, "yourcanvas-assistant-engine", "src", "main.ts"), "");
  writeFileSync(path.join(root, "manifest.json"), "{}");
  const list = { version, releases: `https://releases.invalid/v${version}`, addresses: [`https://releases.invalid/v${version}`], files: [], urgent: false };
  return { root, list, machine: path.join(root, "machine"), agentVm: path.join(root, "agentvm"), client: path.join(root, "client"), place, keys: [] };
}

function server(t: TestContext, dir: string, host: Host, answers: string[], pkg = fakePackage(dir)) {
  const home = path.join(dir, "home");
  const lines: string[] = [];
  const rootRan: string[] = [];
  const systemctl: string[] = [];
  let supervisor: Supervisor | undefined;
  let port = 0;
  let enabled = false;
  const run = async (command: string, args: string[]) => {
    systemctl.push([command, ...args].join(" "));
    if (args.includes("enable")) enabled = true;
    if (args.includes("disable")) enabled = false;
    if (args.includes("--now")) {
      if (enabled && !supervisor) {
        const configuration = testConfiguration(dir);
        port = configuration.frontDoor.port;
        supervisor = await startSupervisor({ home, configuration, machine: standInMachine(dir), updates: { steadyMs: 50, everyMs: 20, outside: null } });
      }
      if (!enabled) await supervisor?.stop(), (supervisor = undefined);
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  t.after(() => supervisor?.stop());
  const root = async (c: RootCommand) => {
    rootRan.push(shown(c));
    const [cmd, ...a] = c.argv;
    if (cmd === "gpasswd" && a[0] === "-a") host.groups.push(host.kvm!.gid);
    if (cmd === "gpasswd" && a[0] === "-d") host.groups = host.groups.filter((g) => g !== host.kvm!.gid);
    if (cmd === "loginctl") host.linger = a[0] === "enable-linger";
    if (cmd === "systemctl") host.managerGroups = [...host.groups];
    return 0;
  };
  const parts = (): SetupParts => ({
    pkg, place: pkg.place!, home, host: () => structuredClone(host), say: (line) => lines.push(line), root,
    terminal: () => ({ ask: async () => answers.shift() ?? "", close() {} }),
    jobs: serviceManager("linux", { home, run, dir: path.join(dir, "systemd"), pathVariable: "/usr/bin:/bin", node: "/n/node", main: "/n/main.ts" }),
    jobRuns: async () => enabled && supervisor !== undefined,
    restartJob: async () => void systemctl.push("restart"),
    prepare: async () => (lines.push("prepare: ready"), true),
    portFree: async () => true,
    pollMs: 10,
  });
  const pair = (code: string) => new Promise<{ status: number }>((resolve, reject) => {
    const req = https.request({ host: "127.0.0.1", port, path: "/supervisor/pair", method: "POST", ca: readFileSync(homePaths(home).certificate, "utf8"), servername: "localhost", headers: { host: `127.0.0.1:${port}`, [PROTOCOL_HEADER]: String(PROTOCOL) } }, (res) => {
      res.resume();
      res.on("end", () => resolve({ status: res.statusCode! }));
    });
    req.on("error", reject);
    req.end(JSON.stringify({ name: "phone", publicKey: newKey().publicKey, code }));
  });
  return { pkg, home, lines, rootRan, systemctl, parts, pair, supervisor: () => supervisor };
}

test("setup on a bare server: the checks, the root steps with sudo, prepare, the configuration, the job and a link; run again it changes nothing and gives no second link once a device is paired", async (t) => {
  const dir = testDir(t);
  const host = bare();
  const s = server(t, dir, host, ["y"]);
  await setUp(s.parts());
  assert.deepEqual(s.rootRan, ["gpasswd -a anna kvm", "loginctl enable-linger anna", "systemctl restart user@1001.service"]);
  assert.deepEqual(readMade(s.pkg.place!), { kvmGroup: "kvm", linger: true });
  const out = s.lines.join("\n");
  assert.match(out, /^Your Canvas setup: this server becomes a Your Canvas home \(release 1\.2\.3\)\./);
  assert.ok(out.indexOf("  ok  Memory") < out.indexOf("Next, the steps only root can do"), "the checks come first");
  assert.match(out, /You join the group kvm, which opens \/dev\/kvm[^\n]*\n {6}sudo gpasswd -a anna kvm\n {4}Undone by setup --remove: sudo gpasswd -d anna kvm/);
  assert.match(out, /Wrote the configuration for your home/);
  const configuration = JSON.parse(readFileSync(homePaths(s.home).configuration, "utf8"));
  const current = path.join(s.pkg.place!, "current");
  assert.equal(readlinkSync(current), "1.2.3", "the first release is current before its configuration names it");
  assert.deepEqual(configuration.frontDoor, { port: 7443, network: true, names: [], client: path.join(current, "client") });
  assert.equal(configuration.assistantEngine.code, path.join(current, "yourcanvas-assistant-engine"));
  assert.match(out, /The job is in place: Your Canvas runs now, and starts with the server\./);
  const code = /\n {2}https:\/\/127\.0\.0\.1:\d+\/#code=([A-Z0-9]{5}(?:-[A-Z0-9]{5}){3})&certificate=[0-9a-f]{64}\n/.exec(out)?.[1];
  assert.ok(code, out);
  assert.match(out, /Open it on your computer, in a browser, or paste it on the Your Canvas app's pairing screen\./);
  assert.match(readFileSync(s.parts().jobs.file, "utf8"), /ExecStart="\/n\/node" "\/n\/main\.ts" "run" "--home"/);

  assert.equal((await s.pair(code)).status, 201);
  const before = statSync(homePaths(s.home).configuration).mtimeMs;
  s.lines.length = 0;
  s.rootRan.length = 0;
  const calls = s.systemctl.length;
  await setUp(s.parts());
  const again = s.lines.join("\n");
  assert.deepEqual(s.rootRan, []);
  assert.equal(s.systemctl.length, calls, "the job is left as it is");
  assert.equal(statSync(homePaths(s.home).configuration).mtimeMs, before);
  for (const line of ["The steps only root can do are done already.", "The configuration is right already.", "The job runs already, and starts with the server.",
    "Your Canvas is set up. A device of yours is paired with it already, so setup shows no new pairing link.",
    "Add another device from a paired one: Settings › Devices › Add a device."]) assert.ok(again.includes(line), line);
  assert.doesNotMatch(again, /#code=/);
});

test("without sudo setup shows the commands for someone with root, and goes on once they are done", async (t) => {
  const dir = testDir(t);
  const host = bare({ groups: [1001, 109], managerGroups: [1001, 109] });
  const s = server(t, dir, host, ["n"]);
  setTimeout(() => (host.linger = true), 100);
  await setUp(s.parts());
  assert.deepEqual(s.rootRan, []);
  const out = s.lines.join("\n");
  assert.match(out, /Ask someone with root on this server to run these, as root:\n {2}loginctl enable-linger anna\nsetup goes on once they are done/);
  assert.match(out, /#code=/);
  assert.deepEqual(readMade(s.pkg.place!), { linger: true });
});

test("an interrupted root step is still kept for --remove; the front door and the engine never share a port", async (t) => {
  const dir = testDir(t);
  const host = bare();
  const s = server(t, dir, host, ["y"]);
  const parts = s.parts();
  parts.root = async (c) => (c.argv[0] === "gpasswd" ? (host.groups.push(109), 0) : 1);
  const waiting = setUp(parts);
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(readMade(s.pkg.place!), { kvmGroup: "kvm", linger: true }, "kept before the steps ran");
  host.linger = true;
  host.managerGroups = [...host.groups];
  await waiting;
  const clash = server(t, testDir(t), bare(), ["y"]);
  await assert.rejects(setUp({ ...clash.parts(), port: 7110 }), /setup stopped before changing anything/);
  assert.match(clash.lines.join("\n"), /NO  Ports: the front door and the engine cannot both have port 7110/);
});

test("a home set up before releases had folders of their own is refused before anything changes", async (t) => {
  const dir = testDir(t);
  const s = server(t, dir, bare(), ["y"]);
  mkdirSync(s.home, { recursive: true });
  writeFileSync(homePaths(s.home).configuration, JSON.stringify({ assistantEngine: { code: path.join(dir, "yourcanvas-server", "yourcanvas-assistant-engine") } }));
  await assert.rejects(setUp(s.parts()), /does not name its release through .*current: it was set up before releases had folders of their own\. Remove Your Canvas \(setup --remove\) and set it up again\./);
  assert.deepEqual([s.rootRan, s.systemctl, existsSync(path.join(s.pkg.place!, "current"))], [[], [], false]);
});

test("a check that fails stops setup before it changes anything", async (t) => {
  const dir = testDir(t);
  const s = server(t, dir, bare({ kvm: undefined }), ["y"]);
  await assert.rejects(setUp(s.parts()), /setup stopped before changing anything on this server\./);
  assert.deepEqual([s.rootRan, s.systemctl, existsSync(s.home), existsSync(path.join(s.pkg.place!, "setup.json")), existsSync(path.join(s.pkg.place!, "current"))], [[], [], false, false, false]);
  assert.ok(!s.lines.includes("prepare: ready"));
});

test("setup --remove takes away the job, the releases with their images and the root steps setup made, and keeps the home", async (t) => {
  const dir = testDir(t);
  const host = bare();
  const s = server(t, dir, host, ["y", "yes", "y"]);
  await setUp(s.parts());
  s.lines.length = 0;
  s.rootRan.length = 0;
  await remove(s.parts());
  const out = s.lines.join("\n");
  assert.equal(s.supervisor(), undefined, "it stopped");
  assert.equal(existsSync(s.parts().jobs.file), false);
  assert.equal(existsSync(s.pkg.place!), false, "every release, with its images");
  assert.match(out, new RegExp(`Removed its releases from ${s.pkg.place}\\.`));
  assert.deepEqual(s.rootRan, ["gpasswd -d anna kvm", "loginctl disable-linger anna"]);
  assert.deepEqual(readMade(s.pkg.place!), {});
  assert.ok(existsSync(homePaths(s.home).configuration), "the home stays");
  assert.match(out, new RegExp(`Your home, with your data \\(your sites' sessions, sign-ins, tasks, conversations\\), stays: ${s.home}\\.`));
  assert.match(out, /Your Canvas is removed\. Your data stays in .+; to remove it too: rm -rf '.+'\./);
});

test("setup --remove asks first, and removes nothing without a yes", async (t) => {
  const dir = testDir(t);
  const s = server(t, dir, bare(), ["y", "no"]);
  await setUp(s.parts());
  await assert.rejects(remove(s.parts()), /^Error: Nothing was removed\.$/);
  assert.ok(existsSync(s.parts().jobs.file));
  assert.ok(existsSync(path.join(s.pkg.root, "machine/engine-root.img")));
});

test("setup from a newer release's package: its images beside the old release, `current` moved, the job started again once, the old release and the copy kept as the way back once it checked itself", async (t) => {
  const dir = testDir(t);
  const host = bare({ groups: [1001, 109], managerGroups: [1001, 109], linger: true });
  const old = compareVersions(VERSION, "1.2.3") > 0 ? "1.2.3" : "0.0.0-0";
  const first = server(t, dir, host, ["y"], fakePackage(dir, true, old));
  await setUp(first.parts());
  const place = first.pkg.place!;
  const next = fakePackage(dir, true, VERSION);
  const s = server(t, dir, host, [], next);
  const parts = { ...s.parts(), jobRuns: first.parts().jobRuns, restartJob: async () => void s.systemctl.push("restart"), version: VERSION, steadyMs: 50 };
  await setUp(parts);
  const out = s.lines.join("\n");
  assert.match(out, new RegExp(`Release ${next.list.version} takes over from release ${old.replace(/\./g, "\\.")}\\.`));
  assert.match(out, new RegExp(`The job started again, with release ${next.list.version.replace(/\./g, "\\.")}\\.`));
  assert.deepEqual(s.systemctl, [`systemctl --user stop ${parts.jobs.name}`, "restart"], "stopped for the copy, then started again once");
  await until(() => readCopy(s.home)?.runs === true);
  assert.equal(readlinkSync(path.join(place, "current")), next.list.version);
  assert.deepEqual(readdirSync(place).filter((f) => !f.startsWith(".") && f !== "setup.json").sort(), [old, "current", next.list.version].sort(), "the old release stays");
  assert.match(out, new RegExp(`Release ${next.list.version.replace(/\./g, "\\.")} runs\\. Release ${old.replace(/\./g, "\\.")} and a copy of your data stay 7 days as the way back`));
});

test("a newer release that does not start puts `current` back and starts the job again: the old release runs as before, and the new one's folder stays", async (t) => {
  const dir = testDir(t);
  const host = bare({ groups: [1001, 109], managerGroups: [1001, 109], linger: true });
  const first = server(t, dir, host, ["y"]);
  await setUp(first.parts());
  const place = first.pkg.place!;
  const next = fakePackage(dir, true, "1.2.4");
  const s = server(t, dir, host, [], next);
  const restarts: string[] = [];
  const parts = { ...s.parts(), jobRuns: first.parts().jobRuns, restartJob: async () => void restarts.push(readlinkSync(path.join(place, "current"))), version: "1.2.4", engineWaitMs: 300 };
  await assert.rejects(setUp(parts), /The update to release 1\.2\.4 did not start, so release 1\.2\.3 runs as before, with your data as it was\. Its folder stays for a look: .*1\.2\.4$/);
  assert.deepEqual(restarts, ["1.2.4", "1.2.3"], "started again with the new release, then with the old");
  assert.equal(readlinkSync(path.join(place, "current")), "1.2.3");
  assert.ok(existsSync(path.join(place, "1.2.3", "machine", "engine-root.img")) && existsSync(path.join(place, "1.2.4")));
  assert.match(s.lines.join("\n"), /Release 1\.2\.4 did not start: It did not say within 0 minutes that both engines run\./);
});

test("setup from the package as unpacked copies it into its place first, once, without what setup keeps there", (t) => {
  const dir = testDir(t);
  const unpacked = fakePackage(path.join(dir, "download"));
  const pkg = { ...unpacked, place: undefined };
  const place = path.join(dir, "share", "runtime");
  const copied = intoPlace(pkg, place);
  assert.equal(copied, path.join(place, "1.2.3"));
  assert.ok(existsSync(path.join(copied, "yourcanvas-assistant-engine", "src", "main.ts")));
  writeFileSync(path.join(copied, "marker"), "");
  assert.equal(intoPlace(pkg, place), copied);
  assert.ok(existsSync(path.join(copied, "marker")), "copied once");
  assert.deepEqual(readdirSync(place), ["1.2.3"], "no copy left half-way, no `current` yet");
});

const SETUP = fileURLToPath(new URL("../package/setup", import.meta.url));
const NODE = "yourcanvas-server/node/bin/node";

async function script(t: TestContext, o: { node: "aarch64" | "x86_64"; uname: string; bits?: string; glibc?: string; fails?: string }, args = ["--remove"]) {
  const dir = realpathSync(testDir(t));
  const pkg = path.join(dir, "yourcanvas-server");
  const bin = path.join(dir, "bin");
  mkdirSync(path.join(pkg, "node", "bin"), { recursive: true });
  mkdirSync(bin);
  writeFileSync(path.join(pkg, "setup"), readFileSync(SETUP));
  // An ELF's machine is at byte 18: 183 for 64-bit ARM, 62 for x86-64. This stand-in is a shell script too.
  const header = Buffer.from("#!/bin/sh\n#xxxxxxx..\n");
  header.writeUInt16LE(o.node === "aarch64" ? 183 : 62, 18);
  const fails = o.fails ? `printf '%s\\n' '${o.fails}' >&2; exit 127\n` : "";
  writeFileSync(path.join(pkg, "node", "bin", "node"), Buffer.concat([header, Buffer.from(`${fails}echo "node $*"\n`)]), { mode: 0o755 });
  writeFileSync(path.join(bin, "uname"), `#!/bin/sh\necho ${o.uname}\n`, { mode: 0o755 });
  writeFileSync(path.join(bin, "getconf"), `#!/bin/sh\ncase $1 in LONG_BIT) echo ${o.bits ?? 64} ;; GNU_LIBC_VERSION) ${o.glibc ? `echo "glibc ${o.glibc}"` : "exit 1"} ;; esac\n`, { mode: 0o755 });
  chmodSync(path.join(pkg, "setup"), 0o755);
  try {
    const { stdout, stderr } = await promisify(execFile)("sh", [path.join(pkg, "setup"), ...args], { env: { PATH: `${bin}:/usr/bin:/bin` } });
    return { code: 0, stdout, stderr, pkg };
  } catch (error) {
    const e = error as { code: number; stdout: string; stderr: string };
    return { code: e.code, stdout: e.stdout, stderr: e.stderr, pkg };
  }
}

test("the package's setup stops, in a sentence, on a processor or C library its programs cannot run on; else it runs the supervisor's setup", async (t) => {
  const stopped = "Your Canvas setup stopped before changing anything on this server:\n";
  const cases: [Parameters<typeof script>[1], string][] = [
    [{ node: "aarch64", uname: "x86_64", glibc: "2.35" }, "This package is for a 64-bit ARM processor, and this server has a 64-bit Intel or AMD one: take the package for linux-x64."],
    [{ node: "x86_64", uname: "aarch64", glibc: "2.35" }, "This package is for a 64-bit Intel or AMD processor, and this server has a 64-bit ARM one: take the package for linux-arm64."],
    [{ node: "aarch64", uname: "armv7l", glibc: "2.35" }, "This server's processor (armv7l) is not one Your Canvas runs on: it needs 64-bit ARM (such as a Raspberry Pi 4 or 5) or 64-bit Intel or AMD."],
    [{ node: "aarch64", uname: "aarch64", bits: "32", glibc: "2.35" }, "This server runs a 32-bit system on its 64-bit processor: Your Canvas needs a 64-bit one (on a Raspberry Pi, Ubuntu Server or Raspberry Pi OS for arm64)."],
    [{ node: "aarch64", uname: "aarch64" }, "This server's system has no glibc (it may be Alpine, which has musl): Your Canvas needs glibc 2.34 or later, as Ubuntu 22.04 and Debian 12 and later have."],
    [{ node: "aarch64", uname: "aarch64", glibc: "2.31" }, "This server's C library is glibc 2.31, older than the 2.34 Your Canvas needs: Ubuntu 22.04 and Debian 12 and later have it."],
    [{ node: "x86_64", uname: "x86_64", glibc: "2.39", fails: `${NODE}: error while loading shared libraries: libatomic.so.1: cannot open shared object file: No such file or directory` },
      "This server lacks libatomic.so.1, which the package's Node needs: install it (on Ubuntu or Debian: sudo apt install libatomic1), then run setup again."],
    [{ node: "x86_64", uname: "x86_64", glibc: "2.39", fails: `${NODE}: error while loading shared libraries: libstdc++.so.6: cannot open shared object file: No such file or directory` },
      "This server lacks libstdc++.so.6, which the package's Node needs: install the system package that has it, then run setup again."],
    [{ node: "x86_64", uname: "x86_64", glibc: "2.39", fails: "Illegal instruction" }, "The package's Node does not start on this server: Illegal instruction"],
  ];
  for (const [o, sentence] of cases) {
    const r = await script(t, o);
    assert.deepEqual([r.code, r.stderr, r.stdout], [1, `${stopped}${sentence}\n`, ""], JSON.stringify(o));
  }
  for (const glibc of ["2.34", "2.40", "3.0"]) {
    const r = await script(t, { node: "x86_64", uname: "x86_64", glibc });
    assert.deepEqual([r.code, r.stdout], [0, `node ${r.pkg}/yourcanvas-supervisor/src/main.ts setup --remove\n`], glibc);
  }
});

test("the package's setup gives its help before the checks, where its Node starts", async (t) => {
  const wrong = await script(t, { node: "aarch64", uname: "x86_64" }, ["--port", "8443", "--help"]);
  assert.deepEqual([wrong.code, wrong.stdout], [0, `node ${wrong.pkg}/yourcanvas-supervisor/src/main.ts setup --port 8443 --help\n`]);
  const dead = await script(t, { node: "x86_64", uname: "x86_64", glibc: "2.39", fails: "Illegal instruction" }, ["-h"]);
  assert.deepEqual([dead.code, dead.stderr], [1, "Your Canvas setup stopped before changing anything on this server:\nThe package's Node does not start on this server: Illegal instruction\n"]);
});
