import { PROTOCOL, PROTOCOL_HEADER } from "@yourcanvas/protocol/signing";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { ask } from "../../src/control.ts";
import { homeNetworkNames, readHostNetwork } from "../../src/home-network.ts";
import { homePaths } from "../../src/home.ts";
import { newKey, signatureHeaders, type DeviceKey } from "../../src/signing.ts";
import type { SupervisorState } from "../../src/supervisor.ts";
import { AGENT_VM, ASSISTANT_REPO, BUILT, CLIENT_DIST, ENGINE_REPO, freePort } from "../../krun/test/support.ts";
import { attachedPhone, phone, type Phone, type Tab } from "../support/android.ts";
import { NO_GALLERY } from "../support/home.ts";
import { assertMachinePrepared } from "../support/prepared.ts";

const MAIN = fileURLToPath(new URL("../../src/main.ts", import.meta.url));
const STAND_IN_SSH = process.env.YC_STAND_IN_SSH;
const STAND_IN_IMAGE = process.env.YC_STAND_IN_IMAGE ?? "node:26-trixie-slim";
const CHROME = "com.android.chrome";

const found = attachedPhone();
const skip = "none" in found ? found.none
  : !STAND_IN_SSH ? "YC_STAND_IN_SSH is not set: name an ssh host on the home network with Docker, for the stand-in MCP server."
  : false;

async function waitFor<T>(what: string, ms: number, check: () => Promise<T | undefined | false>): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const value = await check().catch(() => undefined);
    if (value) return value;
    if (Date.now() > until) throw new Error(`Not within ${ms / 1000} s: ${what}.`);
    await sleep(700);
  }
}

const STAND_IN = `
import http from "node:http";
const TOOL = { name: "send_note", title: "Send a note", description: "Sends a short note. A test's stand-in: it only records the call.",
  inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false },
  annotations: { readOnlyHint: false, destructiveHint: false } };
const answer = ({ id, method, params }) =>
  method === "initialize" ? { jsonrpc: "2.0", id, result: { protocolVersion: params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "Phone test stand-in", version: "1.0.0" } } }
  : method === "ping" ? { jsonrpc: "2.0", id, result: {} }
  : method === "tools/list" ? { jsonrpc: "2.0", id, result: { tools: [TOOL] } }
  : method === "tools/call" && params?.name === TOOL.name ? (console.log(JSON.stringify({ called: TOOL.name, arguments: params.arguments ?? {} })), { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "Noted." }] } })
  : { jsonrpc: "2.0", id, error: { code: -32601, message: "No method " + method } };
http.createServer((req, res) => {
  if (req.method !== "POST") return res.writeHead(405).end();
  let body = "";
  req.setEncoding("utf8").on("data", (d) => (body += d)).on("end", () => {
    let m;
    try { m = JSON.parse(body); } catch { return res.writeHead(400).end(); }
    if (Array.isArray(m) || m.id === undefined) return res.writeHead(202).end();
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer(m)));
  });
}).listen(8080, "0.0.0.0", () => console.log(JSON.stringify({ listening: 8080 })));
`;

async function standIn(host: string, name: string) {
  const ssh = (command: string, input?: string) => new Promise<string>((resolve, reject) => {
    const child = execFile("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", host, command], { encoding: "utf8", timeout: 120_000 }, (error, stdout, stderr) => error ? reject(new Error(`ssh ${host}: ${stderr || error.message}`)) : resolve(stdout));
    child.stdin!.end(input ?? "");
  });
  const script = `/tmp/${name}.mjs`;
  const stop = async () => void (await ssh(`docker rm -f ${name} >/dev/null 2>&1; rm -f ${script}`).catch(() => ""));
  try {
    await ssh(`cat > ${script} && chmod 644 ${script} && docker run -d --name ${name} -p 8080 -v ${script}:/stand-in.mjs:ro ${STAND_IN_IMAGE} node /stand-in.mjs >/dev/null`, STAND_IN);
    const logs = () => ssh(`docker logs ${name} 2>&1`);
    await waitFor("the stand-in listens", 60_000, async () => (await logs()).includes('"listening"'));
    const port = /:(\d+)\s*$/m.exec(await ssh(`docker port ${name} 8080/tcp | head -1`))?.[1];
    const address = (await ssh(`hostname -I`)).trim().split(/\s+/)[0];
    assert.ok(port && address && /^\d+\.\d+\.\d+\.\d+$/.test(address), `the stand-in's address on ${host}: ${address}:${port}`);
    return {
      url: `http://${address}:${port}/mcp`,
      calls: async () => (await logs()).split("\n").filter((l) => l.includes('"called"')).map((l) => JSON.parse(l) as { arguments: { text: string } }),
      stop,
    };
  } catch (error) {
    await stop();
    throw error;
  }
}

async function pastChromeNotices(p: Phone, until: () => Promise<boolean>, ms = 60_000): Promise<void> {
  const notices = [/^OK$/, /^Use without an account$/, /^Stay signed out$/, /^No thanks$/, /^Accept & continue$/, /^Got it$/];
  await waitFor("Chrome showing the page", ms, async () => {
    const notice = (await p.dump()).find((n) => (n.id.startsWith("android:id/button") || n.id.startsWith(`${CHROME}:id/`) || n.cls.endsWith("Button")) && notices.some((r) => r.test(n.text)));
    if (notice) return void (await p.tap(notice), await sleep(1_000));
    return until();
  });
}

test("a real Android phone in Chrome: the certificate warning, pairing, live updates, a browser restart and one approval", { skip, timeout: 20 * 60_000 }, async (t) => {
  const serial = (found as { serial: string }).serial;
  const p = phone(serial);
  const shots = process.env.YC_PHONE_SHOTS ? path.resolve(process.env.YC_PHONE_SHOTS) : undefined;
  if (shots) mkdirSync(shots, { recursive: true });
  let shot = 0;
  const screenshot = async (name: string) => shots && p.screenshot(path.join(shots, `${String(++shot).padStart(2, "0")}-${name}.png`));

  await p.shell("input keyevent KEYCODE_WAKEUP");
  const window = await p.shell("dumpsys window");
  assert.ok(!/isKeyguardShowing=true|mDreamingLockscreen=true/.test(window), "The phone is locked: unlock it, then run the test again.");

  await assertMachinePrepared(BUILT, { engine: ENGINE_REPO, code: ASSISTANT_REPO });
  assert.ok(existsSync(path.join(CLIENT_DIST, "index.html")), `The client is not built at ${CLIENT_DIST}: run pnpm build in yourcanvas-client.`);
  const address = homeNetworkNames(readHostNetwork()).find((n) => /^\d+\.\d+\.\d+\.\d+$/.test(n));
  assert.ok(address, "This computer has no address on the home network.");
  // Short: a Unix socket's path has at most 104 bytes on macOS.
  const dir = mkdtempSync(path.join(os.homedir(), ".cache", "yct-p-"));
  const port = await freePort();
  let supervisor: ChildProcess | undefined;
  let exited: Promise<unknown> = Promise.resolve();
  let stand: Awaited<ReturnType<typeof standIn>> | undefined;
  const tabs: Tab[] = [];
  t.after(async () => {
    for (const tab of tabs) await tab.close().catch(() => {});
    await p.closeTabs(new RegExp(`^https://${(address ?? "").replaceAll(".", "\\.")}:${port}/`)).catch(() => 0);
    await stand?.stop();
    if (supervisor && supervisor.exitCode === null && supervisor.signalCode === null) supervisor.kill("SIGTERM");
    await exited;
    rmSync(dir, { recursive: true, force: true });
  });
  const home = path.join(dir, "h");
  const paths = homePaths(home);
  mkdirSync(home, { mode: 0o700 });
  writeFileSync(paths.configuration, JSON.stringify({
    engineMachine: { kind: "krun", built: BUILT, code: ENGINE_REPO, port: await freePort(), cpus: 2, memoryMiB: 2048 },
    connectionEngine: { gallery: NO_GALLERY },
    assistantEngine: { code: ASSISTANT_REPO, agentVm: AGENT_VM },
    frontDoor: { port, network: true, names: [address], client: CLIENT_DIST },
  }));
  supervisor = spawn(process.execPath, [MAIN, "run", "--home", home], { stdio: ["ignore", "ignore", "pipe"] });
  supervisor.stderr!.on("data", (d) => writeFileSync(path.join(dir, "run.err"), d, { flag: "a" }));
  exited = new Promise((resolve) => supervisor!.once("exit", resolve));
  const state = async () => (await ask(paths.socket, "state", 5_000))?.answer as SupervisorState | undefined;
  await waitFor("both engines running", 5 * 60_000, async () => {
    const s = await state();
    return s?.connectionEngine.state === "running" && s.assistantEngine.state === "running";
  });
  await waitFor("the assistant engine's key on the connection engine's list", 60_000, async () => readFileSync(paths.log, "utf8").includes("The assistant engine's key is on the connection engine's key list."));
  const cert = readFileSync(paths.certificate, "utf8");

  const through = (target: string, o: { method?: string; headers?: Record<string, string>; body?: string } = {}) => new Promise<{ status: number; json: any }>((resolve, reject) => {
    const req = https.request({
      host: "127.0.0.1", port, path: target, method: o.method ?? "GET", ca: cert, servername: "localhost",
      headers: { host: `127.0.0.1:${port}`, [PROTOCOL_HEADER]: String(PROTOCOL), ...o.headers },
    }, (res) => {
      let text = "";
      res.on("data", (d) => (text += d));
      res.on("end", () => resolve({ status: res.statusCode!, json: text ? JSON.parse(text) : null }));
    });
    req.on("error", reject);
    req.end(o.body);
  });
  const link = new URL(execFileSync(process.execPath, [MAIN, "pairing-link", "--home", home], { encoding: "utf8" }).trim());
  const { privateKey, publicKey } = newKey();
  const paired = await through("/supervisor/pair", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Phone test", publicKey, code: new URLSearchParams(link.hash.slice(1)).get("code") }) });
  assert.equal(paired.status, 201, JSON.stringify(paired.json));
  const me: DeviceKey = { device: paired.json.id, privateKey };
  const call = async (method: string, target: string, data?: unknown) => {
    const body = data === undefined ? "" : JSON.stringify(data);
    const answer = await through(target, { method, body, headers: { ...(await signatureHeaders(me, method, target, body)), ...(body ? { "content-type": "application/json" } : {}) } });
    assert.ok(answer.status < 300, `${method} ${target}: ${answer.status} ${JSON.stringify(answer.json)}`);
    return answer.json;
  };

  stand = await standIn(STAND_IN_SSH!, `yc-phone-test-${createHash("sha256").update(dir).digest("hex").slice(0, 12)}`);
  const added = await call("POST", "/mcp-servers", { url: stand.url, name: "Phone test stand-in" });
  await call("POST", "/supervisor/mcp/set", { account: added.account, url: stand.url, home: true });
  const tool = (await call("POST", `/mcp-servers/${encodeURIComponent(added.account)}/refresh`)).tools?.find((x: { name: string }) => x.name === "send_note");
  assert.ok(tool?.on && tool.mode === "ask", `the stand-in's tool is on, Ask first: ${JSON.stringify(tool)}`);

  const door = (await call("GET", "/supervisor/state")).frontDoor as { address: string; certificate: string };
  assert.equal(door.address, `https://${address}:${port}`);
  const { code } = await call("POST", "/supervisor/devices/code", {});
  await p.openInChrome(`${door.address}/#code=${encodeURIComponent(code)}&certificate=${door.certificate}`);
  const page = async (tab: Tab) => tab.value<{ text: string; hash: string }>("({ text: document.body.innerText, hash: location.hash.replace(/code=[^&]*/, 'code=…') })");
  const tabAt = async () => {
    const tab = await p.tab(atHome, 60_000);
    tabs.push(tab);
    return tab;
  };
  const atHome = new RegExp(`^(https://${address.replaceAll(".", "\\.")}:${port}/|chrome-error://chromewebdata/)`);
  await pastChromeNotices(p, () => p.hasTab(atHome));
  let tab = await tabAt();
  const warning = await waitFor("Chrome's certificate warning", 30_000, async () => {
    const shown = await page(tab);
    return /Your connection is not private/.test(shown.text) && shown;
  });
  assert.ok(warning.text.includes(address), "the warning names the home's address");
  await screenshot("certificate-warning");
  await p.tapInPage(tab, /^Advanced$/);
  await waitFor("Chrome's way past the warning", 15_000, async () => /Proceed to/.test((await page(tab)).text));
  await p.tapInPage(tab, /^Proceed to /);
  await tab.close();

  tab = await tabAt();
  const asking = await waitFor("the client asking whether this is your home", 60_000, async () => {
    const shown = await page(tab);
    return /Is this your home\?/.test(shown.text) && shown;
  });
  assert.ok(asking.text.replace(/\s+/g, "").includes(door.certificate), "the client shows the certificate's fingerprint the link names");
  await screenshot("is-this-your-home");
  await p.tapInPage(tab, /^Connect$/);
  const phoneDevice = await waitFor("the phone on the home's device list", 30_000, async () =>
    (await call("GET", "/supervisor/devices")).devices.find((d: { id: string; revokedAt: string | null }) => d.id !== me.device && d.revokedAt === null) as { id: string; addedBy: string } | undefined);
  assert.equal(phoneDevice.addedBy, me.device, "the phone was added by the test's device");

  await waitFor("the canvas after the welcome", 90_000, async () => {
    const shown = await page(tab);
    if (shown.hash === "#/") return true;
    for (const step of [/^Skip for now$/, /^Start with an empty canvas$/, /^Start without AI/]) {
      if (await p.tapInPage(tab, step).catch(() => undefined)) await sleep(1_500);
    }
    return false;
  });
  const closeTips = async () => {
    if (!(await waitFor("the tips", 10_000, async () => /Close tips/.test((await page(tab)).text)).catch(() => false))) return false;
    await waitFor("the tips closed and kept", 20_000, async () => {
      if ((await tab.value(`localStorage.getItem("yourcanvas-tour")`)) === "seen") return true;
      await sleep(1_000);
      await p.tapInPage(tab, /^Close tips$/).catch(() => undefined);
      return false;
    });
    return true;
  };
  t.diagnostic(`The tips ${(await closeTips()) ? "were shown and closed" : "were not shown"}.`);

  const waiting = async (n: number) => /(\d+)\s*$/.exec(await tab.value<string>(`document.querySelector("#bar-approvals, #rail-approvals")?.innerText ?? ""`))?.[1] === String(n);
  await tab.value("window.__phoneTest = 'not reloaded'");
  const before = await call("POST", "/actions", { account: added.account, operation: "send_note", input: { text: "Asked before the restart" } });
  assert.equal(before.status, "pending");
  await waitFor("the first action on the phone, live", 20_000, () => waiting(1));
  assert.equal(await tab.value("window.__phoneTest"), "not reloaded", "it came live, without a reload");
  await screenshot("live-action");

  await sleep(10_000); // Chrome writes a page's storage to disk a few seconds after it changes; a person does not stop it at once.
  for (const old of tabs.splice(0)) await old.close();
  await p.shell(`am force-stop ${CHROME}`);
  await p.shell(`monkey -p ${CHROME} -c android.intent.category.LAUNCHER 1 >/dev/null 2>&1`);
  await pastChromeNotices(p, () => p.hasTab(atHome));
  tab = await tabAt();
  if (await waitFor("the page or the warning after the restart", 30_000, async () => /\S/.test((await page(tab)).text)).then(async () => /Your connection is not private/.test((await page(tab)).text))) {
    t.diagnostic("After Chrome restarted it warned about the certificate again; went past it once more.");
    await p.tapInPage(tab, /^Advanced$/);
    await waitFor("Chrome's way past the warning", 15_000, async () => /Proceed to/.test((await page(tab)).text));
    await p.tapInPage(tab, /^Proceed to /);
    await tab.close();
    tabs.splice(0);
    tab = await tabAt();
  }
  await waitFor("the page after Chrome restarted", 60_000, async () => (await page(tab)).hash === "#/");
  await tab.value("window.__phoneTest = 'not reloaded'");
  const menu = await waitFor("Chrome's menu button", 10_000, () => p.find(/^Customize and control Google Chrome$/));
  await p.tap(menu);
  await p.tap(await waitFor("Chrome's Refresh", 10_000, () => p.find(/^Refresh$|^Reload$/)));
  await waitFor("the page reloaded", 30_000, async () => (await tab.value("window.__phoneTest ?? null")) === null);
  await waitFor("the waiting action, after the restart and reload", 30_000, () => waiting(1));
  assert.equal((await call("GET", "/supervisor/devices")).devices.find((d: { id: string }) => d.id === phoneDevice.id)?.revokedAt, null, "the phone stays paired");
  if (await closeTips()) t.diagnostic("After Chrome was stopped the tips were shown again: the page's storage written before it was not all kept.");
  await tab.value("window.__phoneTest = 'not reloaded'");
  const after = await call("POST", "/actions", { account: added.account, operation: "send_note", input: { text: "Asked after the restart" } });
  await waitFor("the second action on the phone, live after the restart", 20_000, () => waiting(2));
  assert.equal(await tab.value("window.__phoneTest"), "not reloaded", "it came live, without a reload");
  await screenshot("after-restart");

  await p.tapInPage(tab, /^Approvals/, "a.approvals, #bar-approvals, #rail-approvals");
  await waitFor("the approvals", 15_000, async () => /Actions to approve/.test((await page(tab)).text));
  await p.tapInPage(tab, /^Look at it$/);
  const shown = await waitFor("the approval's card", 15_000, async () => {
    const text = await tab.value<string>(`[...document.querySelectorAll("dialog[open]")].map((d) => d.innerText).join("\\n")`);
    return /Approve this\?/.test(text) && /Asked (before|after) the restart/.test(text) && text;
  });
  const sent = /Asked (before|after) the restart/.exec(shown)![0];
  await screenshot("approve-this");
  await p.tapInPage(tab, /^Approve$/);
  await waitFor("the phone saying it was approved", 20_000, async () => /Approved\. It is being sent now, once\./.test(await tab.value<string>("document.body.innerText")));
  await screenshot("approved");
  const id = sent === "Asked before the restart" ? before.id : after.id;
  const done = await waitFor("the approved action done", 60_000, async () => {
    const action = (await call("GET", "/actions")).find((a: { id: string }) => a.id === id);
    return action?.status === "done" && action;
  });
  assert.equal(done.approvedBy, phoneDevice.id, "the phone approved it");
  assert.deepEqual((await stand.calls()).map((c) => c.arguments.text), [sent], "the stand-in got the one approved action, exactly as shown");

  await p.tapInPage(tab, /^Close$/).catch(() => undefined);
  await call("DELETE", `/supervisor/devices/${encodeURIComponent(phoneDevice.id)}`);
  await waitFor("the phone saying it is no longer connected", 30_000, async () => /no longer connected/.test((await page(tab)).text));
  await screenshot("unpaired");
});
