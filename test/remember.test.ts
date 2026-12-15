import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { ask } from "../src/control.ts";
import { readEncryption } from "../src/encryption.ts";
import { homePaths } from "../src/home.ts";
import { until } from "./support/home.ts";
import { holding, host } from "./support/host.ts";

const PASSWORD = `correct horse ${randomBytes(4).toString("hex")}`;
const NOT_REMEMBERED = { code: "not remembered" };

test("with the password a device is given its secret once; after a restart it unlocks with it, no other device does, and a wrong secret counts for the brake", async (t) => {
  const h = await host(t);
  const phone = await h.device("phone");
  const laptop = await h.device("laptop");
  const route = (key: typeof phone, what: string, input: unknown) => h.signed(key, "POST", `/supervisor/encryption/${what}`, input);
  const unlock = (key: typeof phone, input: unknown) => h.signed(key, "POST", "/supervisor/unlock", input);
  assert.deepEqual((await route(phone, "remember", { password: PASSWORD })).json, { code: "encryption off" });
  await h.encryptOn(PASSWORD);
  assert.deepEqual((await h.signed(phone, "GET", "/supervisor/state")).json.remembered, []);

  assert.equal((await route(phone, "remember", { password: "not it" })).status, 403);
  const given = await route(phone, "remember", { password: PASSWORD });
  assert.equal(given.status, 200, given.text);
  const secret: string = given.json.secret;
  assert.match(secret, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(Object.keys(given.json), ["secret"]);
  assert.deepEqual((await h.signed(laptop, "GET", "/supervisor/state")).json.remembered, [phone.device]);
  assert.ok(h.log().includes(`The device ${phone.device} remembers the password from now on.\n`));

  await h.restart();
  assert.deepEqual((await h.signed(phone, "GET", "/supervisor/state")).json.remembered, [phone.device], "named while locked too");
  const other = await unlock(laptop, { secret });
  assert.equal(other.status, 403);
  assert.deepEqual(other.json, NOT_REMEMBERED);
  assert.equal(existsSync(path.join(h.home, "unlock-brake.json")), false);
  for (const wrong of [randomBytes(32).toString("base64url"), "short", 42]) {
    const refused = await unlock(phone, { secret: wrong });
    assert.equal(refused.status, 403);
    assert.deepEqual(refused.json, NOT_REMEMBERED);
  }
  assert.equal(JSON.parse(readFileSync(path.join(h.home, "unlock-brake.json"), "utf8")).wrong, 3);
  const opened = await unlock(phone, { secret });
  assert.equal(opened.status, 200, opened.text);
  assert.deepEqual(opened.json, { lock: "unlocked" });
  assert.equal(existsSync(path.join(h.home, "unlock-brake.json")), false, "the right secret lifts the brake");
  assert.ok(h.log().includes(`The host was unlocked from the device ${phone.device}, with the password it remembers.\n`));
  await until(h.running);

  assert.equal((await route(laptop, "password", { password: PASSWORD, newPassword: `${PASSWORD} 2` })).status, 200);
  const phrase = await route(laptop, "phrase", { password: `${PASSWORD} 2` });
  assert.equal(phrase.status, 200);
  await h.restart();
  for (let i = 0; i < 5; i++) assert.equal((await unlock(laptop, { password: `wrong ${i}` })).status, 403);
  assert.equal((await unlock(phone, { secret })).status, 429);
  const brake = path.join(h.home, "unlock-brake.json");
  writeFileSync(brake, JSON.stringify({ ...JSON.parse(readFileSync(brake, "utf8")), until: Date.now() - 1 }));
  assert.equal((await unlock(phone, { secret })).status, 200);
  await until(h.running);

  const again = await route(phone, "remember", { password: `${PASSWORD} 2` });
  assert.notEqual(again.json.secret, secret);
  assert.equal(readEncryption(h.home)!.rememberers.length, 1);
  await h.restart();
  assert.deepEqual((await unlock(phone, { secret })).json, NOT_REMEMBERED);
  assert.equal((await unlock(phone, { secret: again.json.secret })).status, 200);
  await until(h.running);

  assert.equal((await route(phone, "off", { password: `${PASSWORD} 2` })).status, 200);
  assert.deepEqual((await h.signed(phone, "GET", "/supervisor/state")).json.remembered, []);
  for (const kept of [PASSWORD, `${PASSWORD} 2`, secret, again.json.secret, phrase.json.phrase.join(" ")]) assert.deepEqual(holding(h.dir, kept), [], kept);
});

test("a device forgets only its own rememberer, without the password; another device's stays", async (t) => {
  const h = await host(t);
  const phone = await h.device("phone");
  const laptop = await h.device("laptop");
  const route = (key: typeof phone, what: string, input: unknown) => h.signed(key, "POST", `/supervisor/encryption/${what}`, input);
  const remembered = async () => (await h.signed(laptop, "GET", "/supervisor/state")).json.remembered;
  await h.encryptOn(PASSWORD);
  const phoneSecret = (await route(phone, "remember", { password: PASSWORD })).json.secret;
  const laptopSecret = (await route(laptop, "remember", { password: PASSWORD })).json.secret;
  assert.deepEqual(await remembered(), [phone.device, laptop.device]);

  for (const input of [{ device: phone.device }, { password: PASSWORD }, { device: phone.device, password: PASSWORD }]) {
    const refused = await route(laptop, "forget", input);
    assert.equal(refused.status, 422, JSON.stringify(input));
  }
  assert.deepEqual(await remembered(), [phone.device, laptop.device]);

  assert.deepEqual((await route(laptop, "forget", {})).json, {});
  assert.equal((await route(laptop, "forget", {})).status, 404, "it remembers nothing now");
  assert.deepEqual(await remembered(), [phone.device]);
  assert.equal(existsSync(path.join(h.home, "unlock-brake.json")), false);
  assert.ok(h.log().includes(`The device ${laptop.device} no longer remembers the password: it asked itself.\n`));
  await h.restart();
  assert.deepEqual((await h.signed(laptop, "POST", "/supervisor/unlock", { secret: laptopSecret })).json, NOT_REMEMBERED);
  assert.equal((await h.signed(phone, "POST", "/supervisor/unlock", { secret: phoneSecret })).status, 200);
  await until(h.running);
  for (const kept of [PASSWORD, phoneSecret, laptopSecret]) assert.deepEqual(holding(h.dir, kept), [], kept);
});

test("a device revoked keeps nothing here at once, without its help: its rememberer is gone before the answer", async (t) => {
  const h = await host(t);
  const phone = await h.device("phone");
  const laptop = await h.device("laptop");
  const tablet = await h.device("tablet");
  const route = (key: typeof phone, what: string, input: unknown) => h.signed(key, "POST", `/supervisor/encryption/${what}`, input);
  await h.encryptOn(PASSWORD);
  const secrets = new Map<typeof phone, string>();
  for (const key of [phone, laptop, tablet]) secrets.set(key, (await route(key, "remember", { password: PASSWORD })).json.secret);
  const onDisk = () => readEncryption(h.home)!.rememberers.map((r) => r.device);

  const revoked = await h.signed(laptop, "DELETE", `/supervisor/devices/${phone.device}`);
  assert.equal(revoked.status, 200, revoked.text);
  assert.deepEqual(onDisk(), [laptop.device, tablet.device]);
  const itself = await h.signed(tablet, "DELETE", `/supervisor/devices/${tablet.device}`);
  assert.equal(itself.status, 200, itself.text);
  assert.deepEqual(onDisk(), [laptop.device]);
  assert.ok(h.log().includes(`The password is no longer remembered by the device ${phone.device}: it was revoked.\n`));
  assert.deepEqual((await h.signed(laptop, "GET", "/supervisor/state")).json.remembered, [laptop.device]);

  assert.equal((await h.signed(phone, "POST", "/supervisor/unlock", { secret: secrets.get(phone) })).status, 401);
  await h.restart();
  for (const key of [phone, tablet]) assert.equal((await h.signed(key, "POST", "/supervisor/unlock", { secret: secrets.get(key) })).status, 401);
  assert.equal((await h.state()).lock, "locked");
  assert.deepEqual((await h.signed(laptop, "GET", "/supervisor/state")).json.remembered, [laptop.device]);
  assert.equal((await h.signed(laptop, "POST", "/supervisor/unlock", { secret: secrets.get(laptop) })).status, 200);
  for (const kept of secrets.values()) assert.deepEqual(holding(h.dir, kept), [], "no secret in a file");
});

test("a device runs on the host only as a program on the host says over the supervisor's socket since its start; /supervisor/state tells the device that asks, locked too; nothing of it in the home", async (t) => {
  const h = await host(t);
  const phone = await h.device("phone");
  const mac = await h.device("mac");
  const socket = homePaths(h.home).socket;
  const here = async (key: typeof phone) => (await h.signed(key, "GET", "/supervisor/state")).json.thisMachine;
  assert.equal(await here(mac), false, "a loopback address is not proof: these requests come from loopback too");
  assert.equal((await ask(socket, "this-machine"))?.error, "Name the device by its id: this-machine needs a device.");
  assert.equal((await ask(socket, "this-machine", 10_000, { device: "nobody" }))?.error, "There is no paired device with this id.");
  const said = await ask(socket, "this-machine", 10_000, { device: mac.device });
  assert.equal(said?.ok, true, said?.error ?? "");
  assert.equal(await here(mac), true);
  assert.equal(await here(phone), false);
  assert.equal("thisMachine" in (await h.state()), false, "the socket's own state asks for no device");
  assert.ok(h.log().includes(`The device ${mac.device} runs on this host, as a program on it said over the supervisor's socket.\n`));

  await h.encryptOn(PASSWORD);
  await h.restart();
  assert.equal((await h.signed(mac, "GET", "/supervisor/state")).json.lock, "locked");
  assert.equal(await here(mac), false);
  assert.equal((await ask(socket, "this-machine", 10_000, { device: mac.device }))?.ok, true);
  assert.equal((await ask(socket, "this-machine", 10_000, { device: phone.device }))?.ok, true);
  assert.equal(await here(mac), true);
  assert.equal(await here(phone), true);
  assert.equal((await h.signed(mac, "POST", "/supervisor/unlock", { password: PASSWORD })).status, 200);
  await until(h.running);

  assert.equal((await h.signed(mac, "DELETE", `/supervisor/devices/${phone.device}`)).status, 200);
  assert.equal((await h.signed(phone, "GET", "/supervisor/state")).status, 401);
  assert.equal((await h.supervisor().state(phone.device)).thisMachine, false);
  assert.equal(await here(mac), true);
  assert.deepEqual(readdirSync(h.home).filter((f) => /machine/.test(f)), [], "nothing of it is kept in the home");
});
