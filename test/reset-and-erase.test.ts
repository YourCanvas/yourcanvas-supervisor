import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes, X509Certificate } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { ask } from "../src/control.ts";
import { readEncryption } from "../src/encryption.ts";
import { homePaths } from "../src/home.ts";
import { newKey } from "../src/signing.ts";
import { startSupervisor } from "../src/supervisor.ts";
import { STAND_IN_ASSISTANT, testConfiguration, until } from "./support/home.ts";
import { holding, host } from "./support/host.ts";
import { standInMachine } from "./support/stand-in-machine.ts";
import { inATerminal, terminalText } from "./support/terminal.ts";

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const PASSWORD = `correct horse ${randomBytes(4).toString("hex")}`;
const TOKEN = `sk-test-${randomBytes(12).toString("hex")}`;

function inTerminal(args: string[], answer: string): Promise<{ output: string; code: number | null }> {
  return new Promise((resolve) => {
    const child = inATerminal([process.execPath, MAIN, ...args]);
    let output = "";
    const read = (d: Buffer) => {
      output += d;
      if (output.includes("to go on")) child.stdin.end(`${answer}\r`);
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    child.once("exit", (code) => resolve({ output: terminalText(output), code }));
  });
}

async function cli(...args: string[]) {
  try {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [MAIN, ...args]);
    return { stdout, stderr, code: 0 };
  } catch (error) {
    const e = error as { stdout: string; stderr: string; code: number };
    return { stdout: e.stdout, stderr: e.stderr, code: e.code };
  }
}

test("with the switch on, a pairing reset on a locked host unlocks it with the password first, then forgets every rememberer and the devices on the host; without the password nothing changes", async (t) => {
  const h = await host(t);
  const phone = await h.device("phone");
  const mac = await h.device("mac");
  const socket = homePaths(h.home).socket;
  const phrase = await h.encryptOn(PASSWORD);
  const secret = (await h.signed(phone, "POST", "/supervisor/encryption/remember", { password: PASSWORD })).json.secret;
  assert.equal((await ask(socket, "this-machine", 10_000, { device: mac.device }))?.ok, true);
  await h.restart();
  assert.equal((await h.state()).lock, "locked");

  const files = () => ["encryption.json", "devices.json"].map((f) => readFileSync(path.join(h.home, f), "utf8"));
  const before = files();
  for (const wrong of [undefined, "not it", phrase.slice(1).join(" ")]) {
    const refused = await ask(socket, "reset-pairing", 30_000, { confirm: "reset pairing", secret: wrong });
    assert.equal(refused?.ok, false);
    assert.match(refused!.error!, /^(That password is not right|That is neither the password nor the recovery phrase)\.$/);
  }
  assert.equal((await h.state()).lock, "locked");
  assert.deepEqual(files(), before);
  assert.doesNotMatch(h.log(), /Pairing was reset/);

  const reset = await ask(socket, "reset-pairing", 60_000, { confirm: "reset pairing", secret: PASSWORD });
  assert.equal(reset?.ok, true, reset?.error ?? "");
  assert.match(String(reset!.answer), /^Pairing was reset: 2 devices were revoked/);
  assert.equal((await h.state()).lock, "unlocked");
  assert.deepEqual(readEncryption(h.home)!.rememberers, []);
  assert.match(h.log(), /The host was unlocked on its terminal, to reset pairing\.\n(.*\n)*[^\n]*Pairing was reset on the host: 2 devices were revoked\./);
  assert.match(h.log(), /No device remembers the password any more, and the devices on this host are forgotten\.\n/);
  await until(h.running);

  const link = await ask(socket, "pairing-link", 30_000);
  const code = new URLSearchParams(new URL(String(link!.answer)).hash.slice(1)).get("code");
  const { publicKey } = newKey();
  const paired = await h.request("/supervisor/pair", { method: "POST", body: JSON.stringify({ name: "new phone", publicKey, code }), headers: { "content-type": "application/json" } });
  assert.equal(paired.status, 201, paired.text);

  assert.equal((await h.signed(mac, "GET", "/supervisor/state")).status, 401);
  await h.restart();
  assert.equal((await h.signed(phone, "POST", "/supervisor/unlock", { secret })).status, 401);
  assert.equal((await h.state()).lock, "locked");
  for (const kept of [PASSWORD, secret, phrase.join(" ")]) assert.deepEqual(holding(h.dir, kept), [], kept);
});

test("erase, with the supervisor stopped and the words typed on a terminal, leaves nothing behind but the configuration; the next start is empty, with a new certificate", async (t) => {
  const h = await host(t);
  writeFileSync(path.join(h.ae, "sign-in-codex.json"), JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: TOKEN }), { mode: 0o600 });
  const phone = await h.device("phone");
  await h.encryptOn(PASSWORD);
  const secret = (await h.signed(phone, "POST", "/supervisor/encryption/remember", { password: PASSWORD })).json.secret;
  const fingerprint = new X509Certificate(h.cert).fingerprint256;
  const data = path.join(h.dir, "data.img");
  writeFileSync(data, `profiles of the sites ${TOKEN}`);
  const configuration = JSON.stringify({
    engineMachine: { kind: "krun", data },
    assistantEngine: { code: STAND_IN_ASSISTANT, home: h.ae }, frontDoor: { port: h.port },
  });
  writeFileSync(homePaths(h.home).configuration, configuration);

  const running = await cli("erase", "--home", h.home);
  assert.equal(running.code, 1);
  assert.equal(running.stderr, "The supervisor is running. Stop it first: stop\n");
  await h.stop();
  const noTerminal = await cli("erase", "--home", h.home);
  assert.equal(noTerminal.code, 2);
  assert.equal(noTerminal.stderr, "erase asks you to type something, so it runs in a terminal only.\n");
  const no = await inTerminal(["erase", "--home", h.home], "erase");
  assert.equal(no.code, 1);
  assert.match(no.output, /Everything Your Canvas keeps on this host is gone for good/);
  assert.match(no.output, /\nNothing was erased\.\n$/);
  assert.ok(existsSync(path.join(h.home, "encryption.json")) && existsSync(data) && existsSync(h.ae));

  const yes = await inTerminal(["erase", "--home", h.home], "erase everything");
  assert.equal(yes.code, 0, yes.output);
  assert.match(yes.output, /\nErased\. Start it again/);
  assert.deepEqual(readdirSync(h.home).sort(), ["supervisor.json", "supervisor.log"]);
  assert.equal(readFileSync(homePaths(h.home).configuration, "utf8"), configuration);
  assert.match(readFileSync(homePaths(h.home).log, "utf8"), /^\S+ Everything on this host was erased on its terminal; only the configuration stayed\.\n$/);
  assert.equal(existsSync(data), false);
  assert.equal(existsSync(h.ae), false);
  for (const kept of [TOKEN, PASSWORD, secret, phone.device]) assert.deepEqual(holding(h.dir, kept).filter((f) => f !== path.join(h.dir, "events")), [], kept);

  const again = await startSupervisor({ home: h.home, configuration: testConfiguration(h.dir), machine: standInMachine(h.dir) });
  t.after(() => again.stop());
  assert.equal((await again.state()).lock, "off");
  assert.notEqual(new X509Certificate(readFileSync(homePaths(h.home).certificate, "utf8")).fingerprint256, fingerprint);
});
