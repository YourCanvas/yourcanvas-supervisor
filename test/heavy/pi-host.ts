import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify, parseArgs } from "node:util";
import { ASSISTANT_REPO as AE, testHooks } from "../../krun/test/support.ts";
import { parseConfiguration } from "../../src/configuration.ts";
import { ask } from "../../src/control.ts";
import { homePaths } from "../../src/home.ts";
import type { SupervisorState } from "../../src/supervisor.ts";

const { values } = parseArgs({ options: { names: { type: "string" }, client: { type: "string" } } });
const MAIN = path.resolve(import.meta.dirname, "../../src/main.ts");
const say = (line: object) => process.stdout.write(`${JSON.stringify(line)}\n`);

const freePort = () => new Promise<number>((resolve) => {
  const s = net.createServer().listen(0, "0.0.0.0", () => {
    const { port } = s.address() as net.AddressInfo;
    s.close(() => resolve(port));
  });
});

const dir = mkdtempSync(path.join(os.tmpdir(), "yct-pi-"));
const home = path.join(dir, "h");
const paths = homePaths(home);
const cleanups: Array<() => unknown> = [];
const hooks = await testHooks({ after: (fn) => void cleanups.push(fn as () => unknown) }, dir);
const { startStandInVendor } = await import(path.join(AE, "test/stand-ins/vendor.ts"));
const { request } = await import(path.join(AE, "src/command-socket.ts"));
const vendor = await startStandInVendor({ now: Date.now });
let account = "";
vendor.claudeReply = (body: { messages?: Array<{ role: string; content: unknown }> }) => {
  const results = (body.messages ?? []).filter((m) => m.role === "user").flatMap((m) => (Array.isArray(m.content) ? m.content : []))
    .filter((b: { type?: string }) => b?.type === "tool_result");
  if (results.length === 0) {
    return { tool: "mcp__connection-engine__ask_action", input: { account, operation: "mail.send", input: { to: "bram@webmail.test", subject: "From the home server", body: "Sent after your approval." } } };
  }
  return { tool: "mcp__assistant-engine__set_result", input: { markdown: "I asked to send the mail to bram@webmail.test; it waits for your approval." } };
};

const settings = {
  engineMachine: { kind: "krun", port: await freePort(), ...(process.env.YCE_MACHINE ? { built: process.env.YCE_MACHINE } : {}) },
  connectionEngine: { gallery: hooks.address },
  assistantEngine: { code: AE, agentVm: process.env.YCE_AGENTVM ?? null },
  frontDoor: { port: await freePort(), network: true, names: values.names!.split(","), client: path.resolve(values.client!) },
};
mkdirSync(home, { mode: 0o700 });
writeFileSync(paths.configuration, JSON.stringify(settings));
const configuration = parseConfiguration(settings, home);

let supervisor: { child: ChildProcess; exited: Promise<unknown> } | undefined;
async function start(): Promise<void> {
  const child = spawn(process.execPath, [MAIN, "run", "--home", home, "--test-hooks", hooks.file], { stdio: ["ignore", "ignore", "pipe"] });
  child.stderr!.on("data", (d) => writeFileSync(path.join(dir, "run.err"), d, { flag: "a" }));
  supervisor = { child, exited: new Promise((resolve) => child.once("exit", resolve)) };
  for (const end = Date.now() + 300_000; ; await sleep(500)) {
    const s = (await ask(paths.socket, "state", 5_000).catch(() => undefined))?.answer as SupervisorState | undefined;
    const log = (() => { try { return readFileSync(paths.log, "utf8"); } catch { return ""; } })();
    if (s?.connectionEngine.state === "running" && s.assistantEngine.state === "running" && log.includes("The assistant engine's key is on the connection engine's key list.")) break;
    if (child.exitCode !== null || Date.now() > end) throw new Error(`The supervisor did not get both engines running: ${log.slice(-1500)}`);
  }
}
async function stop(): Promise<void> {
  if (supervisor && supervisor.child.exitCode === null && supervisor.child.signalCode === null) supervisor.child.kill("SIGTERM");
  await supervisor?.exited;
  supervisor = undefined;
}

const ae = (command: string, input: object) => request(configuration.assistantEngine.home, command, input).then((a: { ok: boolean; data?: unknown; error?: { message: string } }) => {
  if (!a.ok) throw new Error(`${command}: ${a.error?.message}`);
  return a.data;
});

async function end(code: number) {
  await stop().catch(() => {});
  for (const cleanup of cleanups) await Promise.resolve(cleanup()).catch(() => {});
  await vendor.close().catch(() => {});
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  process.exit(code);
}

try {
  const began = Date.now();
  await start();
  if (!readFileSync(paths.log, "utf8").includes("Test hooks are on")) throw new Error("The supervisor's log does not say its test hooks are on.");
  await ae("settings.take", { harness: "claude code", settings: { env: { ANTHROPIC_BASE_URL: vendor.url } } });
  await ae("sign-in.take", { harness: "claude code", signIn: vendor.keySignIn("claude code") });
  await ae("default.set", { harness: "claude code" });
  const link = (await promisify(execFile)(process.execPath, [MAIN, "pairing-link", "--home", home])).stdout.trim();
  say({ started: Date.now() - began, link });
} catch (error) {
  say({ error: (error as Error).message });
  await end(1);
}

for await (const line of createInterface({ input: process.stdin })) {
  const [word, arg] = line.trim().split(" ");
  try {
    if (word === "account") {
      account = arg!;
      say({ account });
    } else if (word === "vendor") {
      say({ calls: vendor.calls.filter((c: { signedIn: boolean }) => c.signedIn).length });
    } else if (word === "restart") {
      const began = Date.now();
      await stop();
      const stopped = Date.now() - began;
      await start();
      say({ restarted: true, stopped, started: Date.now() - began - stopped });
    } else if (word === "end") {
      break;
    }
  } catch (error) {
    say({ error: (error as Error).message });
  }
}
await end(0);
