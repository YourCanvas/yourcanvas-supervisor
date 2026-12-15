// Short, since a Unix socket's path has at most 104 bytes on macOS.
import { existsSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseConfiguration, type Configuration } from "../../src/configuration.ts";
import { assistantSocket } from "@yourcanvas/protocol/socket-folder";

/**
 * Removed again as the process exits: the hooks run in the order they were added, so the first removal runs before a
 * stop the test adds later; at the exit every stop has run.
 */
const made: string[] = [];
const remove = (dir: string) => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  rmSync(path.dirname(assistantSocket(path.join(dir, "ae"))), { recursive: true, force: true });
};
const tests = new Map<string, string>();
/** A drift fails the test file at its exit: a hook that threw would skip the stops the test added after it. */
process.once("exit", () => {
  made.forEach(remove);
  const drifts = made.filter((dir) => existsSync(`${dir}.drift`)).map((dir) => `${tests.get(dir)}:\n${readFileSync(`${dir}.drift`, "utf8")}`);
  made.forEach((dir) => rmSync(`${dir}.drift`, { force: true }));
  if (!drifts.length) return;
  process.stderr.write(`A stand-in engine answered what the real one could not, in ${drifts.join("")}`);
  process.exitCode = 1;
});

export function testDir(t: TestContext): string {
  const dir = mkdtempSync(path.join(tmpdir(), "ycs-"));
  made.push(dir);
  tests.set(dir, t.fullName);
  t.after(() => remove(dir));
  return dir;
}

export const STAND_IN_ASSISTANT = fileURLToPath(new URL("../stand-ins/assistant-engine", import.meta.url));

/** Below every system's range for ports it hands out itself (macOS from 49152, Linux from 32768). */
const claimed: string[] = [];
process.once("exit", () => claimed.forEach((claim) => rmSync(claim, { force: true })));
const held = (claim: string) => {
  try {
    process.kill(Number(readlinkSync(claim)), 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};
function claimPort(): number {
  for (;;) {
    const port = 20_000 + Math.floor(Math.random() * 12_000);
    const claim = path.join(tmpdir(), `yct-port-${port}`);
    try {
      symlinkSync(String(process.pid), claim);
      claimed.push(claim);
      return port;
    } catch {
      if (!held(claim)) rmSync(claim, { force: true });
    }
  }
}

export const NO_GALLERY = "https://127.0.0.1:1/gallery/";
const NO_ACME = "https://127.0.0.1:1/directory";
const NO_ACCOUNT = "https://127.0.0.1:1";

export function testConfiguration(dir: string, frontDoor: Record<string, unknown> = {}): Configuration {
  return parseConfiguration({
    engineMachine: { kind: "stand-in" },
    connectionEngine: { gallery: NO_GALLERY },
    account: { address: NO_ACCOUNT },
    connect: { acme: NO_ACME },
    assistantEngine: { code: STAND_IN_ASSISTANT, home: path.join(dir, "ae") },
    frontDoor: { port: claimPort(), ...frontDoor },
  }, path.join(dir, "home"));
}

export const events = (dir: string) =>
  existsSync(path.join(dir, "events"))
    ? readFileSync(path.join(dir, "events"), "utf8").trim().split("\n").map((l) => l.replace(/^\d+ /, ""))
    : [];

export async function until(check: () => boolean | Promise<boolean>): Promise<void> {
  const end = Date.now() + 300_000;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("waited five minutes: it never came");
    await sleep(25);
  }
}

export const commandsReached = (dir: string): { command: string; input: any }[] =>
  existsSync(path.join(dir, "commands")) ? readFileSync(path.join(dir, "commands"), "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
