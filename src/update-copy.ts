import { execFile, execFileSync } from "node:child_process";
import { closeSync, constants, copyFileSync, existsSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import { writeWhole } from "@yourcanvas/protocol/sealed";
import { devicesPath, keepDeviceChanges } from "./devices.ts";
import { freeBytes } from "./disk.ts";
import { HOME_APP_NAME } from "./server-package.ts";

export interface CopyParts {
  home: string;
  assistantEngineHome: string;
  data?: string;
}

export interface Made extends CopyParts {
  from: string;
  to: string;
  json: string[];
  stores: string[];
  madeAt: string;
  older?: true;
  runs: boolean;
}

export const copyFolder = (home: string) => path.join(home, "before-update");
const MADE = "copy.json";
const JSON_FILE = /\.json(\.sealed)?$/;

/** The system's own cp: a GNU cp on a Mac's PATH has no clones. */
export function copyCommand(from: string, to: string, platform: NodeJS.Platform = process.platform): [string, string[]] {
  return platform === "darwin"
    ? ["/bin/cp", ["-c", "-R", "-p", from, to]]
    : ["cp", ["-a", "--reflink=auto", from, to]];
}

export function cloneCopy(from: string, to: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  const [command, args] = copyCommand(from, to, platform);
  return new Promise((resolve, reject) => execFile(command, args, (error, _out, err) => {
    if (!error) return resolve();
    const said = String(err).trim().split("\n").pop()?.replace(/^cp: /, "");
    reject(new Error(said || error.message));
  }));
}

export const GB = 1_000_000_000;
export const gb = (bytes: number) => `${(bytes / GB).toFixed(1)} GB`;
export const COPY_MARGIN = 1 * GB;

export function allocated(target: string): number {
  const s = lstatSync(target);
  let bytes = s.blocks * 512;
  if (s.isDirectory()) for (const name of readdirSync(target)) bytes += allocated(path.join(target, name));
  return bytes;
}

/** On a Mac `cp -c` copies without a word where the disk is not APFS, so `mount` tells; on Linux a clone is tried. */
export function clones(dir: string, platform: NodeJS.Platform = process.platform): boolean {
  try {
    if (platform === "darwin") {
      const device = execFileSync("/bin/df", ["-P", dir], { encoding: "utf8" }).trim().split("\n").pop()!.split(/\s+/)[0];
      const line = execFileSync("/sbin/mount", { encoding: "utf8" }).split("\n").find((l) => l.startsWith(`${device} on `));
      return /\(apfs[,)]/.test(line ?? "");
    }
    const probe = path.join(dir, ".clone-probe");
    try {
      writeFileSync(probe, "probe");
      execFileSync("cp", ["--reflink=always", probe, `${probe}.clone`], { stdio: "ignore" });
      return true;
    } finally {
      rmSync(probe, { force: true });
      rmSync(`${probe}.clone`, { force: true });
    }
  } catch {
    return false;
  }
}

export interface Room {
  clones?: boolean;
  free?: (dir: string) => number;
}

export function copySize(parts: CopyParts, platform: NodeJS.Platform = process.platform, clonesHere = clones(parts.home, platform)): number {
  const device = statSync(parts.home).dev;
  const sources = [parts.assistantEngineHome, ...(parts.data ? [parts.data] : []), ...jsonFiles(parts.home).map((name) => path.join(parts.home, name))];
  return sources.filter((s) => existsSync(s)).reduce((sum, s) => sum + (clonesHere && statSync(s).dev === device ? 0 : allocated(s)), 0);
}

export function shortOfRoom(parts: CopyParts, o: Room & { platform?: NodeJS.Platform; release?: { place: string; bytes: number } } = {}): { need: number; free: number; at: string } | undefined {
  const free = o.free ?? freeBytes;
  let need = copySize(parts, o.platform, o.clones ?? clones(parts.home, o.platform)) + COPY_MARGIN;
  if (o.release) {
    if (statSync(o.release.place).dev === statSync(parts.home).dev) need += o.release.bytes;
    else if (free(o.release.place) < o.release.bytes) return { need: o.release.bytes, free: free(o.release.place), at: o.release.place };
  }
  const has = free(parts.home);
  return has < need ? { need, free: has, at: parts.home } : undefined;
}


export const updatesFolder = (home: string) => path.join(home, "updates");
const JOURNAL = "restoring.json";
const RESTORED = "restored.json";
const LOCK = "restore.lock";
const UPDATE_LOCK = "update.lock";

const jsonFiles = (home: string) => readdirSync(home, { withFileTypes: true }).filter((e) => e.isFile() && JSON_FILE.test(e.name)).map((e) => e.name).sort();

export async function makeCopy(parts: CopyParts, from: string, to: string, platform: NodeJS.Platform = process.platform, now = new Date()): Promise<void> {
  const done = copyFolder(parts.home);
  const making = `${done}.making`;
  rmSync(making, { recursive: true, force: true });
  try {
    mkdirSync(path.join(making, "json"), { recursive: true, mode: 0o700 });
    const stores: string[] = [];
    if (existsSync(parts.assistantEngineHome)) await cloneCopy(parts.assistantEngineHome, path.join(making, "assistant-engine"), platform), stores.push("assistant-engine");
    if (parts.data && existsSync(parts.data)) await cloneCopy(parts.data, path.join(making, "data.img"), platform), stores.push("data.img");
    const json = jsonFiles(parts.home);
    for (const name of json) copyFileSync(path.join(parts.home, name), path.join(making, "json", name), constants.COPYFILE_FICLONE);
    const made: Made = { ...parts, from, to, json, stores, madeAt: now.toISOString(), runs: false };
    writeFileSync(path.join(making, MADE), `${JSON.stringify(made, null, 2)}\n`, { mode: 0o600 });
    syncTree(making);
  } catch (error) {
    rmSync(making, { recursive: true, force: true });
    throw new Error(`a copy of your data could not be made (${(error as Error).message})`);
  }
  rmSync(done, { recursive: true, force: true });
  renameSync(making, done);
}

export function readCopy(home: string): Made | undefined {
  const file = path.join(copyFolder(home), MADE);
  try {
    const made = JSON.parse(readFileSync(file, "utf8")) as Partial<Made>;
    const text = (v: unknown) => typeof v === "string" && v.length > 0;
    const name = (v: unknown) => typeof v === "string" && JSON_FILE.test(v) && !/[/\\]/.test(v);
    const shaped = text(made?.from) && text(made.to) && text(made.assistantEngineHome) && (made.data === undefined || text(made.data))
      && Array.isArray(made.json) && made.json.every(name)
      && (made.stores === undefined || (Array.isArray(made.stores) && made.stores.every((s) => s === "assistant-engine" || s === "data.img")))
      && (made.madeAt === undefined || (typeof made.madeAt === "string" && Number.isFinite(Date.parse(made.madeAt))))
      && (made.runs === undefined || typeof made.runs === "boolean");
    if (!shaped) return undefined;
    const older = made.madeAt === undefined || made.stores === undefined || made.runs === undefined;
    const madeAt = made.madeAt ?? statSync(file).mtime.toISOString();
    const stores = made.stores ?? ["assistant-engine", "data.img"].filter((part) => existsSync(path.join(copyFolder(home), part)));
    return { ...made, madeAt, stores, runs: made.runs ?? true, ...(older ? { older: true } : {}) } as Made;
  } catch {
    return undefined;
  }
}

export function markRuns(home: string): void {
  const made = readCopy(home);
  if (made && !made.runs) writeWhole(path.join(copyFolder(home), MADE), `${JSON.stringify({ ...made, runs: true }, null, 2)}\n`);
}

export const KEEP_MS = 7 * 24 * 60 * 60 * 1000;

export function kept(home: string, place: string | undefined): (Made & { until: string }) | undefined {
  const made = readCopy(home);
  if (!made) return undefined;
  if (place && (currentOf(place) !== made.to || made.from === made.to || !existsSync(path.join(place, made.from)))) return undefined;
  return { ...made, until: new Date(Date.parse(made.madeAt) + KEEP_MS).toISOString() };
}

const currentOf = (place: string) => {
  try {
    return readlinkSync(path.join(place, "current"));
  } catch {
    return undefined;
  }
};

export function removeKept(home: string, place: string | undefined): void {
  const made = readCopy(home);
  rmSync(copyFolder(home), { recursive: true, force: true });
  rmSync(`${copyFolder(home)}.making`, { recursive: true, force: true });
  if (place && made && /^[0-9A-Za-z.-]+$/.test(made.from) && made.from !== currentOf(place)) rmSync(path.join(place, made.from), { recursive: true, force: true });
}

const asideIn = (dir: string) => path.join(dir, ".removing");

export function putAside(home: string, place: string, keep: readonly string[]): void {
  const move = (dir: string, names: string[]) => {
    if (!names.length) return;
    mkdirSync(asideIn(dir), { recursive: true, mode: 0o700 });
    const into = mkdtempSync(path.join(asideIn(dir), "set-"));
    for (const name of names) renameSync(path.join(dir, name), path.join(into, name));
  };
  move(home, [path.basename(copyFolder(home)), `${path.basename(copyFolder(home))}.making`].filter((name) => existsSync(path.join(home, name))));
  move(place, readdirSync(place, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith(".") && e.name !== HOME_APP_NAME && !keep.includes(e.name)).map((e) => e.name));
}

export async function removeAside(home: string, place: string | undefined): Promise<void> {
  await Promise.all([home, ...(place ? [place] : [])].map((dir) => rm(asideIn(dir), { recursive: true, force: true })));
}

export function sweepKept(home: string, place: string | undefined, o: { now?: number; free?: (dir: string) => number } = {}): string | undefined {
  const made = readCopy(home);
  if (!made) {
    if (!existsSync(`${copyFolder(home)}.making`) || existsSync(path.join(updatesFolder(home), LOCK))) return undefined;
    rmSync(`${copyFolder(home)}.making`, { recursive: true, force: true });
    return "what was left of a copy cut off halfway was removed";
  }
  if (existsSync(path.join(updatesFolder(home), JOURNAL))) return undefined;
  if (made.older) return undefined;
  let why: string | undefined;
  if (!kept(home, place)) why = `it belongs to no release that runs (release ${made.to} does not run)`;
  else if (made.runs && (o.now ?? Date.now()) - Date.parse(made.madeAt) >= KEEP_MS) why = "it was kept 7 days";
  else if (made.runs && (o.free ?? freeBytes)(home) < COPY_MARGIN) why = `the disk has less than ${gb(COPY_MARGIN)} free`;
  if (!why) return undefined;
  removeKept(home, place);
  return `The copy of your data from before release ${made.to}, and release ${made.from}, were removed: ${why}.`;
}

export function restoredFrom(home: string): { from: string; at: string } | undefined {
  try {
    return JSON.parse(readFileSync(path.join(updatesFolder(home), RESTORED), "utf8"));
  } catch {
    return undefined;
  }
}

export function takeRestoreLock(home: string, pid = process.pid): (() => void) | undefined {
  return takeLock(home, LOCK, pid);
}

export function takeUpdateLock(home: string, pid = process.pid, parent = process.ppid): (() => void) | undefined {
  return takeLock(home, UPDATE_LOCK, pid, parent);
}

export const updateLocked = (home: string): boolean => {
  try {
    return runs(...holderOf(readFileSync(path.join(updatesFolder(home), UPDATE_LOCK), "utf8")));
  } catch {
    return false;
  }
};

const holderOf = (text: string): [number, string | undefined] => {
  const [pid, boot] = text.trim().split(" ");
  return [Number(pid), boot];
};

function takeLock(home: string, name: string, pid: number, parent?: number): (() => void) | undefined {
  const file = path.join(updatesFolder(home), name);
  mkdirSync(updatesFolder(home), { recursive: true, mode: 0o700 });
  for (let tries = 0; tries < 2; tries++) {
    try {
      writeFileSync(file, `${pid} ${bootId()}`, { flag: "wx", mode: 0o600 });
      return () => rmSync(file, { force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const [holder, boot] = holderOf(readFileSync(file, "utf8"));
      const held = runs(holder, boot);
      if (holder === pid && held) return () => rmSync(file, { force: true });
      if (holder === parent && held) return () => {};
      if (held) return undefined;
      rmSync(file, { force: true });
    }
  }
  return undefined;
}

let thisBoot: string | undefined;
export function bootId(): string {
  return (thisBoot ??= process.platform === "linux"
    ? readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()
    : execFileSync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], { encoding: "utf8" }).trim());
}

export function runs(pid: number, boot: string | undefined): boolean {
  if (boot !== bootId() || !Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function syncTree(target: string): void {
  if (!existsSync(target)) return;
  const s = lstatSync(target);
  if (s.isSymbolicLink()) return;
  if (s.isDirectory()) for (const name of readdirSync(target)) syncTree(path.join(target, name));
  const fd = openSync(target, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function syncDir(dir: string): void {
  if (!existsSync(dir)) return;
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export async function withRestoreLock<T>(home: string, work: () => Promise<T>, o: { pollMs?: number; waitMs?: number; waiting?: () => void } = {}): Promise<T> {
  const began = performance.now();
  let release = takeRestoreLock(home);
  for (let said = false; !release; release = takeRestoreLock(home)) {
    if (!said) o.waiting?.(), (said = true);
    if (performance.now() - began > (o.waitMs ?? 600_000)) throw new Error("another going back of your home did not finish in time");
    await new Promise((r) => setTimeout(r, o.pollMs ?? 1_000));
  }
  try {
    return await work();
  } finally {
    release();
  }
}

async function move(from: string, to: string, platform: NodeJS.Platform): Promise<void> {
  try {
    renameSync(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    const beside = `${to}.restoring`;
    rmSync(beside, { recursive: true, force: true });
    await cloneCopy(from, beside, platform);
    renameSync(beside, to);
    rmSync(from, { recursive: true, force: true });
  }
}

interface SetPart {
  live: string;
  copy?: string;
  had: boolean;
}

interface Journal {
  setAside: string;
  back: string;
  place?: string;
  phase: "moving" | "placed";
  parts: SetPart[];
}

export class CutOff extends Error {}
export type Cut = (name: string) => void;

const aside = (live: string) => `${live}.after-update`;
const writeJournal = (home: string, j: Journal) => writeWhole(path.join(updatesFolder(home), JOURNAL), `${JSON.stringify(j, null, 2)}\n`);
const readJournal = (home: string): Journal | undefined => {
  const file = path.join(updatesFolder(home), JOURNAL);
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as Journal : undefined;
};

export async function restoreKept(home: string, place: string | undefined, o: { platform?: NodeJS.Platform; step?: Cut; now?: Date } = {}): Promise<string> {
  const pair = kept(home, place);
  if (!pair) throw new Error("there is no release to go back to: its copy went after 7 days, at the next update, or for room");
  const folder = copyFolder(home);
  const lacks = [...pair.stores, ...pair.json.map((name) => path.join("json", name))].filter((name) => !existsSync(path.join(folder, name)));
  if (lacks.length) throw new Error(`the copy of your data lacks ${lacks.join(", ")}, so it is no way back; nothing changed`);
  const stored = (name: string) => (pair.stores.includes(name) ? { copy: path.join(folder, name) } : {});
  const parts: SetPart[] = [
    { live: pair.assistantEngineHome, ...stored("assistant-engine"), had: existsSync(pair.assistantEngineHome) },
    ...(pair.data ? [{ live: pair.data, ...stored("data.img"), had: existsSync(pair.data) }] : []),
    // A withdrawn address must stay withdrawn, even if the snapshot still allowed it.
    ...[...new Set([...pair.json, ...jsonFiles(home)])].filter((name) => name !== "front-door-ways.json").map((name) => ({
      live: path.join(home, name), ...(pair.json.includes(name) ? { copy: path.join(folder, "json", name) } : {}), had: existsSync(path.join(home, name)),
    })),
  ];
  mkdirSync(updatesFolder(home), { recursive: true, mode: 0o700 });
  const journal: Journal = { setAside: pair.to, back: pair.from, ...(place ? { place } : {}), phase: "moving", parts };
  writeJournal(home, journal);
  o.step?.("journal");
  await goOn(home, journal, o);
  return pair.from;
}

export async function resumeRestore(home: string, o: { platform?: NodeJS.Platform; step?: Cut; now?: Date } = {}): Promise<string | undefined> {
  const journal = readJournal(home);
  if (!journal) return undefined;
  await goOn(home, journal, o);
  return journal.back;
}

async function goOn(home: string, j: Journal, o: { platform?: NodeJS.Platform; step?: Cut; now?: Date }): Promise<void> {
  const platform = o.platform ?? process.platform;
  const step = o.step ?? (() => {});
  if (j.phase === "moving") {
    try {
      for (const [n, p] of j.parts.entries()) {
        if (!p.had || existsSync(aside(p.live))) continue;
        if (!existsSync(p.live)) throw new Error(`${p.live} is gone`);
        renameSync(p.live, aside(p.live));
        step(`aside ${n}`);
      }
      for (const [n, p] of j.parts.entries()) {
        if (!p.copy) continue;
        if (existsSync(p.copy) && existsSync(p.live)) rmSync(p.copy, { recursive: true, force: true });
        else if (existsSync(p.copy)) {
          rmSync(`${p.live}.restoring`, { recursive: true, force: true });
          await move(p.copy, p.live, platform);
        } else if (!existsSync(p.live)) throw new Error(`the copy of ${path.basename(p.live)} is gone`);
        step(`place ${n}`);
      }
      keepDeviceChanges(home, aside(devicesPath(home)));
      step("revocations");
      for (const p of j.parts) {
        if (p.copy || p.live === devicesPath(home)) syncTree(p.live);
        syncDir(path.dirname(p.live));
      }
      syncDir(copyFolder(home));
      step("synced");
    } catch (error) {
      if (error instanceof CutOff) throw error;
      await undo(home, j, platform);
      throw new Error(`the copy from before it could not be put back (${(error as Error).message}); everything is as it was, and the copy stays in ${copyFolder(home)}`);
    }
    j = { ...j, phase: "placed" };
    writeJournal(home, j);
    step("placed");
  }
  if (j.place) {
    const next = path.join(j.place, ".current.new");
    rmSync(next, { force: true });
    symlinkSync(j.back, next);
    renameSync(next, path.join(j.place, "current"));
    syncDir(j.place);
  }
  step("current");
  writeWhole(path.join(updatesFolder(home), RESTORED), `${JSON.stringify({ from: j.setAside, at: (o.now ?? new Date()).toISOString() })}\n`);
  for (const p of j.parts) rmSync(aside(p.live), { recursive: true, force: true });
  rmSync(copyFolder(home), { recursive: true, force: true });
  step("cleanup");
  rmSync(path.join(updatesFolder(home), JOURNAL), { force: true });
}

async function undo(home: string, j: Journal, platform: NodeJS.Platform): Promise<void> {
  for (const p of [...j.parts].reverse()) {
    const placed = existsSync(p.live) && (existsSync(aside(p.live)) || !p.had);
    if (placed && p.copy && !existsSync(p.copy)) await move(p.live, p.copy, platform);
    else if (placed) rmSync(p.live, { recursive: true, force: true });
    if (existsSync(aside(p.live))) renameSync(aside(p.live), p.live);
  }
  rmSync(path.join(updatesFolder(home), JOURNAL), { force: true });
}
