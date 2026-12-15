import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import tls from "node:tls";
import { ask } from "../src/control.ts";
import { homePaths } from "../src/home.ts";
import { newKey } from "../src/signing.ts";
import { copyFolder, makeCopy, readCopy } from "../src/update-copy.ts";
import { VERSION } from "../src/version.ts";
import { until } from "./support/home.ts";
import { holding, host } from "./support/host.ts";

const PASSWORD = `correct horse ${randomBytes(4).toString("hex")}`;
const LOCKED = { code: "home locked" };

function upgrade(port: number, cert: string): Promise<string> {
  return new Promise((resolve) => {
    const c = tls.connect({ host: "127.0.0.1", port, ca: cert, servername: "localhost" }, () =>
      c.write(`GET /view-socket/link HTTP/1.1\r\nhost: 127.0.0.1:${port}\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-version: 13\r\nsec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`));
    let text = "";
    c.on("data", (d) => (text += d));
    c.on("close", () => resolve(text.split("\r\n")[0]));
  });
}

test("locked: the screens are served, state and unlock answer a paired device only, everything else is 423; the right password unlocks", async (t) => {
  const h = await host(t);
  const phone = await h.device("phone");
  assert.equal((await h.signed(phone, "GET", "/supervisor/state")).json.lock, "off");
  assert.deepEqual((await h.signed(phone, "POST", "/supervisor/unlock", { password: PASSWORD })).json, { code: "encryption off" });

  const phrase = await h.encryptOn(PASSWORD);
  assert.equal(JSON.parse(readFileSync(homePaths(h.home).devices, "utf8")).devices[0].name, "phone");
  await h.restart();
  assert.equal((await h.state()).lock, "locked");
  const stranger = { device: "stranger", privateKey: newKey().privateKey };

  assert.equal((await h.request("/")).text, "No client is installed on this supervisor.\n");
  assert.equal((await h.request("/client/app.js")).status, 404);
  for (const target of ["/supervisor/health", "/supervisor/logins", "/supervisor/devices", "/supervisor/pair", "/echo/x", "/openapi.json", "/assistant/task.flows", "/mcp"]) {
    const answer = await h.request(target);
    assert.equal(answer.status, 423, target);
    assert.deepEqual(answer.json, LOCKED);
  }
  assert.equal((await h.signed(phone, "POST", "/assistant/task.flows", {})).status, 423);
  assert.equal(await upgrade(h.port, h.cert), "HTTP/1.1 423 Locked");

  assert.equal((await h.request("/supervisor/state")).status, 401);
  assert.equal((await h.signed(stranger, "GET", "/supervisor/state")).status, 401);
  assert.equal((await h.signed(stranger, "POST", "/supervisor/unlock", { password: PASSWORD })).status, 401);
  assert.equal((await h.request("/supervisor/unlock", { method: "POST", body: JSON.stringify({ password: PASSWORD }) })).status, 401);
  const state = await h.signed(phone, "GET", "/supervisor/state");
  assert.equal(state.status, 200);
  assert.equal(state.json.lock, "locked");
  assert.equal(state.json.connectionEngine.state, "stopped");

  const wrong = await h.signed(phone, "POST", "/supervisor/unlock", { password: "not it" });
  assert.equal(wrong.status, 403);
  assert.deepEqual(wrong.json, { code: "password wrong" });
  assert.equal((await h.signed(phone, "POST", "/supervisor/unlock", {})).status, 403);
  assert.equal((await h.signed(phone, "POST", "/supervisor/unlock", "a string")).status, 400);
  assert.equal((await h.signed(phone, "GET", "/supervisor/unlock")).status, 405);
  assert.equal((await h.state()).lock, "locked");
  const right = await h.signed(phone, "POST", "/supervisor/unlock", { password: PASSWORD });
  assert.equal(right.status, 200, right.text);
  assert.deepEqual(right.json, { lock: "unlocked" });
  await until(h.running);
  assert.equal((await h.signed(phone, "GET", "/supervisor/state")).json.lock, "unlocked");
  assert.equal((await h.signed(phone, "POST", "/supervisor/unlock", { password: PASSWORD })).status, 409);
  assert.ok(h.log().includes(`The device ${phone.device} tried to unlock the host: That password is not right.\n`));
  assert.ok(h.log().includes(`The host was unlocked from the device ${phone.device}.\n`));

  const fresh = `${PASSWORD} anew`;
  await h.restart();
  assert.deepEqual((await h.signed(phone, "POST", "/supervisor/unlock", { phrase: phrase.join(" "), newPassword: " " })).json, { code: "password empty" });
  const byPhrase = await h.signed(phone, "POST", "/supervisor/unlock", { phrase: phrase.join(" "), newPassword: fresh });
  assert.equal(byPhrase.status, 200, byPhrase.text);
  await until(h.running);
  await h.restart();
  assert.equal((await h.signed(phone, "POST", "/supervisor/unlock", { password: PASSWORD })).status, 403);
  assert.equal((await h.signed(phone, "POST", "/supervisor/unlock", { password: fresh })).status, 200);

  for (const secret of [PASSWORD, fresh, phrase.join(" "), phrase.slice(0, 3).join(" ")]) assert.deepEqual(holding(h.dir, secret), []);
});

test("the brake on guessing: five wrong tries, then the sixth waits 30 seconds, also after a restart; the wait doubles to a quarter of an hour; the right password lifts it", async (t) => {
  const h = await host(t);
  const phone = await h.device("phone");
  await h.encryptOn(PASSWORD);
  await h.restart();
  const unlock = (password: string) => h.signed(phone, "POST", "/supervisor/unlock", { password });
  const waits = (answer: { status: number; json: any }, seconds: number) => {
    assert.equal(answer.status, 429);
    assert.equal(answer.json.code, "too many tries");
    assert.ok(answer.json.retryAfter > seconds - 5 && answer.json.retryAfter <= seconds, String(answer.json.retryAfter));
  };
  for (let i = 0; i < 5; i++) assert.equal((await unlock(`wrong ${i}`)).status, 403);
  waits(await unlock(PASSWORD), 30);
  await h.restart();
  assert.equal((await unlock(PASSWORD)).status, 429, "a restart does not lift the brake");
  assert.equal((await h.state()).lock, "locked");

  const brake = path.join(h.home, "unlock-brake.json");
  const past = () => writeFileSync(brake, JSON.stringify({ ...JSON.parse(readFileSync(brake, "utf8")), until: Date.now() - 1 }));
  past();
  assert.equal((await unlock("wrong 6")).status, 403);
  waits(await unlock(PASSWORD), 60);
  writeFileSync(brake, JSON.stringify({ wrong: 12, until: Date.now() - 1 }));
  assert.equal((await unlock("wrong 13")).status, 403);
  waits(await unlock(PASSWORD), 900);
  assert.ok(h.log().includes(`The device ${phone.device} tried to unlock the host: Too many wrong tries. Try again in 15 minutes.\n`));

  const terminal = await h.terminalUnlock(PASSWORD);
  assert.equal(terminal, "Too many wrong tries. Try again in 15 minutes.");
  past();
  assert.equal((await unlock(PASSWORD)).status, 200);
  assert.equal(existsSync(brake), false, "the right password lifts the brake");
  await until(h.running);
});

test("locked or not, the device list is the one list: a device revoked before the restart is refused while locked, and nothing pairs while locked", async (t) => {
  const h = await host(t);
  const phone = await h.device("phone");
  const laptop = await h.device("laptop");
  await h.encryptOn(PASSWORD);
  assert.equal((await h.signed(phone, "DELETE", `/supervisor/devices/${laptop.device}`)).status, 200);
  await h.restart();
  const refused = await h.signed(laptop, "GET", "/supervisor/state");
  assert.deepEqual([refused.status, refused.json], [401, { code: "device revoked", at: null }]);
  assert.equal((await h.signed(laptop, "POST", "/supervisor/unlock", { password: PASSWORD })).status, 401);
  const link = await ask(homePaths(h.home).socket, "pairing-link");
  assert.equal(link?.ok, false, "a device is paired already");
  const code = (await h.signed(phone, "POST", "/supervisor/devices/code")).status;
  assert.equal(code, 423, "Add a device waits for the unlock");
  assert.equal((await h.signed(phone, "POST", "/supervisor/unlock", { password: PASSWORD })).status, 200);
  await until(h.running);
  assert.equal((await h.signed(laptop, "GET", "/supervisor/state")).status, 401);
  assert.equal((await h.signed(phone, "GET", "/supervisor/state")).status, 200);
});

test("a locked home checks itself after an update only once unlocked; then the copy stays as the way back, whatever a device reads", async (t) => {
  const h = await host(t, { options: { updates: { steadyMs: 200, everyMs: 20, outside: null } } });
  const phone = await h.device("phone");
  await h.encryptOn(PASSWORD);
  await makeCopy({ home: h.home, assistantEngineHome: h.ae }, "1.2.3", VERSION);
  await h.restart();
  assert.equal((await h.state()).lock, "locked");
  assert.equal((await h.state()).supervisor.checking, true, "it checks itself, waiting for the unlock");
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(readCopy(h.home)?.runs, false, "nothing checked while locked");
  assert.equal((await h.signed(phone, "POST", "/supervisor/unlock", { password: PASSWORD })).status, 200);
  await until(h.running);
  assert.equal((await h.signed(phone, "GET", "/supervisor/state")).status, 200);
  await until(() => readCopy(h.home)?.runs === true);
  assert.equal((await h.state()).supervisor.checking, false);
  assert.equal(existsSync(copyFolder(h.home)), true, "kept, as the way back");
  assert.match(h.log(), /Release .* runs: both engines ran steadily after the update\./);
});
