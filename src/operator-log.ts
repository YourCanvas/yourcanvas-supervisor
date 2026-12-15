import { appendFileSync, closeSync, existsSync, fstatSync, openSync, readSync, renameSync, rmSync, statSync, truncateSync, writeSync } from "node:fs";

export const MAX_BYTES = 5 * 1024 * 1024;

export type Log = (line: string) => void;

function copyTail(from: string, to: string, keepBytes: number): void {
  const temp = `${to}.${process.pid}.tmp`;
  const src = openSync(from, "r");
  let dst: number | undefined;
  try {
    const size = fstatSync(src).size;
    let at = Math.max(0, size - keepBytes);
    let left = size - at;
    dst = openSync(temp, "w", 0o600);
    const buf = Buffer.alloc(Math.min(64 * 1024, Math.max(1, left)));
    while (left > 0) {
      const n = readSync(src, buf, 0, Math.min(buf.length, left), at);
      if (n <= 0) break;
      writeSync(dst, buf, 0, n);
      at += n;
      left -= n;
    }
    closeSync(dst);
    dst = undefined;
    renameSync(temp, to);
  } catch (error) {
    if (dst !== undefined) closeSync(dst);
    rmSync(temp, { force: true });
    throw error;
  } finally {
    closeSync(src);
  }
}

export function rotateLog(file: string, maxBytes = MAX_BYTES): boolean {
  try {
    if (statSync(file).size <= maxBytes) return false;
    copyTail(file, `${file}.1`, maxBytes);
    rmSync(file, { force: true });
    return true;
  } catch {
    return false;
  }
}

export function trimInPlace(file: string, maxBytes = MAX_BYTES): boolean {
  try {
    if (statSync(file).size <= maxBytes) return false;
    copyTail(file, `${file}.1`, maxBytes);
    truncateSync(file, 0);
    return true;
  } catch {
    return false;
  }
}

export function cappedWriter(file: string, maxBytes = MAX_BYTES): (chunk: Buffer | string) => void {
  rotateLog(file, maxBytes);
  return (chunk) => {
    const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    if (bytes.length === 0) return;
    const keep = bytes.length > maxBytes ? bytes.subarray(bytes.length - maxBytes) : bytes;
    try {
      if (existsSync(file) && statSync(file).size + keep.length > maxBytes) renameSync(file, `${file}.1`);
      appendFileSync(file, keep, { mode: 0o600 });
    } catch {}
  };
}

export function operatorLog(file: string, { now = () => new Date(), also }: { now?: () => Date; also?: Log } = {}): Log {
  return (line) => {
    const text = `${now().toISOString()} ${line}\n`;
    try {
      if (existsSync(file) && statSync(file).size + text.length > MAX_BYTES) renameSync(file, `${file}.1`);
      appendFileSync(file, text, { mode: 0o600 });
    } catch {
    }
    also?.(line);
  };
}

export function lastLines(file: string, count: number): { lines: string[] } {
  if (!existsSync(file)) return { lines: [] };
  const size = statSync(file).size;
  const want = Math.min(size, 256 * 1024);
  const handle = openSync(file, "r");
  try {
    const buffer = Buffer.alloc(want);
    readSync(handle, buffer, 0, want, size - want);
    const lines = buffer.toString("utf8").split("\n").filter(Boolean);
    return { lines: lines.slice(want < size ? 1 : 0).slice(-count) };
  } finally {
    closeSync(handle);
  }
}
