import { readFileSync, statfsSync } from "node:fs";
import path from "node:path";

export const HOST_DISK_POINTER = "/etc/yourcanvas/host-disk";

const statfsFree = (dir: string) => {
  const s = statfsSync(dir);
  return s.bavail * s.bsize;
};

export function freeBytes(dir: string, o: { hostDisk?: string; free?: (dir: string) => number } = {}): number {
  const free = o.free ?? statfsFree;
  const here = free(dir);
  try {
    const named = readFileSync(o.hostDisk ?? HOST_DISK_POINTER, "utf8").trim();
    return path.isAbsolute(named) ? Math.min(here, free(named)) : here;
  } catch {
    return here;
  }
}
