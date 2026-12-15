import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { closeSync, constants, existsSync, ftruncateSync, mkdirSync, openSync, readSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import type { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { socketFolder } from "@yourcanvas/protocol/socket-folder";
import { prepareSocketFolder, removeSocketFolder } from "../src/home.ts";
import { cappedWriter, MAX_BYTES } from "../src/operator-log.ts";

export const VMNET_HELPER = "/opt/homebrew/opt/vmnet-helper/libexec/vmnet-helper";
const PASST_NETWORK = { address: "10.0.2.15", gateway: "10.0.2.2", prefix: 24 };
export const DATA_DISK_BYTES = 16 * 1024 ** 3;
const CONSOLE_KEEP_BYTES = 10 * 1024 ** 2;
/** libkrun connects to the service's socket when the guest dials CID 2. */
const FIRST_SERVICE_VSOCK = 6000;
const LOGINS_VSOCK = 5002;

export interface MachineFiles {
  launcher: string;
  root: string;
  data: string;
  engine: string;
  dir: string;
  cpus?: number;
  memoryMiB?: number;
  networkHelper?: NetworkHelper;
  launcherMaxBytes?: number;
  consoleMaxBytes?: number;
}

export interface NetworkHelper {
  kind: "vmnet-helper" | "passt";
  path: string;
}

function onPath(name: string, env: NodeJS.ProcessEnv = process.env): string | null {
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    const file = path.join(dir || ".", name);
    if (path.isAbsolute(file) && existsSync(file)) return file;
  }
  return null;
}

export function networkHelper(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, launcher?: string): NetworkHelper {
  const kind = platform === "darwin" ? "vmnet-helper" : "passt";
  const beside = launcher && path.join(path.dirname(launcher), kind);
  if (beside && existsSync(beside)) return { kind, path: beside };
  return { kind, path: kind === "vmnet-helper" ? VMNET_HELPER : onPath("passt", env) ?? "/usr/bin/passt" };
}

function passtArgs(socket: string): string[] {
  const { address, gateway, prefix } = PASST_NETWORK;
  return [
    "--foreground", "--quiet", "--one-off", "--socket", socket, "--ipv4-only", "--mtu", "1500",
    "--address", address, "--netmask", String(prefix), "--gateway", gateway,
    "--tcp-ports", "none", "--udp-ports", "none", "--map-host-loopback", "none", "--dns-forward", gateway,
  ];
}

export interface MachineOptions extends MachineFiles {
  port: number;
  allowHosts?: readonly string[];
  timeZone?: string;
  language?: string;
  network?: boolean;
  hostServices?: readonly HostService[];
  testGalleryKeys?: readonly string[];
  clockStart?: number;
  logins?: string;
  hostKey?: string;
  signal?: AbortSignal;
}

export interface HostService {
  name: string;
  port: number;
  socket: string;
}

export interface Exit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

export interface RunningMachine {
  url: string;
  exited: Promise<Exit>;
  stop(): Promise<Exit>;
  kill(): Promise<Exit>;
}

export const machineUrl = (port: number) => `http://127.0.0.1:${port}`;

export const machinePaths = (dir: string) => ({
  api: path.join(socketFolder("supervisor", dir), "api.sock"), control: path.join(socketFolder("supervisor", dir), "control.sock"), net: path.join(socketFolder("supervisor", dir), "net.sock"),
  consolePipe: path.join(socketFolder("supervisor", dir), "console.pipe"),
  console: path.join(dir, "console.log"), launcher: path.join(dir, "launcher.log"),
});

export function ensureDataDisk(file: string, bytes = DATA_DISK_BYTES): void {
  if (existsSync(file)) return;
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const fd = openSync(file, "wx", 0o600);
  try {
    ftruncateSync(fd, bytes);
  } finally {
    closeSync(fd);
  }
}

function launcherArgs(o: {
  root: string; data: string; engine: string; dir: string; cpus: number; memoryMiB: number; env: Record<string, string>;
  net?: string; outDir?: string; hostServices?: readonly { vsock: number; socket: string }[];
}): string[] {
  const s = machinePaths(o.dir);
  const args = [
    "--root", o.root, "--data", o.data, "--engine", o.engine, "--api", s.api, "--control", s.control, "--console", s.consolePipe,
    "--cpus", String(o.cpus), "--memory", String(o.memoryMiB), "--watch-stdin",
  ];
  if (o.net) args.push("--net", o.net);
  if (o.outDir) args.push("--out", o.outDir);
  for (const h of o.hostServices ?? []) args.push("--host-service", `${h.vsock}:${h.socket}`);
  for (const [k, v] of Object.entries(o.env)) args.push("--env", `${k}=${v}`);
  return args;
}

export function spaced(name: string, items: readonly string[]): string {
  for (const item of items) if (!item || /\s/.test(item)) throw new Error(`${name}: ${JSON.stringify(item)} may not be empty or hold a space.`);
  return items.join(" ");
}

export function prefixLength(mask: string): number {
  return mask.split(".").reduce((n, octet) => n + [...Number(octet).toString(2)].filter((b) => b === "1").length, 0);
}

interface Network {
  socket: string;
  gateway: string;
  prefix: number;
  helper: ChildProcess;
}

async function startNetwork(dir: string, { kind, path: program }: NetworkHelper, signal?: AbortSignal): Promise<Network> {
  const socket = machinePaths(dir).net;
  rmSync(socket, { force: true });
  const args = kind === "passt" ? passtArgs(socket) : ["--socket", socket, "--operation-mode", "shared", "--enable-isolation"];
  const helper = spawn(program, args, { stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  let err = "";
  helper.stdout!.on("data", (b) => (out += b));
  helper.stderr!.on("data", (b) => (err = (err + b).slice(-2000)));
  helper.on("error", (e) => (err += e.message));
  const ready = () => (kind === "passt" ? existsSync(socket) : out.includes("}"));
  for (let i = 0; i < 500 && !ready() && helper.exitCode === null && !err.includes("ENOENT") && !signal?.aborted; i++) await sleep(20);
  if (!ready() || signal?.aborted) {
    await ended(helper);
    throw new Error(signal?.aborted ? "The engine machine's start was given up." : `${kind} gave no network: ${err.trim() || "no answer"}`);
  }
  if (kind === "passt") return { socket, gateway: PASST_NETWORK.gateway, prefix: PASST_NETWORK.prefix, helper };
  const info = JSON.parse(out.slice(0, out.indexOf("}") + 1));
  return { socket, gateway: info.vmnet_start_address, prefix: prefixLength(info.vmnet_subnet_mask), helper };
}

async function startForwarder(port: number, socket: string): Promise<net.Server> {
  const server = net.createServer((c) => {
    const u = net.connect(socket);
    c.pipe(u).pipe(c);
    const end = () => (c.destroy(), u.destroy());
    for (const side of [c, u]) {
      side.on("error", end);
      side.on("close", end);
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", (e) => reject(new Error(`The engine machine's port 127.0.0.1:${port} is taken: ${e.message}`)));
    server.listen(port, "127.0.0.1", () => resolve());
  });
  return server;
}

function prepare(o: MachineFiles): void {
  for (const [what, file] of [["launcher", o.launcher], ["root disk", o.root], ["connection engine's code", path.join(o.engine, "src", "main.ts")]] as const) {
    if (!existsSync(file)) throw new Error(`The engine machine's ${what} is missing: ${file}. Build it (krun/README.md).`);
  }
  mkdirSync(o.dir, { recursive: true, mode: 0o700 });
  prepareSocketFolder(o.dir);
}

function prepareFiles(o: MachineFiles): void {
  const s = machinePaths(o.dir);
  for (const f of [s.api, s.control, s.consolePipe]) rmSync(f, { force: true });
  ensureDataDisk(o.data);
}

/** libkrun opens --console with File::create (no O_APPEND); a FIFO lets the host rotate console.log cleanly. */
function openConsolePipe(fifo: string, file: string, maxBytes: number): { close(): void } {
  const write = cappedWriter(file, maxBytes);
  rmSync(fifo, { force: true });
  execFileSync(process.platform === "darwin" ? "/usr/bin/mkfifo" : "mkfifo", ["-m", "0600", fifo]);
  const fd = openSync(fifo, constants.O_RDWR | constants.O_NONBLOCK);
  let stream: net.Socket;
  try {
    stream = new net.Socket({ fd, readable: true, writable: false });
  } catch (error) {
    closeSync(fd);
    throw error;
  }
  stream.on("data", write);
  stream.on("error", () => {});
  stream.unref();
  let closed = false;
  return {
    close() {
      if (closed) return;
      closed = true;
      stream.pause();
      const buf = Buffer.alloc(64 * 1024);
      for (;;) {
        try {
          const n = readSync(fd, buf, 0, buf.length, null);
          if (n <= 0) break;
          write(buf.subarray(0, n));
        } catch {
          break;
        }
      }
      stream.destroy();
    },
  };
}

async function ended(helper: ChildProcess): Promise<void> {
  if (helper.pid === undefined || helper.exitCode !== null || helper.signalCode !== null) return;
  const gone = new Promise<void>((resolve) => helper.once("exit", () => resolve()));
  helper.kill();
  const late = setTimeout(() => helper.kill("SIGKILL"), 5_000);
  await gone;
  clearTimeout(late);
}

const LAUNCHER_PREFIX = "yce-machine-launch: ";

function spawnLauncher(launcher: string, args: string[], dir: string, maxBytes = MAX_BYTES): { child: ChildProcess; exited: Promise<Exit>; lastError: () => string } {
  const write = cappedWriter(machinePaths(dir).launcher, maxBytes);
  const child = spawn(launcher, args, {
    // Its rpath finds libkrun and libkrunfw (krun/build.sh): a signed program ignores DYLD_* variables.
    stdio: ["pipe", "pipe", "pipe"],
  });
  let seen = "";
  const remember = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith(LAUNCHER_PREFIX)) return;
    const text = trimmed.slice(LAUNCHER_PREFIX.length).trim();
    if (text && !/pairing code/i.test(text)) seen = text.replace(/[^.]$/, "$&.");
  };
  const pipe = (stream: Readable) => {
    let rest = "";
    stream.on("data", (chunk: Buffer) => {
      write(chunk);
      const parts = (rest + chunk.toString("utf8")).split("\n");
      rest = parts.pop()!;
      if (rest.length > 4096) rest = rest.slice(0, 4096);
      for (const line of parts) remember(line);
    });
    stream.on("end", () => {
      if (rest) remember(rest);
    });
  };
  pipe(child.stdout!);
  pipe(child.stderr!);
  const streamEnded = (s: Readable) => new Promise<void>((resolve) => (s.readableEnded ? resolve() : s.once("end", resolve)));
  const exited = new Promise<Exit>((resolve) => child.once("exit", (code, signal) => {
    void Promise.race([Promise.all([streamEnded(child.stdout!), streamEnded(child.stderr!)]), sleep(500)]).then(() => resolve({ code, signal }));
  }));
  return { child, exited, lastError: () => seen };
}

const running = (child: ChildProcess) => child.exitCode === null && child.signalCode === null;

export function hostLocale(): { language: string; timeZone: string } {
  const intl = Intl.DateTimeFormat().resolvedOptions();
  const locale = new Intl.Locale(intl.locale);
  return { language: locale.region ? `${locale.language}-${locale.region}` : locale.language, timeZone: intl.timeZone };
}

function guestEnv(o: { timeZone?: string; language?: string }): Record<string, string> {
  const host = hostLocale();
  const language = o.language ?? host.language;
  return { TZ: o.timeZone ?? host.timeZone, LANG: `${language.replace("-", "_")}.UTF-8` };
}

interface Launched {
  child: ChildProcess;
  exited: Promise<Exit>;
  lastError: () => string;
}

async function launch(o: MachineFiles, env: Record<string, string>, extra: {
  network: boolean; outDir?: string; hostServices?: readonly { vsock: number; socket: string }[]; signal?: AbortSignal;
}): Promise<Launched> {
  prepare(o);
  let network: Network | undefined;
  let consolePipe: { close(): void } | undefined;
  const cleanUp = async () => {
    consolePipe?.close();
    if (network) await ended(network.helper);
    removeSocketFolder(o.dir);
  };
  try {
    prepareFiles(o);
    const s = machinePaths(o.dir);
    consolePipe = openConsolePipe(s.consolePipe, s.console, o.consoleMaxBytes ?? CONSOLE_KEEP_BYTES);
    if (extra.network) network = await startNetwork(o.dir, o.networkHelper ?? networkHelper(process.platform, process.env, o.launcher), extra.signal);
    if (network) env = { ...env, YCE_NET_GW: network.gateway, YCE_NET_PREFIX: String(network.prefix) };
    const { child, exited, lastError } = spawnLauncher(o.launcher, launcherArgs({
      root: o.root, data: o.data, engine: o.engine, dir: o.dir, cpus: o.cpus ?? 4, memoryMiB: o.memoryMiB ?? 4096,
      env, net: network?.socket, outDir: extra.outDir, hostServices: extra.hostServices,
    }), o.dir, o.launcherMaxBytes ?? MAX_BYTES);
    return { child, exited: exited.then(async (exit) => (await cleanUp(), exit)), lastError };
  } catch (error) {
    await cleanUp();
    throw error;
  }
}

export async function startMachine(o: MachineOptions): Promise<RunningMachine> {
  const services = (o.hostServices ?? []).map((h, i) => ({ ...h, vsock: FIRST_SERVICE_VSOCK + i }));
  const toHost = [...services, ...(o.logins ? [{ vsock: LOGINS_VSOCK, socket: o.logins }] : [])];
  const env: Record<string, string> = {
    YCE_MODE: "serve", YCE_PORT: String(o.port), YCE_ALLOW_HOSTS: spaced("A Host value", o.allowHosts ?? []), ...guestEnv(o),
  };
  if (o.hostKey) env.YCE_HOST_KEY = o.hostKey;
  if (services.length) env.YCE_HOST_SERVICES = spaced("A host service", services.map((h) => `${h.name}:${h.port}:${h.vsock}`));
  if (o.testGalleryKeys?.length) env.YCE_TEST_GALLERY_KEYS = spaced("A test gallery key", o.testGalleryKeys);
  if (o.clockStart !== undefined) env.YCE_NOW = String(o.clockStart);
  const s = machinePaths(o.dir);
  const forwarder = await startForwarder(o.port, s.api);
  let launched: Launched;
  try {
    launched = await launch(o, env, { network: o.network !== false, hostServices: toHost, signal: o.signal });
  } catch (error) {
    forwarder.close();
    throw error;
  }
  const { child, exited, lastError } = launched;
  child.once("exit", () => forwarder.close());
  const url = machineUrl(o.port);
  const machine: RunningMachine = {
    url,
    exited,
    async stop() {
      if (running(child)) child.kill("SIGTERM");
      return await exited;
    },
    async kill() {
      if (running(child)) child.kill("SIGKILL");
      return await exited;
    },
  };
  const deadline = performance.now() + 60_000;
  for (;;) {
    if (o.signal?.aborted) {
      await machine.kill();
      throw new Error("The engine machine's start was given up.");
    }
    const answered = await fetch(`${url}/health`, { signal: AbortSignal.timeout(2000) }).then((r) => r.ok, () => false);
    if (answered && !o.signal?.aborted) return machine;
    if (o.signal?.aborted) continue;
    if (!running(child) || performance.now() > deadline) {
      await machine.kill();
      const why = lastError();
      throw new Error(why ? `The engine machine did not start: ${why}` : "The engine machine did not start.");
    }
    await sleep(100);
  }
}

export async function runInMachine(o: MachineFiles & {
  command: string; out: string; network?: boolean;
  onStart?: (pid: number) => void;
}): Promise<number> {
  mkdirSync(o.out, { recursive: true });
  writeFileSync(path.join(o.out, "command"), o.command);
  const { child, exited } = await launch(o, { YCE_MODE: "run", ...guestEnv({}) }, { network: o.network === true, outDir: path.resolve(o.out) });
  if (child.pid) o.onStart?.(child.pid);
  return (await exited).code ?? 1;
}
