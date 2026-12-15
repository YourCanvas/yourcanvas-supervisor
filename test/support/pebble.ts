import { spawn, execFileSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { makeCertificate } from "../../src/certificate.ts";
import { testDir } from "./home.ts";

const VERSION = "v2.10.3";
const SHA256: Record<string, string> = {
  "pebble-darwin-arm64": "4d829e2bcb4541e6d4ecd0a9cf3d1350e83699d8929a51bba5cb500aef599096",
  "pebble-darwin-amd64": "bc1bbf5f923e355ee7f4f3ca88b9eb606e95ec7c326787ce09e83330bb8480b2",
  "pebble-linux-arm64": "1dc8fa9b1dd68529eb62fe685d3a40d5929cea8a17fefbff0940aed0901a1a47",
  "pebble-linux-amd64": "7e33cf3e426b67e9e647c44e8cc91683caa8ab331f7a99e5e27fcee291c4c7e2",
  "pebble-challtestsrv-darwin-arm64": "e1153fa0f723d5c55779225c5762c93c9290fcaafdab816cd4f9afdc2ce67796",
  "pebble-challtestsrv-darwin-amd64": "d241a3a59b54cf554b175c1f2f01248ddf66dbf52744bd8fcc142906de0e1b90",
  "pebble-challtestsrv-linux-arm64": "3e8af6b09afbe06f8274caeeabccf4972fd433226d6592e6cc7bf90006cc1982",
  "pebble-challtestsrv-linux-amd64": "00b2c5ef525cd8ad56cda898a7cac6169a10b0fd3f2a7456fe0cec92e7b36cb6",
};

const platform = () => `${process.platform}-${process.arch === "x64" ? "amd64" : process.arch}`;

async function program(name: "pebble" | "pebble-challtestsrv"): Promise<string> {
  const dir = process.env.YCE_PEBBLE_DIR ?? path.join(tmpdir(), `yc-pebble-${VERSION}`);
  const file = path.join(dir, name);
  if (existsSync(file)) return file;
  if (!import.meta.main) throw new Error("Run pnpm test:prepare before the offline tests to install Pebble.");
  const archive = `${name}-${platform()}`;
  const sha = SHA256[archive];
  if (!sha) throw new Error(`Pebble ${VERSION} has no release pinned here for ${platform()}.`);
  const answer = await fetch(`https://github.com/letsencrypt/pebble/releases/download/${VERSION}/${archive}.tar.gz`);
  if (!answer.ok) throw new Error(`Pebble's release could not be fetched (${answer.status}).`);
  const bytes = Buffer.from(await answer.arrayBuffer());
  if (createHash("sha256").update(bytes).digest("hex") !== sha) throw new Error(`Pebble's ${archive} is not the release pinned here.`);
  mkdirSync(dir, { recursive: true });
  const unpack = mkdtempSync(path.join(dir, "unpack-"));
  try {
    writeFileSync(path.join(unpack, "archive.tar.gz"), bytes);
    execFileSync("tar", ["-xzf", "archive.tar.gz"], { cwd: unpack });
    const [os, arch] = platform().split("-");
    const inner = path.join(unpack, archive, os!, arch!, name);
    chmodSync(inner, 0o755);
    renameSync(inner, file);
  } finally {
    rmSync(unpack, { recursive: true, force: true });
  }
  return file;
}

const freePort = () => new Promise<number>((resolve, reject) => {
  const s = net.createServer();
  s.on("error", reject);
  s.listen(0, "127.0.0.1", () => {
    const { port } = s.address() as net.AddressInfo;
    s.close(() => resolve(port));
  });
});

export interface Pebble {
  directory: string;
  ca: string;
  dns: { set: (host: string, value: string) => Promise<void>; clear: (host: string) => Promise<void> };
  setWindow(cert: string, start: Date, end: Date): Promise<void>;
  setAnswer(cert: string, answer: string): Promise<void>;
  status(cert: string): Promise<string>;
  output(): string;
}

export async function pebble(t: test.TestContext, { validitySeconds = 7_776_000 } = {}): Promise<Pebble> {
  const [pebbleFile, challFile] = await Promise.all([program("pebble"), program("pebble-challtestsrv")]);
  const dir = testDir(t);
  const [acmePort, managementPort, dnsPort, challPort] = await Promise.all([freePort(), freePort(), freePort(), freePort()]);
  const { cert, key } = makeCertificate([]);
  writeFileSync(path.join(dir, "pebble-cert.pem"), cert);
  writeFileSync(path.join(dir, "pebble-key.pem"), key);
  writeFileSync(path.join(dir, "pebble.json"), JSON.stringify({
    pebble: {
      listenAddress: `127.0.0.1:${acmePort}`, managementListenAddress: `127.0.0.1:${managementPort}`,
      certificate: path.join(dir, "pebble-cert.pem"), privateKey: path.join(dir, "pebble-key.pem"),
      httpPort: 5002, tlsPort: 5001, ocspResponderURL: "", externalAccountBindingRequired: false,
      retryAfter: { authz: 1, order: 1 }, keyAlgorithm: "ecdsa",
      profiles: { default: { description: "the test's", validityPeriod: validitySeconds } },
    },
  }));
  let out = "";
  const run = (file: string, args: string[], env: Record<string, string> = {}) => {
    const child = spawn(file, args, { cwd: dir, env: { PATH: process.env.PATH ?? "", ...env }, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    t.after(() => void child.kill("SIGKILL"));
    return child;
  };
  run(challFile, ["-management", `127.0.0.1:${challPort}`, "-dnsserver", `127.0.0.1:${dnsPort}`, "-http01", "", "-https01", "", "-tlsalpn01", "", "-doh", ""]);
  run(pebbleFile, ["-config", path.join(dir, "pebble.json"), "-dnsserver", `127.0.0.1:${dnsPort}`],
    { PEBBLE_VA_NOSLEEP: "1", PEBBLE_AUTHZREUSE: "0", PEBBLE_WFE_NONCEREJECT: "0" });

  const chall = (what: string, body: unknown) => fetch(`http://127.0.0.1:${challPort}/${what}`, { method: "POST", body: JSON.stringify(body) }).then((r) => {
    if (!r.ok) throw new Error(`challtestsrv ${what}: ${r.status}`);
  });
  const management = async (route: string, body?: unknown): Promise<{ status: number; text: string }> => {
    const https = await import("node:https");
    return new Promise((resolve, reject) => {
      const req = https.request({ host: "127.0.0.1", port: managementPort, path: route, method: body === undefined ? "GET" : "POST", ca: cert, servername: "localhost", headers: { "user-agent": "yourcanvas-supervisor test" } }, (res) => {
        let text = "";
        res.on("data", (d) => (text += d));
        res.on("end", () => resolve({ status: res.statusCode!, text }));
      });
      req.on("error", reject);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });
  };
  async function setAnswer(pem: string, answer: string) {
    const r = await management("/set-renewal-info/", { Certificate: pem, ARIResponse: answer });
    if (r.status !== 200) throw new Error(`set-renewal-info: ${r.status} ${r.text}`);
  }
  const directory = `https://localhost:${acmePort}/dir`;
  for (let i = 0; ; i++) {
    try {
      await chall("clear-txt", { host: "ready.invalid." });
      if ((await management("/roots/0")).status === 200) break;
    } catch {}
    if (i > 200) throw new Error(`Pebble did not start:\n${out}`);
    await sleep(50);
  }
  return {
    directory, ca: cert,
    dns: { set: (host, value) => chall("set-txt", { host, value }), clear: (host) => chall("clear-txt", { host }) },
    setWindow: (pem, start, end) => setAnswer(pem, JSON.stringify({ suggestedWindow: { start: start.toISOString(), end: end.toISOString() } })),
    setAnswer,
    async status(pem) {
      const serial = new X509Certificate(pem).serialNumber;
      const r = await management(`/cert-status-by-serial/${serial}`);
      return JSON.parse(r.text).Status;
    },
    output: () => out,
  };
}

export const leaf = (chain: string) => `${chain.split("-----END CERTIFICATE-----")[0]}-----END CERTIFICATE-----\n`;

if (import.meta.main) await Promise.all([program("pebble"), program("pebble-challtestsrv")]);
