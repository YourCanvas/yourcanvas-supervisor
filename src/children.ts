import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import net from "node:net";
import { totalmem } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Started } from "./kept.ts";
import { cappedWriter, MAX_BYTES } from "./operator-log.ts";
import { assistantSocket, mayConnect } from "@yourcanvas/protocol/socket-folder";

const ANSWER_WITHIN_MS = 120_000;
const ASSISTANT_STOP_GRACE_MS = 30_000;
const POLL_MS = 200;

const howItEnded = (code: number | null, signal: NodeJS.Signals | null) =>
  signal ? `It was ended by ${signal}.` : `It exited with code ${code}.`;

export async function waitUntil(what: string, answers: () => Promise<boolean>, exited: Promise<string>, signal: AbortSignal, within = ANSWER_WITHIN_MS): Promise<void> {
  let gone: string | undefined;
  void exited.then((reason) => (gone = reason));
  const until = performance.now() + within;
  while (performance.now() < until) {
    if (signal.aborted) throw new Error(`The supervisor stopped before the ${what} answered.`);
    if (await answers()) return;
    if (gone !== undefined) throw new Error(`The ${what} stopped before it answered. ${gone}`);
    await sleep(POLL_MS);
  }
  throw new Error(`The ${what} did not answer within ${within / 1000} s.`);
}

export async function answersHttp(address: string): Promise<boolean> {
  try {
    await (await fetch(`${address}/health`, { signal: AbortSignal.timeout(2_000) })).arrayBuffer();
    return true;
  } catch {
    return false;
  }
}

export function answersSocket(socket: string): Promise<boolean> {
  if (!mayConnect(socket) || !existsSync(socket)) return Promise.resolve(false);
  return new Promise((resolve) => {
    const c = net.connect(socket, () => (c.end(), resolve(true)));
    c.on("error", () => resolve(false));
  });
}

const HEALTH_MS = 3_000;

export function answersHealth(socket: string): Promise<boolean> {
  if (!mayConnect(socket) || !existsSync(socket)) return Promise.resolve(false);
  return new Promise((resolve) => {
    let text = "";
    const c = net.connect(socket);
    const done = (ok: boolean) => (clearTimeout(late), c.destroy(), resolve(ok));
    const late = setTimeout(() => done(false), HEALTH_MS);
    c.setEncoding("utf8");
    c.on("connect", () => c.write(`${JSON.stringify({ command: "health", input: {} })}\n`));
    c.on("data", (d) => {
      text += d;
      const end = text.indexOf("\n");
      if (end < 0) return;
      try {
        done(JSON.parse(text.slice(0, end)).ok === true);
      } catch {
        done(false);
      }
    });
    c.on("error", () => done(false));
    c.on("end", () => done(false));
  });
}

async function endChild(child: ChildProcess, gone: Promise<unknown>, graceMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  const late = setTimeout(() => child.kill("SIGKILL"), graceMs);
  await gone;
  clearTimeout(late);
}

export const agentVmsFor = (total: number) => (total < 8 * 1024 ** 3 ? 1 : 2);

interface AssistantEngineStart {
  code: string;
  home: string;
  agentVm: string | null;
  connectionEngine: string;
  frontDoor: string;
  output: string;
  maxOutputBytes?: number;
  key?: Buffer;
}

export async function startAssistantEngine(o: AssistantEngineStart, signal: AbortSignal): Promise<Started & { connectionEngine: string }> {
  const write = cappedWriter(o.output, o.maxOutputBytes ?? MAX_BYTES);
  const args = [path.join(o.code, "src", "main.ts"), "--home", o.home, "--connection-engine", o.connectionEngine, "--front-door", o.frontDoor];
  if (o.agentVm) args.push("--agent-vm", o.agentVm);
  args.push("--agent-vms", String(agentVmsFor(totalmem())));
  if (o.key) args.push("--sealed");
  const child = spawn(process.execPath, args, { cwd: o.code, stdio: [o.key ? "pipe" : "ignore", "pipe", "pipe"] });
  child.stdout!.on("data", write);
  child.stderr!.on("data", write);
  if (o.key) {
    child.stdin!.on("error", () => {});
    child.stdin!.end(`${o.key.toString("base64url")}\n`);
  }
  const exited = new Promise<string>((resolve) => {
    child.once("error", (error) => resolve(`It could not start: ${error.message}`));
    child.once("exit", (code, sig) => resolve(howItEnded(code, sig)));
  });
  const stop = () => endChild(child, exited, ASSISTANT_STOP_GRACE_MS);
  try {
    await waitUntil("assistant engine", () => answersHealth(assistantSocket(o.home)), exited, signal);
  } catch (error) {
    await stop();
    throw error;
  }
  return { exited, stop, connectionEngine: o.connectionEngine };
}
