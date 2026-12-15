import { PROTOCOL, PROTOCOL_HEADER } from "@yourcanvas/protocol/signing";
import { readFileSync } from "node:fs";
import https from "node:https";
import path from "node:path";
import type { test } from "node:test";
import { homePaths } from "../../src/home.ts";
import type { HostNetwork } from "../../src/home-network.ts";
import type { AddressChecks } from "../../src/home-addresses.ts";
import { signatureHeaders, type DeviceKey } from "../../src/signing.ts";
import { startSupervisor } from "../../src/supervisor.ts";
import { testConfiguration, testDir, until } from "./home.ts";
import { pairer } from "./pair.ts";
import { standInMachine } from "./stand-in-machine.ts";

export interface Answer { status: number; headers: Record<string, unknown>; text: string; bytes: Buffer; json: any }

export async function door(t: test.TestContext, { client = null as string | null, frontDoor = { names: ["pi4.local"] } as Record<string, unknown>, hostNetwork = undefined as (() => HostNetwork) | undefined, names = undefined as { everyMs?: number; now?: () => number; checks?: AddressChecks } | undefined } = {}) {
  const dir = testDir(t);
  const home = path.join(dir, "home");
  const configuration = testConfiguration(dir, { client, ...frontDoor });
  const port = configuration.frontDoor.port;
  const machine = standInMachine(dir);
  const supervisor = await startSupervisor({ home, configuration, machine, hostNetwork, names, updates: { again: () => {} } });
  t.after(() => supervisor.stop());
  const log = () => readFileSync(homePaths(home).log, "utf8");
  await until(async () => (await supervisor.state()).assistantEngine.state === "running");
  await until(() => log().includes("The assistant engine's key is on the connection engine's key list."));
  const cert = readFileSync(homePaths(home).certificate, "utf8");
  const engine = `http://127.0.0.1:${readFileSync(path.join(dir, "port-0"), "utf8")}`;
  const request = (target: string, o: { method?: string; headers?: Record<string, string>; body?: string; host?: string } = {}) =>
    new Promise<Answer>((resolve, reject) => {
      const req = https.request({
        host: "127.0.0.1", port, path: target, method: o.method ?? "GET", ca: cert, servername: "localhost",
        headers: { host: o.host ?? `127.0.0.1:${port}`, [PROTOCOL_HEADER]: String(PROTOCOL), ...o.headers },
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
  const device = pairer(request, homePaths(home).socket);
  const signed = async (key: DeviceKey, method: string, target: string, body = "", host?: string) =>
    request(target, { method, body, host, headers: { ...(await signatureHeaders(key, method, target, body)), ...(body ? { "content-type": "application/json" } : {}) } });
  return { dir, home, port, cert, configuration, engine, machine, supervisor, request, device, signed, log };
}
