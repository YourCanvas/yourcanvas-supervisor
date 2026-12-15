import { execFileSync } from "node:child_process";
import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { TestContext } from "node:test";
import { runInMachine, startMachine, type MachineFiles, type MachineOptions, type RunningMachine } from "../machine.ts";
import { makeCertificate } from "../../src/certificate.ts";
import { BUNDLE_FILE, SIGNATURE_FILE } from "@yourcanvas/protocol/bundle";
import { galleryFetcher, type GalleryFetcher } from "../../src/gallery.ts";
import { savedLogins } from "../../src/logins.ts";
import { HOST, newKey, publicHalf, signatureHeaders } from "../../src/signing.ts";

/** Not grep: it holds a line of zeros whole (gigabytes), and on a Mac misses what lies past one. */
export async function holdsAny(file: string, texts: string[]): Promise<boolean> {
  const needles = texts.map((text) => Buffer.from(text));
  const overlap = Math.max(...needles.map((needle) => needle.length)) - 1;
  const buf = Buffer.alloc((1 << 22) + overlap);
  const handle = await open(file, "r");
  try {
    for (let kept = 0, at = 0; ;) {
      const { bytesRead } = await handle.read(buf, kept, buf.length - kept, at);
      if (bytesRead === 0) return false;
      at += bytesRead;
      const end = kept + bytesRead;
      const seen = buf.subarray(0, end);
      if (needles.some((needle) => seen.includes(needle))) return true;
      kept = Math.min(overlap, end);
      buf.copy(buf, 0, end - kept, end);
    }
  } finally {
    await handle.close();
  }
}

const beside = (repo: string) => path.resolve(import.meta.dirname, "../../..", repo);
export const BUILT = process.env.YCE_MACHINE ?? path.join(os.homedir(), ".cache/yce-machine");
export const AGENT_VM = path.resolve(process.env.YCE_AGENTVM ?? path.join(os.homedir(), ".cache/yce-agentvm"));
export const ENGINE_REPO = path.resolve(process.env.YCE_ENGINE_REPO ?? beside("yourcanvas-connection-engine"));
export const ASSISTANT_REPO = path.resolve(process.env.YCE_ASSISTANT_REPO ?? beside("yourcanvas-assistant-engine"));
export const CLIENT_REPO = path.resolve(process.env.YCE_CLIENT_REPO ?? beside("yourcanvas-client"));
export const CLIENT_DIST = path.resolve(process.env.YC_CLIENT_DIST ?? path.join(beside("yourcanvas-client"), "dist"));
export const GALLERY = process.env.YC_GALLERY ?? path.join(path.dirname(ENGINE_REPO), "yourcanvas-gallery");

export function assistantCode(dir: string): string {
  const code = path.join(dir, "ae-code");
  mkdirSync(code);
  execFileSync("sh", ["-c", `git -C "$0" archive "$1" | tar -x -C "$2"`, ASSISTANT_REPO, process.env.YCE_ASSISTANT_REF ?? "main", code]);
  symlinkSync(path.join(ASSISTANT_REPO, "node_modules"), path.join(code, "node_modules"));
  return code;
}
export const CHROME = process.platform === "darwin" ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : "/usr/bin/google-chrome";
export const WEBMAIL_NAME = "webmail.test";
export const WEBMAIL_PORT = 8080;
export const WEBMAIL_ORIGIN = `http://${WEBMAIL_NAME}:${WEBMAIL_PORT}`;

const load = (file: string): Promise<any> => import(path.join(ENGINE_REPO, file));
export const engineClient = () => load("src/client/client.ts");
export const webmailServer = () => load("fixtures/webmail/server.ts");
export const playwright = () => load("node_modules/playwright-core/index.mjs");

/** Short enough for Unix socket paths (104 bytes on macOS). */
export function testDir(t: TestContext, prefix = "yct-m-"): string {
  const dir = mkdtempSync(path.join(os.homedir(), ".cache", prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export async function freePort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  const port = (s.address() as net.AddressInfo).port;
  await new Promise((r) => s.close(r));
  return port;
}

interface Webmail {
  origin: string;
  socket: string;
  users: { email: string; password: string }[];
  close(): Promise<void>;
}

export async function hostWebmail(dir: string): Promise<Webmail> {
  const { startWebmail, WEBMAIL_USERS } = await webmailServer();
  const webmail = await startWebmail({ port: 0, host: "127.0.0.1" });
  const socket = path.join(dir, "webmail.sock");
  const port = Number(new URL(webmail.origin).port);
  const bridge = net.createServer((c) => {
    const u = net.connect(port, "127.0.0.1");
    c.pipe(u).pipe(c);
    c.on("error", () => u.destroy());
    u.on("error", () => c.destroy());
  });
  await new Promise<void>((r) => bridge.listen(socket, () => r()));
  return {
    origin: webmail.origin, socket, users: WEBMAIL_USERS,
    async close() {
      bridge.close();
      await webmail.close();
    },
  };
}

export function machineOptions(dir: string, port: number, webmail?: Webmail, gallery?: { key: string; socket: string }): MachineOptions {
  return {
    launcher: path.join(BUILT, "bin/yce-machine-launch"), root: path.join(BUILT, "engine-root.img"), engine: ENGINE_REPO,
    data: path.join(dir, "data.img"), dir: path.join(dir, "run"), port,
    language: "en-US", timeZone: "Europe/Amsterdam", hostKey: publicHalf(HOST_KEY),
    hostServices: webmail ? [{ name: WEBMAIL_NAME, port: WEBMAIL_PORT, socket: webmail.socket }] : [],
    ...(gallery ? { logins: gallery.socket, testGalleryKeys: [gallery.key] } : {}),
  };
}

interface TestGallery {
  key: string;
  fetcher: GalleryFetcher;
  address: string;
  ca: string;
}

export async function testGallery(t: Pick<TestContext, "after">, dir: string): Promise<TestGallery> {
  const keyFile = path.join(dir, "gallery-key.pem");
  writeFileSync(keyFile, generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  const out = path.join(dir, "gallery");
  const tool = (...args: string[]) => execFileSync(process.execPath, ["node_modules/@yourcanvas/protocol/dist/bundle-tool.js", ...args, "--key", keyFile], { cwd: ENGINE_REPO, encoding: "utf8" });
  const withdrawn = path.join(dir, "withdrawn.json");
  writeFileSync(withdrawn, "[]\n");
  const restored = path.join(dir, "restored.json");
  writeFileSync(restored, "[]\n");
  tool("make", "--packages", path.join(ENGINE_REPO, "fixtures/catalogue"), "--serial", "1", "--withdrawn", withdrawn, "--restored", restored, "--out", out);
  const key = tool("public-key").trim();
  const files: Record<string, Buffer> = {
    [`/gallery/${BUNDLE_FILE}`]: readFileSync(path.join(out, BUNDLE_FILE)), [`/gallery/${SIGNATURE_FILE}`]: readFileSync(path.join(out, SIGNATURE_FILE)),
  };
  const { cert, key: tls } = makeCertificate([]);
  const server = https.createServer({ cert, key: tls }, (req, res) => {
    const body = files[req.url!];
    if (!body) return void res.writeHead(404).end();
    res.writeHead(200).end(body);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  t.after(() => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))));
  const address = `https://127.0.0.1:${(server.address() as net.AddressInfo).port}/gallery/`;
  return { key, fetcher: galleryFetcher({ address, ca: cert, log: () => {} }), address, ca: cert };
}

export async function galleryLogins(t: TestContext, dir: string, gallery: TestGallery): Promise<{ key: string; socket: string }> {
  const home = path.join(dir, "logins-home");
  mkdirSync(home, { mode: 0o700 });
  const socket = path.join(dir, "logins.sock");
  const port = await savedLogins({ home, form: () => ({ sealed: false }), log: () => {}, gallery: gallery.fetcher }).serve(socket);
  t.after(() => port.close());
  return { key: gallery.key, socket };
}

export const offersWebmail = (catalogue: { sources?: Array<{ id?: string }> } | null | undefined): boolean =>
  catalogue?.sources?.some((s) => s.id === "webmail") ?? false;

export async function untilOffered(client: { json(method: string, path: string): Promise<any> }): Promise<void> {
  let catalogue: any;
  for (let i = 0; i < 300 && !offersWebmail(catalogue); i++) {
    if (i) await sleep(100);
    catalogue = await client.json("GET", "/catalogue");
  }
  if (!offersWebmail(catalogue)) throw new Error(`The engine's catalogue never offered the test webmail: ${JSON.stringify(catalogue).slice(0, 400)}`);
  if (catalogue.from !== "test") throw new Error(`The test's catalogue says it is from ${catalogue.from}, not from a test.`);
}

export async function testHooks(t: Pick<TestContext, "after">, dir: string): Promise<{ address: string; file: string; users: Webmail["users"] }> {
  const gallery = await testGallery(t, dir);
  const webmail = await hostWebmail(dir);
  t.after(() => webmail.close());
  const file = path.join(dir, "test-hooks.json");
  const hostServices = [{ name: WEBMAIL_NAME, port: WEBMAIL_PORT, socket: webmail.socket }];
  writeFileSync(file, JSON.stringify({ galleryKeys: [gallery.key], galleryCa: gallery.ca, hostServices }));
  return { address: gallery.address, file, users: webmail.users };
}

export async function webmailAccount(engine: string, key: { device: string; privateKey: KeyObject; publicKey: string }, user: Webmail["users"][number]): Promise<string> {
  const { EngineClient } = await engineClient();
  const signedIn = await signInThroughView(new EngineClient(engine, key), engine, user);
  if (signedIn.state !== "signed in" || !signedIn.account) throw new Error(`The test webmail's sign-in ended ${JSON.stringify(signedIn)}`);
  return signedIn.account;
}

export async function start(t: TestContext, options: MachineOptions): Promise<RunningMachine> {
  const machine = await startMachine(options);
  t.after(() => machine.kill());
  return machine;
}

const HOST_KEY = { device: HOST, privateKey: newKey().privateKey };

export async function giveKeyList(url: string, key: { device: string | null; publicKey: string }): Promise<void> {
  key.device = "person";
  const body = JSON.stringify([{ id: "person", publicKey: key.publicKey, role: "person" }]);
  const res = await fetch(`${url}/host/devices`, { method: "PUT", body, headers: { ...(await signatureHeaders(HOST_KEY, "PUT", "/host/devices", body)), "content-type": "application/json" } });
  if (!res.ok) throw new Error(`The engine did not take the key list: ${res.status} ${await res.text()}`);
}

const PAGE = `<!doctype html><meta charset="utf-8"><style>html, body { height: 100%; margin: 0; } body { display: flex; flex-direction: column; } #view { flex: 1; min-height: 0; }</style>
<button type="button" id="done">I am signed in</button><div id="view"></div>
<script type="module">
  import { openView } from "/view/view.js";
  const socket = new URLSearchParams(location.search).get("socket");
  window.view = openView(document.getElementById("view"), { socket });
  document.getElementById("done").onclick = async () => window.view.say(await window.yceDone());
</script>`;

export async function signInThroughView(client: any, url: string, user: { email: string; password: string }): Promise<{ state: string; account?: string; reason?: string }> {
  const { chromium } = await playwright();
  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  try {
    const page = await (await browser.newContext({ viewport: { width: 1400, height: 1060 } })).newPage();
    const signIn = await client.json("POST", "/sign-ins", { source: "webmail", settings: { server: WEBMAIL_ORIGIN } });
    const link = await client.json("POST", `/sign-ins/${signIn.id}/view`);
    let ended: { state: string; account?: string; reason?: string } | undefined;
    await page.exposeFunction("yceDone", async () => {
      const done = await client.json("POST", `/sign-ins/${signIn.id}/done`);
      ended = done;
      return done.state === "signed in" ? "Signed in. You can close this page." : done.reason;
    });
    await page.goto(`${url}/view/view.js?socket=${encodeURIComponent(link.socket)}`);
    await page.setContent(PAGE);
    const drawn = () => page.evaluate(() => {
      const c = document.querySelector("#view canvas") as HTMLCanvasElement | null;
      if (!c || !c.width) return false;
      const d = c.getContext("2d")!.getImageData(0, 0, c.width, c.height).data;
      for (let i = 4; i < d.length; i += 4 * 97) if (d[i] !== d[0]) return true;
      return false;
    });
    for (let i = 0; i < 120 && !(await drawn()); i++) await sleep(250);
    if (!(await drawn())) throw new Error("The view showed no picture of the sign-in browser.");
    await sleep(1500);
    await page.locator("#view canvas").click();
    await sleep(300);
    await page.keyboard.press("Tab");
    await sleep(300);
    await page.keyboard.type(user.email, { delay: 30 });
    await page.keyboard.press("Tab");
    await sleep(300);
    await page.keyboard.type(user.password, { delay: 30 });
    await page.keyboard.press("Enter");
    await sleep(2500);
    await page.getByRole("button", { name: "I am signed in" }).click();
    for (let i = 0; i < 300 && !ended; i++) await sleep(100);
    if (!ended) throw new Error("The sign-in did not end.");
    return ended;
  } finally {
    await browser.close();
  }
}

export async function profileExits(files: MachineFiles, out: string): Promise<string[]> {
  const read = `const p = process.argv[1] + "Default/Preferences"; console.log(JSON.parse(require("node:fs").readFileSync(p, "utf8")).profile.exit_type)`;
  const code = await runInMachine({
    ...files, out,
    command: `for d in /home/yce/engine/profiles/*/; do /usr/local/libexec/yce-account run "$(stat -c %u "$d")" /usr/local/bin/node -e '${read}' "$d"; done > /out/exits 2>&1\n`,
  });
  const exits = readFileSync(path.join(out, "exits"), "utf8").trim().split("\n");
  if (code !== 0) throw new Error(`The profiles' exits could not be read: ${exits.join(" / ")}`);
  return exits;
}
