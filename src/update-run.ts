import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { writeWhole } from "@yourcanvas/protocol/sealed";
import type { SyncProgress } from "@yourcanvas/protocol/sync";
import { bootId, runs, updatesFolder } from "./update-copy.ts";

export type Piece = { total: number; fetched: number };

export interface UpdateRun {
  version: string;
  stage: "fetch" | "switch";
  failed?: string;
  wentBack?: true;
  pieces?: Record<string, Piece>;
  pid: number;
  boot: string;
}

export type RunSaid = Omit<UpdateRun, "pid" | "boot" | "pieces"> & { download?: number; fetched?: number };

const PROGRESS_MS = 250;

const file = (home: string) => path.join(updatesFolder(home), "run.json");

function stored(home: string): UpdateRun | undefined {
  if (!existsSync(file(home))) return undefined;
  try {
    return JSON.parse(readFileSync(file(home), "utf8")) as UpdateRun;
  } catch {
    return undefined;
  }
}

export function setRun(home: string, run: Omit<UpdateRun, "pid" | "boot">, pid = process.pid, boot = bootId()): void {
  const was = run.pieces ? undefined : stored(home);
  const pieces = run.pieces ?? (was?.version === run.version && (!was.failed || run.failed !== undefined) ? was.pieces : undefined);
  mkdirSync(updatesFolder(home), { recursive: true, mode: 0o700 });
  writeWhole(file(home), `${JSON.stringify({ ...run, ...(pieces ? { pieces } : {}), pid, boot })}\n`);
}

export function readRun(home: string): RunSaid | undefined {
  const kept = stored(home);
  if (!kept) return undefined;
  const { pid, boot, pieces, ...run } = kept;
  const all = Object.values(pieces ?? {});
  const said: RunSaid = all.length ? { ...run, download: all.reduce((n, p) => n + p.total, 0), fetched: all.reduce((n, p) => n + p.fetched, 0) } : run;
  return run.failed || runs(pid, boot) ? said : { ...said, failed: "It stopped on the way." };
}

export function progressOf(home: string, everyMs = PROGRESS_MS): (piece: string) => SyncProgress {
  const pieces = { ...stored(home)?.pieces };
  let last = -Infinity;
  const save = () => {
    const run = stored(home);
    if (!run) return;
    last = performance.now();
    writeWhole(file(home), `${JSON.stringify({ ...run, pieces })}\n`);
  };
  return (piece) => {
    const before = pieces[piece]?.fetched ?? 0;
    return ({ fetched, total }) => {
      pieces[piece] = { total: before + total, fetched: before + fetched };
      if (fetched === total || performance.now() - last >= everyMs) save();
    };
  };
}

export const updateRuns = (home: string): boolean => {
  const run = readRun(home);
  return run !== undefined && !run.failed;
};

export const clearRun = (home: string): void => rmSync(file(home), { force: true });
