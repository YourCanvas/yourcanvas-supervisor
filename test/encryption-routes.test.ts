import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { encryptionPath, readEncryption } from "../src/encryption.ts";
import { homePaths } from "../src/home.ts";
import { sealedPath } from "@yourcanvas/protocol/sealed";
import { until } from "./support/home.ts";
import { holding, host } from "./support/host.ts";

const TOKEN = `sk-test-${randomBytes(12).toString("hex")}`;
const PASSWORD = `correct horse ${randomBytes(4).toString("hex")}`;

const eventsOf = (text: string) =>
  text.split("\n\n").filter((block) => block.startsWith("event: ")).map((block) => {
    const [name, data] = block.split("\n");
    return { type: name.slice("event: ".length), data: JSON.parse(data.slice("data: ".length)) };
  });

test("turning it on from a device: the phrase comes back exactly once, nothing is sealed without the two words, and the conversion's progress comes as events", async (t) => {
  const h = await host(t);
  writeFileSync(path.join(h.ae, "sign-in-codex.json"), JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: TOKEN }), { mode: 0o600 });
  const phone = await h.device("phone");
  const tablet = await h.device("tablet");
  const answers: string[] = [];
  const route = async (key: typeof phone, what: string, input: unknown) => {
    const answer = await h.signed(key, "POST", `/supervisor/encryption/${what}`, input);
    answers.push(answer.text);
    return answer;
  };
  const nothingSealed = () => {
    assert.equal(existsSync(encryptionPath(h.home)), false);
    assert.deepEqual([...readdirSync(h.home), ...readdirSync(h.ae)].filter((n) => n.endsWith(".sealed")), []);
    assert.ok(existsSync(path.join(h.ae, "sign-in-codex.json")));
  };

  assert.equal((await h.request("/supervisor/encryption/on", { method: "POST", body: JSON.stringify({ password: PASSWORD }) })).status, 401);
  const empty = await route(phone, "on", { password: " \t" });
  assert.equal(empty.status, 422);
  assert.deepEqual(empty.json, { code: "password empty" });
  assert.equal((await route(phone, "confirm", { words: ["abandon", "about"] })).status, 409);

  const first = await route(phone, "on", { password: PASSWORD });
  assert.equal(first.status, 200, first.text);
  assert.equal(first.json.phrase.length, 12);
  assert.equal(first.json.ask.length, 2);
  nothingSealed();
  const words = (answer: typeof first) => answer.json.ask.map((n: number) => answer.json.phrase[n - 1]);
  const other = await route(tablet, "confirm", { words: words(first) });
  assert.equal(other.status, 409);
  assert.deepEqual(other.json, { code: "phrase for another device" });
  const wrong = await route(phone, "confirm", { words: ["zoo", "zoo"] });
  assert.equal(wrong.status, 422);
  assert.equal(wrong.json.code, "phrase words wrong");
  assert.deepEqual(Object.keys(wrong.json).sort(), ["code", "first", "second"]);
  assert.ok(Number.isInteger(wrong.json.first) && Number.isInteger(wrong.json.second));
  assert.equal((await route(phone, "confirm", { words: words(first) })).status, 409, "a wrong try ends the phrase");
  nothingSealed();

  const second = await route(phone, "on", { password: PASSWORD });
  assert.notDeepEqual(second.json.phrase, first.json.phrase);
  const on = await route(phone, "confirm", { words: words(second) });
  assert.equal(on.status, 200, on.text);
  assert.equal(on.headers["content-type"], "text/event-stream");
  const events = eventsOf(on.text);
  assert.equal(events[0].type, "preparing");
  assert.ok(events.some((e) => e.type === "converting" && e.data.file === "sign-in-codex.json" && e.data.of === "assistant engine"), on.text);
  assert.ok(events.some((e) => e.type === "converting" && e.data.file === "host-key.json" && e.data.of === "supervisor"), on.text);
  assert.deepEqual(events.filter((e) => e.type === "converting").map((e) => e.data.number), events.filter((e) => e.type === "converting").map((_, i) => i + 1));
  const last = events.filter((e) => e.type === "converting").at(-1)!.data;
  assert.deepEqual([last.file, last.of, last.number], ["conversations", "assistant engine", last.total], "the engine's conversations last");
  assert.match(readFileSync(path.join(h.dir, "events"), "utf8"), /assistant engine converts --seal with a key of 32 bytes\n/);
  assert.equal(events.at(-1)!.type, "on");
  assert.equal(readEncryption(h.home)?.state, "on");
  assert.ok(existsSync(sealedPath(path.join(h.ae, "sign-in-codex.json"))));
  await until(h.running);
  assert.equal(await h.signIn("codex"), "present");
  assert.equal((await h.signed(phone, "GET", "/supervisor/state")).json.lock, "unlocked");
  assert.equal((await route(phone, "on", { password: PASSWORD })).status, 409);
  assert.ok(h.log().includes(`Encryption is being turned on from the device ${phone.device}`));

  for (const answer of [first, second]) assert.equal(answers.filter((a) => a.includes(answer.json.phrase.join('","'))).length, 1);
  for (const secret of [TOKEN, PASSWORD, first.json.phrase.join(" "), second.json.phrase.join(" ")]) assert.deepEqual(holding(h.dir, secret), [], secret);
  assert.ok(!answers.some((a) => a.includes(PASSWORD) || a.includes(TOKEN)));
});

test("from a device: the password changed with the current one, a new phrase that ends the old one, and turning it off with the password, its progress as events", async (t) => {
  const h = await host(t);
  writeFileSync(path.join(h.ae, "sign-in-codex.json"), JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: TOKEN }), { mode: 0o600 });
  const phone = await h.device("phone");
  const route = (what: string, input: unknown) => h.signed(phone, "POST", `/supervisor/encryption/${what}`, input);
  assert.deepEqual((await route("password", { password: PASSWORD, newPassword: "x" })).json, { code: "encryption off" });
  assert.equal((await route("phrase", { password: PASSWORD })).status, 409);
  assert.equal((await route("off", { password: PASSWORD })).status, 409);
  const oldPhrase = await h.encryptOn(PASSWORD);

  const changed = `${PASSWORD} changed`;
  assert.equal((await route("password", { password: "not it", newPassword: changed })).status, 403);
  assert.equal((await route("password", { password: PASSWORD, newPassword: "  " })).status, 422);
  const password = await route("password", { password: PASSWORD, newPassword: changed });
  assert.equal(password.status, 200, password.text);
  assert.equal((await route("phrase", { password: PASSWORD })).status, 403, "the old password no longer opens it");
  const phrase = await route("phrase", { password: changed });
  assert.equal(phrase.status, 200, phrase.text);
  const newPhrase: string[] = phrase.json.phrase;
  assert.equal(newPhrase.length, 12);
  assert.notDeepEqual(newPhrase, oldPhrase);
  assert.ok(h.log().includes(`The password was changed from the device ${phone.device}.\n`));
  assert.ok(h.log().includes(`A new recovery phrase was made from the device ${phone.device}; the old one no longer opens anything.\n`));

  await h.restart();
  const unlock = (input: unknown) => h.signed(phone, "POST", "/supervisor/unlock", input);
  assert.equal((await unlock({ phrase: oldPhrase.join(" "), newPassword: changed })).status, 403);
  assert.equal((await unlock({ password: PASSWORD })).status, 403);
  assert.equal((await unlock({ password: changed })).status, 200);
  await until(h.running);
  await h.restart();
  assert.equal((await unlock({ phrase: newPhrase.join(" "), newPassword: changed })).status, 200);
  await until(h.running);

  assert.equal((await route("off", { password: PASSWORD })).status, 403);
  const off = await route("off", { password: changed });
  assert.equal(off.status, 200, off.text);
  const events = eventsOf(off.text);
  assert.equal(events[0].type, "turning off");
  assert.ok(events.some((e) => e.type === "converting" && e.data.file === "sign-in-codex.json"), off.text);
  assert.match(readFileSync(path.join(h.dir, "events"), "utf8"), /assistant engine converts --open with a key of 32 bytes\n/);
  assert.equal(events.at(-1)!.type, "off");
  assert.equal(existsSync(encryptionPath(h.home)), false);
  assert.equal(JSON.parse(readFileSync(path.join(h.ae, "sign-in-codex.json"), "utf8")).OPENAI_API_KEY, TOKEN);
  await until(h.running);
  assert.equal((await h.signed(phone, "GET", "/supervisor/state")).json.lock, "off");
  for (const secret of [PASSWORD, changed, oldPhrase.join(" "), newPhrase.join(" ")]) {
    assert.deepEqual(holding(h.dir, secret), [], secret);
    assert.ok(![password.text, off.text].some((a) => a.includes(secret)));
  }
});

test("a turning on stops when the assistant engine cannot convert its conversations, and the home stays preparing", async (t) => {
  const h = await host(t);
  writeFileSync(path.join(h.dir, "assistant-convert-fails"), "");
  const phone = await h.device("phone");
  const route = (what: string, input: unknown) => h.signed(phone, "POST", `/supervisor/encryption/${what}`, input);
  const on = await route("on", { password: PASSWORD });
  const confirm = await route("confirm", { words: on.json.ask.map((n: number) => on.json.phrase[n - 1]) });
  assert.deepEqual(eventsOf(confirm.text).at(-1), { type: "stopped", data: { type: "stopped", code: "conversion stopped", turning: "on" } });
  assert.equal(readEncryption(h.home)?.state, "preparing");
  assert.match(h.log(), /the stand-in's conversion fails/);
});

test("a turning on stopped on the way over the front door goes on at the next unlock from a device, and loses nothing", async (t) => {
  const h = await host(t);
  const signIn = path.join(h.ae, "sign-in-codex.json");
  const text = JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: TOKEN });
  writeFileSync(signIn, text, { mode: 0o600 });
  const phone = await h.device("phone");
  const route = (what: string, input: unknown) => h.signed(phone, "POST", `/supervisor/encryption/${what}`, input);
  const on = await route("on", { password: PASSWORD });
  chmodSync(signIn, 0o000);
  const confirm = await route("confirm", { words: on.json.ask.map((n: number) => on.json.phrase[n - 1]) });
  assert.equal(confirm.status, 200);
  const events = eventsOf(confirm.text);
  assert.equal(events[0].type, "preparing");
  assert.deepEqual(events.at(-1), { type: "stopped", data: { type: "stopped", code: "conversion stopped", turning: "on" } });
  assert.equal(readEncryption(h.home)?.state, "preparing");
  chmodSync(signIn, 0o600);
  assert.equal(readFileSync(signIn, "utf8"), text, "the plain sign-in is still the truth");
  assert.equal((await h.state()).assistantEngine.state, "stopped");

  await h.restart();
  assert.equal((await h.signed(phone, "GET", "/supervisor/state")).json.lock, "locked");
  assert.equal((await h.signed(phone, "POST", "/supervisor/unlock", { password: PASSWORD })).status, 200);
  assert.equal(readEncryption(h.home)?.state, "on");
  assert.equal(existsSync(signIn), false);
  await until(h.running);
  assert.equal(await h.signIn("codex"), "present");
  assert.deepEqual(holding(h.dir, TOKEN), []);
  assert.ok(existsSync(sealedPath(homePaths(h.home).hostKey)));
});
