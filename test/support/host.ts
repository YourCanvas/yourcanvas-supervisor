import { PROTOCOL, PROTOCOL_HEADER } from "@yourcanvas/protocol/signing";
import { readdirSync, readFileSync } from "node:fs";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import type { test } from "node:test";
import { ask } from "../../src/control.ts";
import { homePaths } from "../../src/home.ts";
import { signatureHeaders, type DeviceKey } from "../../src/signing.ts";
import { assistantSocket } from "@yourcanvas/protocol/socket-folder";
import type { Configuration } from "../../src/configuration.ts";
import { startSupervisor, type Supervisor } from "../../src/supervisor.ts";
import type { Answer } from "./door.ts";
import { testConfiguration, testDir, until } from "./home.ts";
import { pairer } from "./pair.ts";
import { mint } from "./secrets.ts";
import { standInMachine, type StandInMachine } from "./stand-in-machine.ts";

export function holding(dir: string, text: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.join(e.parentPath, e.name))
    .filter((file) => readFileSync(file).includes(text));
}

export async function host(t: test.TestContext, { configure = (_c: Configuration) => {}, options = {} as Partial<Parameters<typeof startSupervisor>[0]> } = {}) {
  const dir = testDir(t);
  const home = path.join(dir, "home");
  const ae = path.join(dir, "ae");
  const configuration = testConfiguration(dir);
  configure(configuration);
  const port = configuration.frontDoor.port;
  let supervisor: Supervisor | undefined;
  let machine: StandInMachine;
  const start = async () => {
    machine = standInMachine(dir);
    supervisor = await startSupervisor({ ...options, home, configuration, machine });
  };
  await start();
  t.after(() => supervisor?.stop());
  const log = () => readFileSync(homePaths(home).log, "utf8");
  const running = async () => {
    const s = await supervisor!.state();
    return s.connectionEngine.state === "running" && s.assistantEngine.state === "running";
  };
  await until(running);
  await until(() => log().includes("The assistant engine's key is on the connection engine's key list."));
  const cert = readFileSync(homePaths(home).certificate, "utf8");

  const request = (target: string, o: { method?: string; headers?: Record<string, string>; body?: string } = {}) =>
    new Promise<Answer>((resolve, reject) => {
      const req = https.request({
        host: "127.0.0.1", port, path: target, method: o.method ?? "GET", ca: cert, servername: "localhost",
        headers: { host: `127.0.0.1:${port}`, [PROTOCOL_HEADER]: String(PROTOCOL), ...o.headers },
      }, (res) => {
        const parts: Buffer[] = [];
        res.on("data", (d: Buffer) => parts.push(d));
        res.on("end", () => {
          const bytes = Buffer.concat(parts);
          const text = bytes.toString("utf8");
          resolve({ status: res.statusCode!, headers: res.headers, text, bytes, json: (() => { try { return JSON.parse(text); } catch { return undefined; } })() });
        });
      });
      req.on("error", reject);
      req.end(o.body);
    });

  const engine = () => `http://127.0.0.1:${readFileSync(path.join(dir, `port-${machine.starts.length - 1}`), "utf8")}`;
  const standIn = (what: string, input: unknown = {}) => fetch(`${engine()}/stand-in/${what}`, { method: "POST", body: JSON.stringify(input) });
  const keys = async (): Promise<{ keys: { id: string; role: string }[] | null; received: number }> => (await fetch(`${engine()}/stand-in/keys`)).json();

  return {
    standIn, engine, keys,
    machine: () => machine,
    dir, home, ae, port, cert, log, running, request,
    state: () => supervisor!.state(),
    supervisor: () => supervisor!,
    crashEngine: () => machine.starts.at(-1)!.child.kill("SIGKILL"),
    async restart() {
      await supervisor!.stop();
      await start();
    },
    stop: () => supervisor!.stop(),
    device: pairer(request, homePaths(home).socket),
    signed: async (key: DeviceKey, method: string, target: string, input?: unknown) => {
      const body = input === undefined ? "" : JSON.stringify(input);
      return request(target, { method, body, headers: { ...(await signatureHeaders(key, method, target, body)), ...(body ? { "content-type": "application/json" } : {}) } });
    },
    async encryptOn(password: string): Promise<string[]> {
      const socket = homePaths(home).socket;
      const on = (await ask(socket, "encrypt-on", 30_000, { password: mint(password) }))!;
      if (!on.ok) throw new Error(on.error);
      const { phrase, ask: two } = on.answer as { phrase: string[]; ask: [number, number] };
      mint(phrase.join(" "));
      const done = (await ask(socket, "encrypt-on-confirm", 60_000, { words: two.map((n) => phrase[n - 1]) }))!;
      if (!done.ok) throw new Error(done.error);
      await until(running);
      return phrase;
    },
    async terminalUnlock(password: string): Promise<string> {
      const reply = (await ask(homePaths(home).socket, "unlock", 30_000, { password }))!;
      return reply.ok ? "ok" : reply.error!;
    },
    signIn: (harness: string) =>
      new Promise<string>((resolve, reject) => {
        let text = "";
        const c = net.connect(assistantSocket(ae), () => c.write(`${JSON.stringify({ command: "sign-in.status" })}\n`));
        c.on("data", (d) => (text += d));
        c.on("end", () => resolve(JSON.parse(text).data.signIns.find((s: { harness: string }) => s.harness === harness).state));
        c.on("error", reject);
      }),
  };
}
