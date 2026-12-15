import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { homePaths } from "../src/home.ts";
import { PROTOCOL } from "@yourcanvas/protocol/signing";
import { newKey, readHostKey, signatureHeaders } from "../src/signing.ts";
import { startSupervisor } from "../src/supervisor.ts";
import { testConfiguration, testDir, until } from "./support/home.ts";
import { host } from "./support/host.ts";
import { reached, standInMachine } from "./support/stand-in-machine.ts";

test("the engine has the key list before a pairing or a revoke is answered: every paired device as a person's, the assistant engine as an engine", async (t) => {
  const h = await host(t);
  assert.deepEqual((await h.keys()).keys!.map((k) => [k.id, k.role]), [["assistant-engine", "engine"]]);
  const phone = await h.device("phone");
  assert.deepEqual((await h.keys()).keys!.map((k) => [k.id, k.role]), [[phone.device, "person"], ["assistant-engine", "engine"]]);
  const laptop = await h.device("laptop");
  assert.equal((await h.signed(laptop, "DELETE", `/supervisor/devices/${phone.device}`)).status, 200);
  assert.deepEqual((await h.keys()).keys!.map((k) => k.id), [laptop.device, "assistant-engine"]);
  assert.equal((await h.signed(laptop, "GET", "/actions/x")).status, 200);
  assert.equal(reached(h.dir).at(-1)!.headers["yce-device"], laptop.device);
});

test("the key list goes again at each start of the connection engine: one that starts empty after a crash gets it", async (t) => {
  const h = await host(t);
  const phone = await h.device("phone");
  h.crashEngine();
  await until(async () => h.machine().starts.length === 2 && (await h.running()));
  await until(async () => (await h.keys()).keys?.some((k) => k.id === phone.device) === true);
  assert.equal((await h.signed(phone, "GET", "/supervisor/state")).status, 200);
});

test("an engine that does not take the key list within five seconds has its machine stopped before the answer; the next one starts with the list", async (t) => {
  const h = await host(t);
  const phone = await h.device("phone");
  await h.standIn("hold-keys");
  const began = Date.now();
  const laptop = await h.device("laptop");
  assert.ok(Date.now() - began >= 5_000, "it waited for the engine");
  assert.match(h.log(), /The connection engine did not take the key list, so its machine stops and starts again empty: /);
  await until(async () => h.machine().starts.length === 2 && (await h.running()));
  await until(async () => (await h.keys()).keys?.map((k) => k.id).join() === [phone.device, laptop.device, "assistant-engine"].join());
  assert.equal((await h.signed(phone, "GET", "/supervisor/devices")).json.keysChanged, null);
});

test("engines of another protocol number: the connection engine gets no key list and is not started again, the assistant engine's key is not taken, and the log says why", async (t) => {
  process.env.YCT_STAND_IN_PROTOCOL = String(PROTOCOL + 1);
  t.after(() => delete process.env.YCT_STAND_IN_PROTOCOL);
  const dir = testDir(t);
  const home = path.join(dir, "home");
  const machine = standInMachine(dir);
  const supervisor = await startSupervisor({ home, configuration: testConfiguration(dir), machine });
  t.after(() => supervisor.stop());
  const log = () => readFileSync(homePaths(home).log, "utf8");
  await until(() => log().includes(`The connection engine speaks protocol ${PROTOCOL + 1}, and this supervisor ${PROTOCOL}: it gets no key list, so it answers no device.`));
  await until(() => log().includes(`The assistant engine's key could not be had, so the connection engine refuses it: It speaks protocol ${PROTOCOL + 1}, and this supervisor ${PROTOCOL}`));
  await new Promise((r) => setTimeout(r, 1_000));
  assert.equal(machine.starts.length, 1, "starting it again would not help");
  assert.doesNotMatch(log(), /did not take the key list, so its machine stops/);
});

test("revoking, all before the answer: the device is refused by the front door, its pairing code stops working, its streams end here and at the engine", async (t) => {
  const h = await host(t);
  const laptop = await h.device("laptop");
  const phone = await h.device("phone");
  const code = (await h.signed(phone, "POST", "/supervisor/devices/code")).json.code;
  const open = async (target: string) => {
    let ended = false;
    const headers = await signatureHeaders(phone, "GET", target);
    const answer = h.request(target, { headers }).then((a) => ((ended = true), a));
    return { answer, ended: () => ended };
  };
  const assistant = await open("/assistant/events");
  const engine = await open("/events?open=1");
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(!assistant.ended() && !engine.ended(), "both are open");

  const revoked = await h.signed(laptop, "DELETE", `/supervisor/devices/${phone.device}`);
  assert.equal(revoked.status, 200, revoked.text);
  assert.deepEqual([revoked.json.id, revoked.json.revokedBy], [phone.device, laptop.device]);
  const within = (p: Promise<unknown>) => Promise.race([p, new Promise<"open">((r) => setTimeout(() => r("open"), 3_000))]);
  assert.notEqual(await within(assistant.answer), "open", "its assistant stream ended at the front door");
  assert.notEqual(await within(engine.answer), "open", "its stream at the connection engine ended");
  for (const target of ["/supervisor/state", "/actions/x"]) assert.deepEqual((await h.signed(phone, "GET", target)).json, { code: "device revoked", at: null }, target);
  assert.equal((await h.signed(phone, "POST", "/assistant/task.flows", {})).status, 401);
  const paired = await h.request("/supervisor/pair", { method: "POST", body: JSON.stringify({ name: "x", publicKey: newKey().publicKey, code }) });
  assert.equal(paired.status, 403, "the code it asked for pairs nothing");
  assert.equal((await h.signed(laptop, "DELETE", `/supervisor/devices/${phone.device}`)).status, 404, "revoked already");
  assert.ok(h.log().includes(`The device phone (${phone.device}) was revoked by the device laptop (${laptop.device}).`));
  assert.equal((await h.signed(laptop, "DELETE", `/supervisor/devices/${laptop.device}`)).status, 200);
  assert.ok(h.log().includes(`The device laptop (${laptop.device}) was revoked by itself.`));
});

test("an assistant event stream still being set up when its device is revoked is refused, not opened", async (t) => {
  const h = await host(t);
  const laptop = await h.device("laptop");
  const phone = await h.device("phone");
  writeFileSync(path.join(h.dir, "assistant-events-late-ms"), "1500");
  const streaming = h.request("/assistant/events", { headers: await signatureHeaders(phone, "GET", "/assistant/events") });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal((await h.signed(laptop, "DELETE", `/supervisor/devices/${phone.device}`)).status, 200);
  const answer = await streaming;
  assert.equal(answer.status, 401, answer.text);
  assert.deepEqual(answer.json, { code: "device revoked", at: null });
});

test("a key list the supervisor did not give is noticed at its next one: in the log and in GET /supervisor/devices, and its own list goes again", async (t) => {
  const h = await host(t);
  const phone = await h.device("phone");
  const hostKey = readHostKey(homePaths(h.home).hostKey)!;
  const intruder = newKey();
  const body = JSON.stringify([{ id: "intruder", publicKey: intruder.publicKey, role: "person" }]);
  const put = await fetch(`${h.engine()}/host/devices`, { method: "PUT", body, headers: { ...(await signatureHeaders(hostKey, "PUT", "/host/devices", body)), "content-type": "application/json" } });
  assert.equal(put.status, 200);
  assert.equal((await h.signed(phone, "GET", "/supervisor/devices")).json.keysChanged, null, "silent until the next list");

  await h.device("laptop");
  const changed = (await h.signed(phone, "GET", "/supervisor/devices")).json.keysChanged;
  assert.ok(changed && Date.now() - Date.parse(changed.at) < 10_000, JSON.stringify(changed));
  assert.match(changed.reason, /^The connection engine took \d+ key lists since its start; the supervisor gave it \d+\.$/);
  assert.match(h.log(), /The keys of the devices may have changed outside Your Canvas: The connection engine took \d+ key lists since its start; the supervisor gave it \d+\. Every paired device is told\./);
  assert.ok(!(await h.keys()).keys!.some((k) => k.id === "intruder"), "the supervisor's own list replaced it");
});

test("a crash and the supervisor's restart of the engine machine are no change of keys: an ordinary log line, no keysChanged", async (t) => {
  const h = await host(t);
  const phone = await h.device("phone");
  h.crashEngine();
  await until(async () => h.machine().starts.length === 2 && (await h.running()));
  await until(async () => (await h.keys()).keys?.some((k) => k.id === phone.device) === true);
  await h.device("laptop");
  assert.equal((await h.signed(phone, "GET", "/supervisor/devices")).json.keysChanged, null);
  assert.match(h.log(), /The connection engine stopped: [^\n]* It starts again in /);
  assert.doesNotMatch(h.log(), /may have changed outside yourcanvas/);
});

test("each start logs the devices it found in devices.json: a device written there by hand is named, and listed for every device to notice", async (t) => {
  const h = await host(t);
  const phone = await h.device("phone");
  await h.stop();
  const file = homePaths(h.home).devices;
  const kept = JSON.parse(readFileSync(file, "utf8"));
  const { publicKey } = newKey();
  kept.devices.push({ id: "byhand", name: "written by hand", publicKey, pairedAt: new Date().toISOString(), addedBy: phone.device, revokedAt: null, revokedBy: null });
  writeFileSync(file, JSON.stringify(kept));
  await h.restart();
  await until(h.running);
  assert.ok(h.log().includes(`The device list holds 2 paired devices: phone (${phone.device}), written by hand (byhand).`));
  const listed = (await h.signed(phone, "GET", "/supervisor/devices")).json.devices.map((d: { id: string }) => d.id);
  assert.deepEqual(listed, [phone.device, "byhand"]);
});
