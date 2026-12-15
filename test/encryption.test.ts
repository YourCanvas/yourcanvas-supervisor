import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { ask } from "../src/control.ts";
import {
  derivedKeys, encryptionPath, newEncryption, openWithEither, openWithPassword, openWithPhrase, readEncryption, Refusal, writeEncryption,
} from "../src/encryption.ts";
import { homePaths } from "../src/home.ts";
import { fromPhrase, toPhrase } from "../src/recovery-phrase.ts";
import { assistantSocket } from "@yourcanvas/protocol/socket-folder";
import { readSealed, sealedPath, writeSealed } from "@yourcanvas/protocol/sealed";
import { startSupervisor, type Supervisor } from "../src/supervisor.ts";
import { events, testConfiguration, testDir, until } from "./support/home.ts";
import { standInMachine, type StandInMachine } from "./support/stand-in-machine.ts";
import { inATerminal, terminalText } from "./support/terminal.ts";

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const TOKEN = `sk-test-${randomBytes(12).toString("hex")}`;
const PASSWORD = `correct horse ${randomBytes(4).toString("hex")}`;

function holding(dir: string, text: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.join(e.parentPath, e.name))
    .filter((file) => readFileSync(file).includes(text));
}

function inTerminal(args: string[], answers: [string, string][] = []): Promise<{ output: string; code: number | null }> {
  return new Promise((resolve) => {
    const child = inATerminal([process.execPath, MAIN, ...args]);
    let output = "";
    let at = 0;
    const read = (d: Buffer) => {
      output += d;
      while (answers.length) {
        const found = output.indexOf(answers[0][0], at);
        if (found < 0) break;
        at = found + answers[0][0].length;
        const [, answer] = answers.shift()!;
        child.stdin.write(`${answer}\r`);
      }
      if (!answers.length) child.stdin.end();
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    child.once("exit", (code) => resolve({ output: terminalText(output), code }));
  });
}

function phraseIn(output: string): string[] {
  const shown = output.slice(output.indexOf("Your recovery phrase"), output.indexOf("Write these 12 words"));
  const words = [...shown.matchAll(/(\d+)\. ([a-z]+)/g)].map((m) => m[2]);
  assert.equal(words.length, 12);
  return words;
}

async function host(t: test.TestContext) {
  const dir = testDir(t);
  const home = path.join(dir, "home");
  const ae = path.join(dir, "ae");
  const configuration = testConfiguration(dir);
  let supervisor: Supervisor | undefined;
  let machine: StandInMachine;
  const start = async () => {
    machine = standInMachine(dir);
    supervisor = await startSupervisor({ home, configuration, machine });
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
  const firstHostKey = machine!.starts[0]!.request.hostKey;
  return {
    dir, home, ae, log, running, firstHostKey,
    hostKeyGiven: () => machine.starts.at(-1)?.request.hostKey,
    state: () => supervisor!.state(),
    starts: () => machine.starts.length,
    async restart() {
      await supervisor!.stop();
      await start();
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

function encryptOn(home: string, password: string, wrong = false): Promise<{ output: string; code: number | null; phrase: string[] }> {
  return new Promise((resolve) => {
    const child = inATerminal([process.execPath, MAIN, "encrypt", "on", "--home", home]);
    let output = "";
    let step = 0;
    let phrase: string[] = [];
    const read = (d: Buffer) => {
      output += d;
      const type = (text: string) => (step++, child.stdin.write(`${text}\r`));
      if (step === 0 && output.includes("Choose a password: ")) type(password);
      if (step === 1 && output.includes("Type it again: ")) type(password);
      if (step === 2 && output.includes("Press Enter once you wrote them down. ")) {
        phrase = phraseIn(terminalText(output));
        type("");
      }
      const first = /type word (\d+): $/.exec(output);
      if (step === 3 && first) type(wrong ? "zoo" : phrase[Number(first[1]) - 1]);
      const second = /And word (\d+): $/.exec(output);
      if (step === 4 && second) {
        type(phrase[Number(second[1]) - 1]);
        child.stdin.end();
      }
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    child.once("exit", (code) => resolve({ output: terminalText(output), code, phrase }));
  });
}

test("the recovery phrase is BIP-39's coding of 16 bytes into 12 words, its checksum checked, a word not in the list named by its number", () => {
  assert.equal(toPhrase(Buffer.alloc(16)).join(" "), "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about");
  assert.equal(toPhrase(Buffer.alloc(16, 0x7f)).join(" "), "legal winner thank year wave sausage worth useful legal winner thank yellow");
  assert.equal(toPhrase(Buffer.alloc(16, 0xff)).join(" "), "zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong");
  const bytes = randomBytes(16);
  assert.deepEqual(fromPhrase(`  ${toPhrase(bytes).join("   ").toUpperCase()} `), bytes);
  assert.throws(() => fromPhrase("legal winner thank year wave sausage worth useful legal winner thank zoo"), /^Error: That recovery phrase is not right\.$/);
  assert.throws(() => fromPhrase("legal winner thank year wave sausage wurth useful legal winner thank yellow"), /^Error: Word 7 is not in the list\.$/);
  assert.throws(() => fromPhrase("legal winner thank"), /^Error: A recovery phrase has 12 words; that was 3\.$/);
});

test("the data key opens with the password and with the phrase, not with another; the envelopes hold no key in the clear; an empty password is refused", () => {
  const { encryption, dataKey, phrase } = newEncryption(PASSWORD);
  assert.deepEqual(openWithPassword(encryption, PASSWORD), dataKey);
  assert.deepEqual(openWithPhrase(encryption, phrase.join(" ")), dataKey);
  assert.deepEqual(openWithEither(encryption, phrase.join(" ")), dataKey);
  assert.throws(() => openWithPassword(encryption, `${PASSWORD}x`), (e: Error) => e instanceof Refusal && e.message === "That password is not right.");
  const other = [...phrase];
  other[3] = other[3] === "zoo" ? "able" : "zoo";
  assert.throws(() => openWithPhrase(encryption, other.join(" ")), (e: Error) => e instanceof Refusal && /^(That recovery phrase is not right\.|Word \d+ is not in the list\.)$/.test(e.message));
  assert.throws(() => openWithEither(encryption, other.join(" ")), (e: Error) => e instanceof Refusal && e.message === "That is neither the password nor the recovery phrase.");
  assert.throws(() => newEncryption(" \t "), (e: Error) => e instanceof Refusal && e.message === "A password cannot be empty.");
  const text = JSON.stringify(encryption);
  assert.ok(!text.includes(dataKey.toString("base64url")) && !text.includes(dataKey.toString("hex")) && !text.includes(phrase.join(" ")));
  assert.deepEqual(encryption.password.argon2id, { memory: 65536, passes: 3, parallelism: 4, salt: encryption.password.argon2id.salt });
  const keys = derivedKeys(dataKey);
  assert.equal(new Set([keys.files.toString("hex"), keys.assistant.toString("hex"), dataKey.toString("hex")]).size, 3);
});

test("encrypt on: a password typed twice without echo, the phrase once, two of its words back; a wrong word encrypts nothing; then every key and sign-in is sealed and the token is nowhere readable", async (t) => {
  const h = await host(t);
  writeFileSync(path.join(h.ae, "sign-in-codex.json"), JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: TOKEN }), { mode: 0o600 });
  writeFileSync(path.join(h.ae, "memory.json"), JSON.stringify({ format: 1, instructions: { text: `Sign as ${TOKEN}.`, at: 1 } }), { mode: 0o600 });
  assert.equal(await h.signIn("codex"), "present");

  const empty = await inTerminal(["encrypt", "on", "--home", h.home], [["Choose a password: ", "  "]]);
  assert.equal(empty.code, 1);
  assert.match(empty.output, /A password cannot be empty\. Nothing was changed\.\n$/);
  const notSame = await inTerminal(["encrypt", "on", "--home", h.home], [["Choose a password: ", PASSWORD], ["Type it again: ", `${PASSWORD}!`]]);
  assert.match(notSame.output, /The two passwords are not the same\. Nothing was changed\.\n$/);

  const wrong = await encryptOn(h.home, PASSWORD, true);
  assert.equal(wrong.code, 1);
  assert.match(wrong.output, /Those are not words \d+ and \d+ of the recovery phrase\. Nothing was encrypted\. Start again: encrypt on\n$/);
  assert.equal(existsSync(encryptionPath(h.home)), false);
  assert.ok(existsSync(path.join(h.ae, "sign-in-codex.json")) && existsSync(homePaths(h.home).hostKey));

  const aeStarts = events(h.dir).filter((e) => e.startsWith("assistant engine starts")).length;
  const on = await encryptOn(h.home, PASSWORD);
  assert.equal(on.code, 0, on.output);
  assert.match(on.output, /^Encrypt your sign-ins on this host\n/m);
  assert.match(on.output, /Not encrypted: the sessions of your sites, as in any browser, and your canvases, tasks and log\./);
  assert.doesNotMatch(on.output, /everything/i);
  assert.match(on.output, /Encryption is on\. After a restart this host stays locked until you unlock it: unlock\n/);
  assert.ok(!on.output.includes(PASSWORD), "the password is not echoed");
  assert.equal(readEncryption(h.home)?.state, "on");
  assert.equal((await h.state()).lock, "unlocked");
  for (const file of [homePaths(h.home).hostKey, path.join(h.ae, "sign-in-codex.json"), path.join(h.ae, "memory.json")]) {
    assert.equal(existsSync(file), false);
    assert.ok(existsSync(sealedPath(file)));
  }
  assert.deepEqual(holding(h.dir, TOKEN), []);
  await until(h.running);
  assert.equal(events(h.dir).filter((e) => e.startsWith("assistant engine starts")).length, aeStarts + 1);
  assert.equal(events(h.dir).at(-1), "assistant engine has a key of 32 bytes for its sealed files");
  assert.equal(await h.signIn("codex"), "present");
  assert.match((await inTerminal(["encrypt", "on", "--home", h.home])).output, /^Encryption is on already\.\n/);

  assert.deepEqual(holding(h.dir, PASSWORD), []);
  assert.deepEqual(holding(h.dir, on.phrase.join(" ")), []);
  assert.deepEqual(holding(h.dir, on.phrase.slice(0, 4).join("")), []);
});

test("after a restart neither engine starts before unlock; a wrong password is refused in a sentence; the right one starts both, and the phrase with a new password replaces the old one", async (t) => {
  const h = await host(t);
  writeFileSync(path.join(h.ae, "sign-in-codex.json"), JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: TOKEN }), { mode: 0o600 });
  const { phrase } = await encryptOn(h.home, PASSWORD);
  await h.restart();
  const before = events(h.dir).length;
  await sleep(500);
  assert.equal(h.starts(), 0);
  assert.equal(events(h.dir).length, before, "nothing started");
  const state = await h.state();
  assert.equal(state.lock, "locked");
  assert.equal(state.connectionEngine.state, "stopped");
  assert.equal(state.assistantEngine.state, "stopped");
  const after = h.log().replace(/^\S+ The list of widgets was not taken from .*\n/gm, "");
  assert.match(after, /Encryption is on: the supervisor is locked, and neither engine starts until it is unlocked from a paired device or on the host \(unlock\)\.\n$/);
  const status = await inTerminal(["status", "--home", h.home]);
  assert.match(status.output, new RegExp(`\\nLocked since ${state.supervisor.startedAt}: neither engine starts until it is unlocked\\. Unlock from a paired device, or run: unlock\\n`));
  assert.match((await inTerminal(["encrypt", "status", "--home", h.home])).output, /^Encryption is on, and this host is locked since .+: neither engine starts until it is unlocked\. Unlock from a paired device, or run: unlock\nNot encrypted: the sessions of your sites, as in any browser, and your canvases, tasks and log\.\n/);

  const wrong = await inTerminal(["unlock", "--home", h.home], [["Password (forgot it? unlock --phrase): ", "not it"]]);
  assert.equal(wrong.code, 1);
  assert.match(wrong.output, /\nThat password is not right\.\n$/);
  assert.equal((await h.state()).lock, "locked");
  const notInList = await inTerminal(["unlock", "--phrase", "--home", h.home], [["its 12 words: ", [...phrase.slice(0, 6), "wurth", ...phrase.slice(7)].join(" ")]]);
  assert.match(notInList.output, /\nWord 7 is not in the list\.\n$/);

  const right = await inTerminal(["unlock", "--home", h.home], [["Password (forgot it? unlock --phrase): ", PASSWORD]]);
  assert.equal(right.code, 0, right.output);
  assert.match(right.output, /\nUnlocked\. Both engines start now\.\n$/);
  await until(h.running);
  assert.equal(await h.signIn("codex"), "present");
  assert.equal(h.hostKeyGiven(), h.firstHostKey, "the supervisor read its sealed host key");

  const newPassword = `${PASSWORD} again`;
  await h.restart();
  const byPhrase = await inTerminal(["unlock", "--phrase", "--home", h.home], [["its 12 words: ", phrase.join(" ")], ["Choose a new password: ", newPassword], ["Type it again: ", newPassword]]);
  assert.equal(byPhrase.code, 0, byPhrase.output);
  await until(h.running);
  await h.restart();
  assert.match((await inTerminal(["unlock", "--home", h.home], [["Password (forgot it? unlock --phrase): ", PASSWORD]])).output, /That password is not right\./);
  assert.equal((await inTerminal(["unlock", "--home", h.home], [["Password (forgot it? unlock --phrase): ", newPassword]])).code, 0);
  await until(h.running);

  for (const secret of [PASSWORD, newPassword, phrase.join(" ")]) assert.deepEqual(holding(h.dir, secret), []);
});

test("on, off and on again: off writes everything plain with the password, on again seals it under a new data key, and no readable token is left anywhere in the homes", async (t) => {
  const h = await host(t);
  writeFileSync(path.join(h.ae, "sign-in-codex.json"), JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: TOKEN }), { mode: 0o600 });
  await encryptOn(h.home, PASSWORD);
  const first = readFileSync(encryptionPath(h.home), "utf8");

  const wrong = await inTerminal(["encrypt", "off", "--home", h.home], [["Password: ", "not it"]]);
  assert.match(wrong.output, /That password is not right\.\n$/);
  assert.equal(readEncryption(h.home)?.state, "on");
  const off = await inTerminal(["encrypt", "off", "--home", h.home], [["Password: ", PASSWORD]]);
  assert.equal(off.code, 0, off.output);
  assert.match(off.output, /Encryption is off\. Sign-ins and keys are stored unencrypted on this host again\.\n$/);
  assert.equal(existsSync(encryptionPath(h.home)), false);
  assert.equal(JSON.parse(readFileSync(path.join(h.ae, "sign-in-codex.json"), "utf8")).OPENAI_API_KEY, TOKEN);
  assert.deepEqual(holding(h.dir, ".sealed"), []);
  assert.deepEqual(readdirSync(h.ae).filter((n) => n.endsWith(".sealed")), []);
  await until(h.running);
  assert.equal(events(h.dir).at(-1)?.startsWith("assistant engine starts"), true, "started without a key");
  assert.equal(await h.signIn("codex"), "present");
  assert.equal((await h.state()).lock, "off");

  await encryptOn(h.home, PASSWORD);
  assert.notEqual(readFileSync(encryptionPath(h.home), "utf8"), first);
  assert.deepEqual(holding(h.dir, TOKEN), []);
  await until(h.running);
  assert.equal(await h.signIn("codex"), "present");
  await h.restart();
  assert.match((await inTerminal(["encrypt", "off", "--home", h.home], [["Password: ", PASSWORD]])).output, /Encryption is off\./);
  await until(h.running);
  assert.equal(await h.signIn("codex"), "present");
});

test("a conversion stopped on the way goes on at the next unlock and loses nothing, both ways", async (t) => {
  const h = await host(t);
  const signIn = path.join(h.ae, "sign-in-codex.json");
  const text = JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: TOKEN });
  writeFileSync(signIn, text, { mode: 0o600 });
  await h.restart();
  const deviceKey = readFileSync(homePaths(h.home).hostKey, "utf8");
  const { encryption, dataKey } = newEncryption(PASSWORD);
  writeEncryption(h.home, encryption);
  const keys = derivedKeys(dataKey);
  writeSealed(homePaths(h.home).hostKey, keys.files, deviceKey);
  rmSync(homePaths(h.home).hostKey);
  writeFileSync(`${signIn}.0123456789ab.new`, text, { mode: 0o600 });
  writeSealed(signIn, keys.assistant, "an older sealed copy");
  await h.restart();
  assert.equal((await h.state()).lock, "locked");
  assert.equal((await inTerminal(["unlock", "--home", h.home], [["Password (forgot it? unlock --phrase): ", PASSWORD]])).code, 0);
  assert.equal(readEncryption(h.home)?.state, "on");
  assert.equal(readSealed(signIn, keys.assistant), text);
  assert.equal(readSealed(homePaths(h.home).hostKey, keys.files), deviceKey);
  assert.deepEqual(holding(h.dir, TOKEN), []);
  await until(h.running);
  assert.equal(await h.signIn("codex"), "present");

  writeEncryption(h.home, { ...readEncryption(h.home)!, state: "preparing" });
  writeFileSync(signIn, `${text} `, { mode: 0o600 });
  await h.restart();
  assert.equal((await inTerminal(["encrypt", "off", "--home", h.home], [["Password: ", PASSWORD]])).code, 0);
  assert.equal(readFileSync(signIn, "utf8"), `${text} `);
  await until(h.running);
  const again = newEncryption(PASSWORD);
  writeEncryption(h.home, { ...again.encryption, state: "on" });
  Object.assign(keys, derivedKeys(again.dataKey));
  writeSealed(homePaths(h.home).hostKey, keys.files, deviceKey);
  rmSync(homePaths(h.home).hostKey);
  writeFileSync(signIn, text, { mode: 0o600 });

  writeEncryption(h.home, { ...readEncryption(h.home)!, state: "turning off" });
  writeFileSync(signIn, text, { mode: 0o600 });
  await h.restart();
  assert.equal((await inTerminal(["unlock", "--home", h.home], [["Password (forgot it? unlock --phrase): ", PASSWORD]])).code, 0);
  assert.equal(existsSync(encryptionPath(h.home)), false);
  assert.equal(readFileSync(signIn, "utf8"), text);
  assert.equal(readFileSync(homePaths(h.home).hostKey, "utf8"), deviceKey);
  assert.deepEqual(readdirSync(h.ae).filter((n) => n.endsWith(".sealed") || n.endsWith(".new")), []);
  await until(h.running);
  assert.equal((await h.state()).lock, "off");
});

test("with the switch on, pairing is reset only with the password or the recovery phrase typed after the confirmation", async (t) => {
  const h = await host(t);
  const { phrase } = await encryptOn(h.home, PASSWORD);
  await until(h.running);
  const socket = homePaths(h.home).socket;
  const without = await ask(socket, "reset-pairing", 10_000, { confirm: "reset pairing" });
  assert.equal(without?.error, "That password is not right.");
  const wrong = await inTerminal(["reset-pairing", "--home", h.home], [["to go on", "reset pairing"], ["Your password, or your recovery phrase: ", "not it"]]);
  const pasted = await inTerminal(["reset-pairing", "--home", h.home], [["to go on", `reset pairing\r${PASSWORD}x`]]);
  assert.match(pasted.output, /\nThat password is not right\.\n$/);
  assert.ok(!pasted.output.includes(PASSWORD));
  assert.equal(wrong.code, 1);
  assert.match(wrong.output, /\nThat password is not right\.\n$/);
  assert.doesNotMatch(h.log(), /Pairing was reset/);
  const byPhrase = await inTerminal(["reset-pairing", "--home", h.home], [["to go on", "reset pairing"], ["Your password, or your recovery phrase: ", phrase.join(" ")]]);
  assert.equal(byPhrase.code, 0, byPhrase.output);
  assert.match(h.log(), /Pairing was reset on the host/);
  await until(async () => h.starts() === 2 && (await h.running()));
  const byPassword = await inTerminal(["reset-pairing", "--home", h.home], [["to go on", "reset pairing"], ["Your password, or your recovery phrase: ", PASSWORD]]);
  assert.equal(byPassword.code, 0, byPassword.output);
  assert.deepEqual(holding(h.dir, PASSWORD), []);
});
