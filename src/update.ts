import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { compareVersions, latestReleases, ListRefused, MAX_LIST_BYTES, MAX_SIGNATURE_BYTES, readReleaseList, RELEASE_KEYS, RELEASE_LIST, signatureOf, type ReleaseList } from "@yourcanvas/protocol/release";
import { MAX_MAP_BYTES, readMap, sync, type SyncProgress } from "@yourcanvas/protocol/sync";
import { ask } from "./control.ts";
import { homePaths } from "./home.ts";

export const DRAIN_MS = 5 * 60_000;
import { CutOff, gb, makeCopy, putAside, removeAside, restoreKept, resumeRestore, shortOfRoom, withRestoreLock, type CopyParts, type Room, type Cut } from "./update-copy.ts";
import { fetchChecked, imageListed, isAddress, readFrom, serverPackage, sizeSays, withMap, type ImageName, type ServerPackage } from "./server-package.ts";
import type { Piece } from "./update-run.ts";

export const linuxPlace = (home = os.homedir()) => path.join(home, ".local", "share", "yourcanvas", "runtime");

export function currentRelease(place: string): string | undefined {
  try {
    return readlinkSync(path.join(place, "current"));
  } catch {
    return undefined;
  }
}

export function pointCurrent(place: string, version: string): void {
  const next = path.join(place, ".current.new");
  rmSync(next, { force: true });
  symlinkSync(version, next);
  renameSync(next, path.join(place, "current"));
}

export function newestFrom(pkg: ServerPackage, from?: string): string[] {
  if (from) return [from];
  return pkg.list.addresses.map(latestReleases).filter((a): a is string => a !== undefined);
}

async function inTurn<T>(addresses: readonly string[], get: (from: string) => Promise<T>): Promise<T> {
  const why: string[] = [];
  for (const from of addresses) {
    try {
      return await get(from);
    } catch (error) {
      why.push((error as Error).message);
    }
  }
  throw new Error(why.join(" ") || "There is no address to look at.");
}

async function newestList(from: string, keys: readonly string[] = RELEASE_KEYS): Promise<ReleaseList> {
  const list = await readFrom(from, RELEASE_LIST, MAX_LIST_BYTES);
  if (!list) throw new Error(`There is no list of a release at ${from}.`);
  const signature = await readFrom(from, signatureOf(RELEASE_LIST), MAX_SIGNATURE_BYTES);
  try {
    return readReleaseList(list, signature ?? Buffer.alloc(0), keys);
  } catch (error) {
    if (error instanceof ListRefused) throw new Error(`The list of the newest release at ${from} was refused: ${error.message}. Nothing was changed.`);
    throw error;
  }
}

export async function newerRelease(version: string, from: readonly string[], keys: readonly string[] = RELEASE_KEYS): Promise<ReleaseList | undefined> {
  const list = await inTurn(from, (f) => newestList(f, keys));
  return compareVersions(list.version, version) > 0 ? list : undefined;
}

export type Started = "running" | "locked";

export async function waitForEngines(socket: string, o: { version?: string; waitMs: number; pollMs: number; logs: string; steadyMs?: number }): Promise<Started> {
  const began = performance.now();
  type Engine = { state: string; since: string; restarts: number; lastExit: string | null };
  const steady = (e: Engine) => e.state === "running" && Date.now() - Date.parse(e.since) >= (o.steadyMs ?? 0);
  for (;;) {
    const reply = await ask(socket, "state", 5_000);
    const state = reply?.ok ? reply.answer as { supervisor: { version: string }; lock: string; connectionEngine: Engine; assistantEngine: Engine } : undefined;
    if (state && (o.version === undefined || state.supervisor.version === o.version)) {
      if (state.lock === "locked") return "locked";
      if (steady(state.connectionEngine) && steady(state.assistantEngine)) return "running";
      for (const [name, e] of [["The connection engine", state.connectionEngine], ["The assistant engine", state.assistantEngine]] as const) {
        if (e.restarts >= 3 || (e.state === "stopped" && e.lastExit)) throw new Error(`${name} does not start: ${e.lastExit ?? "it did not say why"} See ${o.logs}.`);
      }
    }
    if (performance.now() - began > o.waitMs) {
      throw new Error(`Both engines did not run within ${Math.round(o.waitMs / 60_000)} minutes. See ${o.logs}.`);
    }
    await sleep(o.pollMs);
  }
}

export const UPDATE_STEADY_MS = 15_000;

export async function waitUntilServes(socket: string, o: { version: string; back: string; waitMs: number; pollMs: number }): Promise<Started | "went back"> {
  const began = performance.now();
  type Engine = { restarts: number };
  for (;;) {
    const reply = await ask(socket, "state", 5_000);
    const state = reply?.ok ? reply.answer as { supervisor: { version: string; checking?: boolean; ready?: boolean }; lock: string; connectionEngine: Engine; assistantEngine: Engine } : undefined;
    if (state?.supervisor.version === o.back) return "went back";
    if (state?.supervisor.version === o.version) {
      if (state.lock === "locked") return "locked";
      if (!state.supervisor.checking) return "running";
      if (state.supervisor.ready && state.connectionEngine.restarts === 0 && state.assistantEngine.restarts === 0) return "running";
    }
    if (performance.now() - began > o.waitMs) throw new Error(`It did not say within ${Math.round(o.waitMs / 60_000)} minutes that both engines run.`);
    await sleep(o.pollMs);
  }
}

const SWITCH_POLL_MS = 200;

export const switchWait = (socket: string, version: string, back?: string): Promise<Started | "went back"> => back
  ? waitUntilServes(socket, { version, back, waitMs: 900_000, pollMs: SWITCH_POLL_MS })
  : waitForEngines(socket, { version, waitMs: 600_000, pollMs: SWITCH_POLL_MS, logs: "logs", steadyMs: UPDATE_STEADY_MS });

export async function takeOver(pkg: ServerPackage, p: {
  say: (line: string) => void; stop: () => Promise<void>; restart: () => Promise<void>; wait: (back?: string) => Promise<Started | "went back">;
  copy: CopyParts; room?: Room; locked?: () => Promise<boolean>; step?: Cut; pollMs?: number;
}): Promise<Started> {
  const place = pkg.place!;
  const version = pkg.list.version;
  const home = p.copy.home;
  const step = p.step ?? (() => {});
  if (await p.locked?.()) throw new Error(`Your home is locked. Unlock it first, then update to release ${version}. Nothing changed.`);
  const held = await ask(homePaths(home).socket, "drain", DRAIN_MS + 60_000, { pid: process.pid });
  if (held && !held.ok && held.coded?.code === "update busy") throw new Error(`${held.error} Nothing changed.`);
  const resumed = await withRestoreLock(home, () => resumeRestore(home), { pollMs: p.pollMs });
  if (resumed) p.say(`A going back to release ${resumed}, cut off before, was finished first.`);
  const old = currentRelease(place);
  if (old && compareVersions(version, old) < 0) throw new Error(`Release ${old} runs, newer than ${version}: going back is restore. Nothing changed.`);
  const back = old && old !== version && existsSync(path.join(place, old)) ? old : undefined;
  if (back) {
    putAside(home, place, [back, version]);
    step("removed");
    let short = shortOfRoom(p.copy, p.room);
    if (short) {
      await removeAside(home, place);
      short = shortOfRoom(p.copy, p.room);
    }
    if (short) throw new Error(`The update to release ${version} needs ${gb(short.need)} of free disk in ${short.at} for a copy of your data, and there is ${gb(short.free)}: free some, then update again. Nothing changed; release ${back} runs as before.`);
    await p.stop();
    step("stopped");
    try {
      await makeCopy(p.copy, back, version);
    } catch (error) {
      if (error instanceof CutOff) throw error;
      await p.restart();
      throw new Error(`The update to release ${version} stopped before it began: ${(error as Error).message}. Nothing changed; release ${back} runs as before.`);
    }
    step("copied");
  }
  pointCurrent(place, version);
  step("current");
  let started: Started | "went back";
  try {
    await p.restart();
    step("restarted");
    started = await p.wait(back);
  } catch (error) {
    if (error instanceof CutOff || !back) throw error;
    p.say(`Release ${version} did not start: ${(error as Error).message}`);
    await putBack(home, place, version, p);
    throw new Error(`The update to release ${version} did not start, so release ${back} runs as before, with your data as it was. Its folder stays for a look: ${pkg.root}`);
  }
  if (started === "went back") {
    throw new Error(`The update to release ${version} did not start, so your home went back to release ${back} by itself, with your data as it was.`);
  }
  if (old && old !== version) {
    p.say(started === "running"
      ? `Release ${version} runs. Release ${old} and a copy of your data stay 7 days as the way back: restore.`
      : `Release ${version} runs, locked: it checks itself once it is unlocked. Release ${old} and a copy of your data stay as the way back.`);
  }
  return started;
}

export async function resumeAtStart(home: string, place: string | undefined, version: string, o: { say: (line: string) => void; pollMs?: number }): Promise<"run" | "another release"> {
  const resumed = await withRestoreLock(home, () => resumeRestore(home), { pollMs: o.pollMs, waiting: () => o.say("Another going back of this home runs: waiting for it.") });
  if (resumed) o.say(`A going back to release ${resumed}, cut off halfway, was finished.`);
  return place && currentRelease(place) !== version ? "another release" : "run";
}

async function putBack(home: string, place: string, version: string, p: { say: (line: string) => void; stop: () => Promise<void>; restart: () => Promise<void>; pollMs?: number }): Promise<void> {
  try {
    await withRestoreLock(home, async () => {
      await p.stop();
      await resumeRestore(home);
      if (currentRelease(place) === version) await restoreKept(home, place);
    }, { pollMs: p.pollMs, waitMs: 600 * (p.pollMs ?? 1_000), waiting: () => p.say("Your home is going back by itself: waiting for it.") });
  } catch (again) {
    if (again instanceof CutOff) throw again;
    throw new Error(`The update to release ${version} did not start, and ${(again as Error).message}. Release ${version} stays, stopped. Run: restore`);
  }
  try {
    await p.restart();
  } catch (again) {
    p.say(`It did not start again by itself (${(again as Error).message}); start it: yourcanvas start`);
  }
}

const inherit = (command: string, args: string[]) => new Promise<number>((resolve) => {
  const child = spawn(command, args, { stdio: "inherit" });
  child.once("error", () => resolve(127));
  child.once("exit", (code) => resolve(code ?? 1));
});

async function fetchSmall(pkg: ServerPackage, newest: ReleaseList, base: string, from: readonly string[], into: string, say: (line: string) => void, progress?: () => SyncProgress): Promise<boolean> {
  const map = newest.files.find((f) => f.name === `${base}.ycmap.zst`);
  const pack = newest.files.find((f) => f.name === `${base}.ycpack`);
  const addresses = from.filter(isAddress).map((a) => a.replace(/\/+$/, ""));
  if (!map || !pack || addresses.length === 0) return false;
  say(`Fetching what changed in release ${newest.version}.`);
  const why: string[] = [];
  for (const address of addresses) {
    try {
      const bytes = await readFrom(address, map.name, MAX_MAP_BYTES);
      if (!bytes) {
        why.push(`${address} has no ${map.name}.`);
        continue;
      }
      const result = await sync({ map: readMap(bytes, map), source: `${address}/${pack.name}`, seeds: [realpathSync(pkg.root)], into, hardlink: true, onProgress: withMap(bytes.length, progress?.()) });
      if (result.full) {
        why.push(`${result.reason[0]!.toUpperCase()}${result.reason.slice(1)}.`);
        break;
      }
      say(`Fetched ${sizeSays(bytes.length + result.fetched)} of release ${newest.version}. The rest was on this server already.`);
      return true;
    } catch (error) {
      why.push(`From ${address} it did not work (${(error as Error).message}).`);
    }
  }
  say(`Release ${newest.version} comes whole. ${why.join(" ")}`);
  return false;
}

export const packageName = (version: string, platform: NodeJS.Platform = process.platform, arch: string = process.arch) =>
  `yourcanvas-server-${version}-${platform === "darwin" ? "mac" : "linux"}-${arch}`;

export function planned(newest: ReleaseList, dir: string, images: readonly ImageName[]): Record<string, Piece> {
  const listed = [
    existsSync(path.join(dir, "manifest.json")) ? undefined : newest.files.find((f) => f.name === `${packageName(newest.version)}.tar.xz`),
    ...images.map((name) => imageListed(newest, name)),
  ];
  return Object.fromEntries(listed.filter((f) => f !== undefined).map((f) => [f.name, { total: f.size, fetched: 0 }]));
}

export async function fetchRelease(pkg: ServerPackage, newest: ReleaseList, o: { from: readonly string[]; say: (line: string) => void; platform?: NodeJS.Platform; arch?: string; keys?: readonly string[]; tar?: (args: string[]) => Promise<number>; progress?: (piece: string) => SyncProgress }): Promise<ServerPackage> {
  const place = pkg.place!;
  const version = newest.version;
  const base = packageName(version, o.platform, o.arch);
  const name = `${base}.tar.xz`;
  const listed = newest.files.find((f) => f.name === name);
  if (!listed) throw new Error(`The list of release ${version} has no ${name}: this processor has no server package in it.`);
  const dir = path.join(place, version);
  const syncing = path.join(place, `.${version}.syncing`);
  rmSync(syncing, { recursive: true, force: true });
  if (!existsSync(path.join(dir, "manifest.json")) && await fetchSmall(pkg, newest, base, o.from, syncing, o.say, o.progress && (() => o.progress!(name)))) {
    rmSync(dir, { recursive: true, force: true });
    renameSync(syncing, dir);
  }
  if (!existsSync(path.join(dir, "manifest.json"))) {
    const unpacking = path.join(place, `.${version}.unpacking`);
    rmSync(unpacking, { recursive: true, force: true });
    mkdirSync(unpacking, { recursive: true });
    try {
      o.say(`Fetching release ${version}: ${Math.round(listed.size / 1_000_000)} MB.`);
      const packed = await inTurn(o.from, (from) => fetchChecked(from, listed, path.join(unpacking, name), version, o.progress?.(name)));
      if ((await (o.tar ?? ((args) => inherit("tar", args)))(["-xJf", packed, "-C", unpacking])) !== 0) throw new Error(`${name} could not be unpacked`);
      rmSync(dir, { recursive: true, force: true });
      renameSync(path.join(unpacking, "yourcanvas-server"), dir);
    } finally {
      rmSync(unpacking, { recursive: true, force: true });
    }
  }
  const next = serverPackage(dir, o.keys);
  if (next?.list.version !== version) {
    rmSync(dir, { recursive: true, force: true });
    throw new Error(`The server package of release ${version} holds another release's list; it was removed.`);
  }
  return next;
}

export { inherit };
