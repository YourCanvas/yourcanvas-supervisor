import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { test } from "node:test";
import { ask } from "../src/control.ts";
import { readEncryption } from "../src/encryption.ts";
import { homePaths } from "../src/home.ts";
import { loginsFile, savedLogins } from "../src/logins.ts";
import { sealedPath } from "@yourcanvas/protocol/sealed";
import { newKey, type DeviceKey } from "../src/signing.ts";
import { testDir, until } from "./support/home.ts";
import { holding, host } from "./support/host.ts";
import { reached } from "./support/stand-in-machine.ts";

const PASSWORD = `site-pass-${randomBytes(6).toString("hex")}`;
const USERNAME = "anna@webmail.test";
const UNLOCK = `correct horse ${randomBytes(4).toString("hex")}`;

const engineAsks = (home: string, request: Record<string, unknown>) => asksAt(homePaths(home).logins, request);

function asksAt(socket: string, request: Record<string, unknown>): Promise<any> {
  return new Promise((resolve, reject) => {
    let text = "";
    const c = net.connect(socket, () => c.write(`${JSON.stringify(request)}\n`));
    c.setEncoding("utf8");
    c.on("data", (d) => (text += d));
    c.on("end", () => resolve(JSON.parse(text)));
    c.on("error", reject);
  });
}

async function withAccounts(t: test.TestContext, options: Parameters<typeof host>[1] = {}) {
  const h = await host(t, options);
  for (const id of ["a1", "a2"]) await h.standIn("accounts", { id });
  const phone = await h.device("phone");
  const route = (key: DeviceKey, what: string, input?: unknown) =>
    h.signed(key, what === "list" ? "GET" : "POST", what === "list" ? "/supervisor/logins" : `/supervisor/logins/${what}`, input);
  const fill = (key: DeviceKey, account: string, field: string) => h.signed(key, "POST", "/sign-ins/s1/fill", { field, account });
  return { ...h, phone, route, fill };
}

test("a person's device lists, saves, replaces and removes a saved login; no answer holds a value; plain and 0600 with the switch off", async (t) => {
  const h = await withAccounts(t);
  const answers: string[] = [];
  const route = async (what: string, input?: unknown) => {
    const answer = await h.route(h.phone, what, input);
    answers.push(answer.text);
    return answer;
  };
  assert.deepEqual((await route("list")).json, { logins: [] });
  const saved = await route("save", { account: "a1", username: USERNAME, password: PASSWORD });
  assert.equal(saved.status, 200, saved.text);
  assert.deepEqual(Object.keys(saved.json), ["account", "savedAt"]);
  assert.equal((await route("save", { account: "a1", username: USERNAME, password: PASSWORD })).status, 409, "save is for an account without one");
  assert.equal((await route("replace", { account: "a2", username: USERNAME, password: PASSWORD })).status, 404, "replace is for one with one");
  assert.deepEqual((await route("save", { account: "a9", username: USERNAME, password: PASSWORD })).json, { code: "no such account" });
  for (const password of ["", "  ", "two\nlines", "a\rreturn", 42, "x".repeat(1001)]) {
    assert.equal((await route("save", { account: "a2", username: USERNAME, password })).status, 422, JSON.stringify(password).slice(0, 20));
  }
  assert.equal((await route("save", { account: "a2", password: PASSWORD })).status, 422, "a username too");
  assert.equal((await route("save", { account: "../a1", username: USERNAME, password: PASSWORD })).status, 400);
  assert.equal((await h.request("/supervisor/logins/save", { method: "POST", body: "{}" })).status, 401, "unsigned");
  const replaced = await route("replace", { account: "a1", username: USERNAME, password: `${PASSWORD}-new` });
  assert.equal(replaced.status, 200);
  assert.deepEqual((await route("list")).json, { logins: [{ account: "a1", savedAt: replaced.json.savedAt }] });
  const file = loginsFile(h.home);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.ok(readFileSync(file, "utf8").includes(`${PASSWORD}-new`), "plain with the switch off (the owner's K2)");
  assert.deepEqual((await route("remove", { account: "a1" })).json, { account: "a1" });
  assert.equal((await route("remove", { account: "a1" })).status, 404);
  assert.deepEqual((await route("list")).json, { logins: [] });
  assert.equal((await route("forget", {})).status, 404);
  assert.equal((await h.signed(h.phone, "GET", "/supervisor/logins/save")).status, 405);
  for (const text of answers) for (const secret of [PASSWORD, USERNAME]) assert.ok(!text.includes(secret), "no answer holds a value");
  assert.ok(h.log().includes(`A login for the account a1 was saved from the device ${h.phone.device}.`));
  assert.ok(h.log().includes(`The saved login of the account a1 was removed from the device ${h.phone.device}.`));
});

test("the routes refuse an unpaired device and a revoked one, and change nothing", async (t) => {
  const h = await withAccounts(t);
  const stranger = { device: "nobody", privateKey: newKey().privateKey };
  const revoked = await h.device("tablet");
  await h.signed(revoked, "DELETE", `/supervisor/devices/${revoked.device}`);
  for (const key of [stranger, revoked]) {
    assert.equal((await h.route(key, "list")).status, 401);
    assert.equal((await h.route(key, "save", { account: "a1", username: USERNAME, password: PASSWORD })).status, 401);
  }
  assert.equal(existsSync(loginsFile(h.home)), false);
});

test("the engine gets a field only after a person's signed fill request passed through the front door, once; never otherwise", async (t) => {
  const h = await withAccounts(t);
  await h.route(h.phone, "save", { account: "a1", username: USERNAME, password: PASSWORD });
  const saved = await engineAsks(h.home, { ask: "saved", account: "a1" });
  assert.deepEqual(Object.keys(saved.saved), ["username", "password", "savedAt"]);
  assert.equal(saved.saved.password, true);
  assert.deepEqual(await engineAsks(h.home, { ask: "saved", account: "a2" }), { saved: null });
  const take = (field = "password") => engineAsks(h.home, { ask: "login", account: "a1", field });
  const nothing = { error: "Your home gave no saved login: no device asked to fill it in just now." };

  assert.deepEqual(await take(), nothing, "no signed request, no login");
  const passed = await h.fill(h.phone, "a1", "password");
  assert.equal(passed.status, 200, "passed on to the engine");
  const body = JSON.stringify({ field: "password", account: "a1" });
  assert.equal(reached(h.dir).at(-1)!.body, createHash("sha256").update(body).digest("hex"), "the body the device signed, unchanged");
  assert.deepEqual(await take(), { value: PASSWORD });
  assert.deepEqual(await take(), nothing, "a second ask in the same window gets nothing");

  await h.fill(h.phone, "a1", "username");
  await h.fill(h.phone, "a1", "username");
  assert.deepEqual(await take(), nothing, "a username asked for opens no password");
  assert.deepEqual([await take("username"), await take("username"), await take("username")], [{ value: USERNAME }, { value: USERNAME }, nothing]);
  await h.fill(h.phone, "a2", "password");
  assert.deepEqual(await take(), nothing);

  const stranger = await h.fill({ device: "nobody", privateKey: newKey().privateKey }, "a1", "password");
  assert.deepEqual([stranger.status, stranger.json], [401, { code: "device not paired" }]);
  assert.deepEqual(await take(), nothing);
  assert.deepEqual(await engineAsks(h.home, { ask: "login", account: "../x", field: "password" }), { error: "Name the account by its id." });

  await h.fill(h.phone, "a1", "password");
  await h.route(h.phone, "remove", { account: "a1" });
  assert.deepEqual(await take(), nothing);
  assert.match(h.log(), new RegExp(`The connection engine was given the saved password of the account a1, for a fill the device ${h.phone.device} asked for\\.`));
  assert.match(h.log(), /asked for the saved password of the account a1 without a fill a device asked for just now: nothing was given\./);
  assert.deepEqual(holding(h.dir, PASSWORD), [], "the password is in no file of the test's folder, no log");
});

test("a revoked device's open window to fill in a saved login closes with its revoke; another device's stays", async (t) => {
  const h = await withAccounts(t);
  const laptop = await h.device("laptop");
  await h.route(h.phone, "save", { account: "a1", username: USERNAME, password: PASSWORD });
  await h.fill(h.phone, "a1", "password");
  await h.fill(laptop, "a1", "username");
  assert.equal((await h.signed(laptop, "DELETE", `/supervisor/devices/${h.phone.device}`)).status, 200);
  const take = (field: string) => engineAsks(h.home, { ask: "login", account: "a1", field });
  assert.deepEqual(await take("password"), { error: "Your home gave no saved login: no device asked to fill it in just now." });
  assert.deepEqual(await take("username"), { value: USERNAME });
});

test("a window ends after its time, and each request gives one take", async (t) => {
  let now = 1_000_000;
  const dir = testDir(t);
  const logins = savedLogins({ home: dir, form: () => ({ sealed: false }), log: () => {}, now: () => now, windowMs: 10_000 });
  logins.save("save", "a1", USERNAME, PASSWORD);
  const socket = path.join(dir, "logins.sock");
  const port = await logins.serve(socket);
  t.after(() => port.close());
  const take = () => asksAt(socket, { ask: "login", account: "a1", field: "password" });
  logins.allow("phone", "a1", "password");
  now += 10_001;
  assert.ok((await take()).error, "too late");
  logins.allow("phone", "a1", "password");
  logins.allow("tablet", "a1", "password");
  now += 9_000;
  assert.deepEqual([await take(), await take()], [{ value: PASSWORD }, { value: PASSWORD }]);
  assert.ok((await take()).error);
  assert.equal(statSync(socket).mode & 0o777, 0o600);
});

test("the engine has a removed account's saved login forgotten; it can take one away, never give or keep one", async (t) => {
  const h = await withAccounts(t);
  await h.route(h.phone, "save", { account: "a1", username: USERNAME, password: PASSWORD });
  await h.route(h.phone, "save", { account: "a2", username: USERNAME, password: PASSWORD });
  assert.deepEqual(await engineAsks(h.home, { ask: "forget", account: "a1" }), { forgotten: true });
  assert.deepEqual((await h.route(h.phone, "list")).json.logins.map((l: { account: string }) => l.account), ["a2"]);
  assert.deepEqual(await engineAsks(h.home, { ask: "forget", account: "a1" }), { forgotten: false });
  assert.deepEqual(await engineAsks(h.home, { ask: "forget", account: "../a2" }), { error: "Name the account by its id." });
  await h.fill(h.phone, "a2", "password");
  await engineAsks(h.home, { ask: "forget", account: "a2" });
  assert.deepEqual(await engineAsks(h.home, { ask: "login", account: "a2", field: "password" }), { error: "Your home gave no saved login: no device asked to fill it in just now." });
  assert.match(h.log(), /The saved login of the account a1 was forgotten: the connection engine removed the account\./);
});

test("locked, the host gives nothing; on then off keeps the passwords, sealed while on; the password is in no log or run folder", async (t) => {
  const h = await withAccounts(t);
  await h.route(h.phone, "save", { account: "a1", username: USERNAME, password: PASSWORD });
  await h.encryptOn(UNLOCK);
  const file = loginsFile(h.home);
  assert.equal(existsSync(file), false, "no plain file with the switch on");
  assert.ok(existsSync(sealedPath(file)));
  assert.deepEqual(holding(h.dir, PASSWORD), [], "no file holds it readably");
  assert.equal((await h.route(h.phone, "list")).json.logins.length, 1);

  await h.restart();
  assert.equal((await h.signed(h.phone, "GET", "/supervisor/state")).json.lock, "locked");
  assert.deepEqual(await engineAsks(h.home, { ask: "saved", account: "a1" }), { error: "Your home is locked. Unlock it with your password." });
  assert.equal((await h.route(h.phone, "list")).status, 423);
  assert.equal((await h.fill(h.phone, "a1", "password")).status, 423, "no fill through a locked front door");
  assert.deepEqual(await engineAsks(h.home, { ask: "login", account: "a1", field: "password" }), { error: "Your home is locked. Unlock it with your password." });
  const locked = await ask(homePaths(h.home).socket, "save-login", 10_000, { account: "a1", username: USERNAME, password: PASSWORD });
  assert.equal(locked?.error, "This host is locked. Unlock it first: unlock");

  assert.equal(await h.terminalUnlock(UNLOCK), "ok");
  await until(h.running);
  await until(async () => (await h.route(h.phone, "list")).status === 200);
  await h.fill(h.phone, "a1", "password");
  assert.deepEqual(await engineAsks(h.home, { ask: "login", account: "a1", field: "password" }), { value: PASSWORD });

  const off = await ask(homePaths(h.home).socket, "encrypt-off", 60_000, { password: UNLOCK });
  assert.equal(off?.ok, true, String(off?.error));
  assert.ok(existsSync(file), "plain again");
  assert.equal(existsSync(sealedPath(file)), false);
  assert.equal((await h.route(h.phone, "list")).json.logins[0].account, "a1");
  await h.fill(h.phone, "a1", "password");
  assert.deepEqual(await engineAsks(h.home, { ask: "login", account: "a1", field: "password" }), { value: PASSWORD });
  assert.deepEqual(holding(h.dir, PASSWORD).map((f) => path.relative(h.home, f)), ["logins.json"], "only the plain file holds it: no log, no run folder");
});

test("a turning on stopped on the way loses no saved login: one sealed already is still listed and given, and a save beside it wipes nothing", async (t) => {
  const h = await withAccounts(t);
  await h.route(h.phone, "save", { account: "a1", username: USERNAME, password: PASSWORD });
  const signIn = path.join(h.ae, "sign-in-codex.json");
  writeFileSync(signIn, "{}", { mode: 0o600 });
  const route = (what: string, input: unknown) => h.signed(h.phone, "POST", `/supervisor/encryption/${what}`, input);
  const on = await route("on", { password: UNLOCK });
  chmodSync(signIn, 0o000);
  const confirm = await route("confirm", { words: on.json.ask.map((n: number) => on.json.phrase[n - 1]) });
  assert.match(confirm.text, /conversion stopped/);
  chmodSync(signIn, 0o600);
  assert.equal(readEncryption(h.home)?.state, "preparing");
  const file = loginsFile(h.home);
  assert.ok(existsSync(sealedPath(file)) && !existsSync(file), "the saved logins were sealed before the stop");

  const listed = async () => (await h.route(h.phone, "list")).json.logins?.map((l: { account: string }) => l.account);
  assert.deepEqual(await listed(), ["a1"], "sealed is not missing");
  assert.equal((await h.route(h.phone, "save", { account: "a2", username: USERNAME, password: `${PASSWORD}-2` })).status, 200);
  assert.deepEqual(await listed(), ["a1", "a2"], "a save keeps the login sealed before it");
  await h.fill(h.phone, "a1", "password");
  assert.deepEqual(await engineAsks(h.home, { ask: "login", account: "a1", field: "password" }), { value: PASSWORD });

  await h.restart();
  assert.equal(await h.terminalUnlock(UNLOCK), "ok");
  assert.equal(readEncryption(h.home)?.state, "on");
  await until(h.running);
  await until(async () => (await h.route(h.phone, "list")).status === 200);
  assert.deepEqual(await listed(), ["a1", "a2"]);
  assert.deepEqual(holding(h.dir, PASSWORD), [], "no file holds it readably");
});

test("save-login on the host's terminal saves or replaces through the socket, for an account the engine has", async (t) => {
  const h = await withAccounts(t);
  const socket = homePaths(h.home).socket;
  const first = await ask(socket, "save-login", 10_000, { account: "a1", username: USERNAME, password: PASSWORD });
  assert.equal(first?.ok, true, String(first?.error));
  const again = await ask(socket, "save-login", 10_000, { account: "a1", username: USERNAME, password: `${PASSWORD}-2` });
  assert.equal(again?.ok, true, "it replaces");
  assert.equal((await ask(socket, "save-login", 10_000, { account: "a9", username: USERNAME, password: PASSWORD }))?.error, "There is no account with this id.");
  assert.match(h.log(), /A login for the account a1 was replaced on the host's terminal\./);
  assert.deepEqual(holding(h.dir, PASSWORD).map((f) => path.relative(h.home, f)), ["logins.json"]);
});


test("a saved login whose account the connection engine no longer has is forgotten, also when the engine's forget never came: at the next start, and while it runs, tried again until it is gone", async (t) => {
  const h = await withAccounts(t, { options: { leftoverLoginsMs: 200 } });
  for (const account of ["a1", "a2"]) assert.equal((await h.route(h.phone, "save", { account, username: USERNAME, password: PASSWORD })).status, 200);
  const listed = async () => (await h.route(h.phone, "list")).json.logins?.map((l: { account: string }) => l.account);
  assert.deepEqual(await listed(), ["a1", "a2"], "the engine has both accounts: both stay");

  await h.stop();
  const kept = path.join(h.dir, "accounts.json");
  writeFileSync(kept, JSON.stringify(JSON.parse(readFileSync(kept, "utf8")).filter((a: { id: string }) => a.id !== "a1")));
  await h.restart();
  await until(async () => (await listed())?.length === 1);
  assert.deepEqual(await listed(), ["a2"]);
  assert.match(h.log(), /The saved login of the account a1 was forgotten: the connection engine no longer has the account\./);

  await h.standIn("fail-accounts", { times: 3 });
  await h.standIn("remove-account", { id: "a2" });
  await until(async () => (await listed())?.length === 0);
  assert.equal(holding(h.dir, PASSWORD).length, 0, "the password is nowhere in the test's folder");
});
