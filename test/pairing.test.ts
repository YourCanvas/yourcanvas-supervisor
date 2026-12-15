import { PROTOCOL, PROTOCOL_HEADER } from "@yourcanvas/protocol/signing";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import https from "node:https";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { ask } from "../src/control.ts";
import { fingerprint } from "../src/devices.ts";
import { homePaths } from "../src/home.ts";
import { newKey, publicHalf, readHostKey } from "../src/signing.ts";
import { startSupervisor } from "../src/supervisor.ts";
import { door } from "./support/door.ts";
import { events, testConfiguration, testDir, until } from "./support/home.ts";
import { standInMachine } from "./support/stand-in-machine.ts";
import { inATerminal, terminalText } from "./support/terminal.ts";

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));

async function cli(...args: string[]) {
  try {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [MAIN, ...args]);
    return { stdout, stderr, code: 0 };
  } catch (error) {
    const e = error as { stdout: string; stderr: string; code: number };
    return { stdout: e.stdout, stderr: e.stderr, code: e.code };
  }
}

function inTerminal(args: string[], answer: string): Promise<{ output: string; code: number | null }> {
  return new Promise((resolve) => {
    const child = inATerminal([process.execPath, MAIN, ...args]);
    let output = "";
    let typed = false;
    const read = (d: Buffer) => {
      output += d;
      if (!typed && output.includes("to go on")) {
        typed = true;
        child.stdin.end(`${answer}\n`);
      }
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    child.once("exit", (code) => resolve({ output: terminalText(output), code }));
  });
}

const codeOf = (link: string) => new URLSearchParams(new URL(link).hash.slice(1)).get("code")!;

test("the host's pairing link pairs a first device without the connection engine: devices.json holds it, 0600, and the host key is made", async (t) => {
  const dir = testDir(t);
  const home = path.join(dir, "home");
  const configuration = testConfiguration(dir);
  const supervisor = await startSupervisor({ home, configuration, machine: standInMachine(dir, { lateMs: 60_000 }) });
  t.after(() => supervisor.stop());
  const link = await ask(homePaths(home).socket, "pairing-link", 10_000);
  assert.equal(link?.ok, true, link?.error ?? "");
  assert.match(String(link!.answer), /^https:\/\/127\.0\.0\.1:\d+\/#code=[A-Z0-9]{5}(-[A-Z0-9]{5}){3}&certificate=[0-9a-f]{64}$/);
  const { publicKey } = newKey();
  const cert = readFileSync(homePaths(home).certificate, "utf8");
  const answer = await new Promise<{ status: number; json: any }>((resolve, reject) => {
    const req = https.request({ host: "127.0.0.1", port: configuration.frontDoor.port, path: "/supervisor/pair", method: "POST", ca: cert, servername: "localhost", headers: { host: `127.0.0.1:${configuration.frontDoor.port}`, "content-type": "application/json", [PROTOCOL_HEADER]: String(PROTOCOL) } }, (r) => {
      let text = "";
      r.on("data", (d) => (text += d));
      r.on("end", () => resolve({ status: r.statusCode!, json: JSON.parse(text) }));
    });
    req.on("error", reject);
    req.end(JSON.stringify({ name: "MacBook van Anna", publicKey, code: codeOf(String(link!.answer)) }));
  });
  assert.equal(answer.status, 201, JSON.stringify(answer.json));
  assert.deepEqual(Object.keys(answer.json).sort(), ["addedBy", "fingerprint", "id", "name", "pairedAt", "revokedAt", "revokedBy"]);
  assert.deepEqual([answer.json.name, answer.json.addedBy, answer.json.fingerprint, answer.json.revokedAt], ["MacBook van Anna", "host", fingerprint(publicKey), null]);
  const kept = JSON.parse(readFileSync(homePaths(home).devices, "utf8"));
  assert.deepEqual(kept, { resetAt: null, devices: [{ ...answer.json, fingerprint: undefined, publicKey }].map(({ fingerprint: _, ...d }) => d) });
  assert.equal(statSync(homePaths(home).devices).mode & 0o777, 0o600);
  assert.equal(statSync(homePaths(home).hostKey).mode & 0o777, 0o600);
  assert.equal((await supervisor.state()).connectionEngine.state, "starting", "the engine never answered meanwhile");
});

test("POST /supervisor/pair: a code pairs one device, once; a wrong code 403, a key on the list 409, no name 400", async (t) => {
  const { request, device, signed } = await door(t);
  const pair = (input: Record<string, unknown>) => request("/supervisor/pair", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) });
  const tablet = await device("tablet");
  const code = (await signed(tablet, "POST", "/supervisor/devices/code")).json.code as string;
  const { publicKey } = newKey();
  assert.deepEqual((await pair({ name: "phone", publicKey, code: "AAAAA-BBBBB-CCCCC-DDDDD" })).json, { code: "pairing code wrong" });
  assert.equal((await pair({ name: " ", publicKey, code })).status, 400);
  assert.equal((await pair({ name: "phone", publicKey: "short", code })).status, 400);
  const first = await pair({ name: "phone", publicKey, code: code.toLowerCase() });
  assert.equal(first.status, 201, first.text);
  assert.equal((await pair({ name: "again", publicKey: newKey().publicKey, code })).status, 403, "a code pairs one device");
  const next = (await signed(tablet, "POST", "/supervisor/devices/code")).json.code;
  assert.equal((await pair({ name: "phone again", publicKey, code: next })).status, 409);
  const later = (await signed(tablet, "POST", "/supervisor/devices/code")).json.code;
  assert.equal((await pair({ name: "laptop", publicKey: newKey().publicKey, code: next })).status, 403);
  assert.equal((await pair({ name: "laptop", publicKey: newKey().publicKey, code: later })).status, 201);
  assert.equal((await request("/supervisor/pair")).status, 405);
});

test("Add a device: a paired device asks for a code of ten minutes; the new device is added by it; GET /supervisor/devices lists them with fingerprints", async (t) => {
  const { request, device, signed, log } = await door(t);
  const phone = await device("phone");
  assert.equal((await request("/supervisor/devices")).status, 401);
  assert.equal((await request("/supervisor/devices/code", { method: "POST" })).status, 401);
  const asked = await signed(phone, "POST", "/supervisor/devices/code");
  assert.equal(asked.status, 200, asked.text);
  assert.match(asked.json.code, /^[A-Z0-9]{5}(-[A-Z0-9]{5}){3}$/);
  assert.ok(Math.abs(Date.parse(asked.json.expiresAt) - Date.now() - 10 * 60_000) < 5_000);
  const { publicKey } = newKey();
  const laptop = await request("/supervisor/pair", { method: "POST", body: JSON.stringify({ name: "laptop", publicKey, code: asked.json.code }) });
  assert.equal(laptop.json.addedBy, phone.device);
  const list = (await signed(phone, "GET", "/supervisor/devices")).json;
  assert.deepEqual(list.devices.map((d: { name: string; addedBy: string }) => [d.name, d.addedBy]), [["phone", "host"], ["laptop", phone.device]]);
  assert.equal(list.devices[1].fingerprint, fingerprint(publicKey));
  assert.ok(list.devices.every((d: object) => !("publicKey" in d)));
  assert.deepEqual([list.resetAt, list.keysChanged], [null, null]);
  assert.match(log(), new RegExp(`The device phone \\(${phone.device}\\) asked for a pairing code for a new device \\(Add a device\\)\\.`));
  assert.match(log(), new RegExp(`The device laptop \\(${laptop.json.id}\\) was paired, added by the device phone \\(${phone.device}\\)\\.`));
});

test("the host gives a pairing link for the first device only, also when that one is revoked; it logs no code", async (t) => {
  const { home, device, signed, log } = await door(t);
  assert.equal((await cli("pairing-link", "--home", home)).code, 0);
  const phone = await device("phone");
  const sentence = "A device is already paired with this host, so a new device pairs only with a code from a paired device (Add a device).\n";
  const refused = await cli("pairing-link", "--home", home);
  assert.deepEqual([refused.code, refused.stdout, refused.stderr], [1, "", sentence]);
  const onSocket = await ask(homePaths(home).socket, "pairing-link");
  assert.deepEqual([onSocket?.ok, onSocket?.error, (onSocket as { coded?: unknown } | null)?.coded], [false, sentence.trim(), { code: "first device only" }], "the socket carries the code beside the English");
  assert.equal((await signed(phone, "DELETE", `/supervisor/devices/${phone.device}`)).status, 200);
  assert.equal((await cli("pairing-link", "--home", home)).stderr, sentence, "a revoked last device does not open it again");
  assert.doesNotMatch(log(), /#code=/);
});

test("/supervisor/state names the front door's address and certificate fingerprint, as a pairing link carries them", async (t) => {
  const { home, port, signed, device } = await door(t);
  const link = new URL((await cli("pairing-link", "--home", home)).stdout.trim());
  const state = await signed(await device("person-1"), "GET", "/supervisor/state");
  assert.deepEqual(state.json.frontDoor, { address: `https://pi4.local:${port}`, certificate: new URLSearchParams(link.hash.slice(1)).get("certificate"), connect: null });
  assert.equal(link.origin, state.json.frontDoor.address);
});

test("the socket resets pairing only with the confirmation typed on the terminal: every device is revoked, the engine gets the empty list and starts again, the link opens", async (t) => {
  const { dir, home, machine, device, signed, log } = await door(t);
  const socket = homePaths(home).socket;
  const person = await device("person-1");
  await device("person-2");
  const refused = await ask(socket, "reset-pairing");
  assert.equal(refused?.ok, false);
  assert.match(refused!.error!, /^Pairing is reset only from the supervisor's command line on this host: reset-pairing\.$/);
  assert.equal((await ask(socket, "reset-pairing", 5_000, { confirm: "yes" }))?.ok, false);
  assert.equal(machine.starts.length, 1, "nothing was reset");

  const reset = await ask(socket, "reset-pairing", 30_000, { confirm: "reset pairing" });
  assert.equal(reset?.ok, true, reset?.error ?? "");
  assert.equal(reset!.answer, "Pairing was reset: 2 devices were revoked. A first device pairs again with a new pairing link.");
  assert.match(log(), /Pairing was reset on the host: 2 devices were revoked\. The connection engine starts again, so that nothing a revoked device had open stays open\./);
  assert.match(events(dir).join("\n"), /took key list \d+: assistant-engine engine\n/, "the empty list, before the engine stopped");
  await until(() => machine.starts.length === 2 && log().split("The connection engine runs.").length === 3);
  const kept = JSON.parse(readFileSync(homePaths(home).devices, "utf8"));
  assert.ok(kept.resetAt && kept.devices.every((d: { revokedBy: string }) => d.revokedBy === "pairing reset"));
  const link = await cli("pairing-link", "--home", home);
  assert.equal(link.code, 0, link.stderr);
  const told = await signed(person, "GET", "/supervisor/state");
  assert.equal(told.status, 401);
  assert.deepEqual(Object.keys(told.json).sort(), ["at", "code"]);
  assert.equal(told.json.code, "device revoked");
  assert.equal(told.json.at, Date.parse(kept.devices[0].revokedAt), "when pairing was reset");
});

test("a pairing reset does not wait for the connection engine: with none running it resets at once", async (t) => {
  const { home, machine, device, supervisor } = await door(t);
  await device("person-1");
  machine.starts[0]!.child.kill("SIGKILL");
  await until(async () => (await supervisor.state()).connectionEngine.state !== "running");
  const reset = await ask(homePaths(home).socket, "reset-pairing", 5_000, { confirm: "reset pairing" });
  assert.equal(reset?.ok, true, reset?.error ?? "");
  assert.match(String(reset!.answer), /^Pairing was reset: 1 device was revoked\./);
});

test("a pairing reset ends the assistant's event streams open through the front door, so a revoked device hears nothing more", async (t) => {
  const { dir, home, request, device } = await door(t);
  const person = await device("person-1");
  const { signatureHeaders } = await import("../src/signing.ts");
  const streaming = request("/assistant/events", { headers: await signatureHeaders(person, "GET", "/assistant/events") });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal((await ask(homePaths(home).socket, "reset-pairing", 30_000, { confirm: "reset pairing" }))?.ok, true);
  const ended = await Promise.race([streaming, new Promise<"open">((r) => setTimeout(() => r("open"), 5_000))]);
  assert.notEqual(ended, "open", "the stream ended");
  assert.equal((ended as { status: number }).status, 200, JSON.stringify(ended));
  assert.ok(!events(dir).includes("assistant engine asked to stop"), events(dir).join(" | "));
});

test("an assistant event stream still being set up when pairing is reset is refused, not opened", async (t) => {
  const { dir, home, request, device } = await door(t);
  const person = await device("person-1");
  const { writeFileSync } = await import("node:fs");
  writeFileSync(path.join(dir, "assistant-events-late-ms"), "1500");
  const { signatureHeaders } = await import("../src/signing.ts");
  const streaming = request("/assistant/events", { headers: await signatureHeaders(person, "GET", "/assistant/events") });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal((await ask(homePaths(home).socket, "reset-pairing", 30_000, { confirm: "reset pairing" }))?.ok, true);
  const answer = await streaming;
  assert.equal(answer.status, 401, answer.text);
  assert.deepEqual(answer.json, { code: "pairing reset" });
});

test("a device that hangs up while its assistant event stream opens leaves no connection to the assistant engine open", async (t) => {
  const { dir, port, cert, device } = await door(t);
  const person = await device("person-1");
  const { writeFileSync } = await import("node:fs");
  writeFileSync(path.join(dir, "assistant-events-late-ms"), "800");
  const { signatureHeaders } = await import("../src/signing.ts");
  const headers = await signatureHeaders(person, "GET", "/assistant/events");
  const req = https.request({ host: "127.0.0.1", port, path: "/assistant/events", ca: cert, servername: "localhost", headers: { host: `127.0.0.1:${port}`, [PROTOCOL_HEADER]: String(PROTOCOL), ...headers } });
  req.on("error", () => {});
  req.end();
  await until(() => readFileSync(path.join(dir, "commands"), "utf8").includes('"command":"events"'));
  req.destroy();
  await until(() => events(dir).some((e) => e.includes("assistant engine events connection closed")));
});

test("reset-pairing asks on a terminal, says what happens, and does nothing unless the words are typed", async (t) => {
  const { home, machine, device } = await door(t);
  await device("person-1");
  const noTerminal = await cli("reset-pairing", "--home", home);
  assert.equal(noTerminal.code, 2);
  assert.match(noTerminal.stderr, /^reset-pairing asks you to type a confirmation, so it runs in a terminal only\.\n$/);

  const no = await inTerminal(["reset-pairing", "--home", home], "yes");
  assert.equal(no.code, 1);
  assert.match(no.output, /Every device of yours that is paired with this host stops working/);
  assert.match(no.output, /Nothing else changes: your sites stay signed in/);
  assert.match(no.output, /Nothing was reset\./);
  assert.equal(machine.starts.length, 1);

  const yes = await inTerminal(["reset-pairing", "--home", home], "reset pairing");
  assert.equal(yes.code, 0, yes.output);
  assert.match(yes.output, /Pairing was reset: 1 device was revoked/);
  assert.match(yes.output, /Pair your first device again: pairing-link/);
  await until(() => machine.starts.length === 2);
});

test("reset-pairing on a home whose supervisor does not run says so", async (t) => {
  const { home, supervisor } = await door(t);
  await supervisor.stop();
  const answer = await cli("reset-pairing", "--home", home);
  assert.equal(answer.code, 3);
  assert.equal(answer.stderr, "The supervisor is not running. Start it: start\n");
  assert.doesNotMatch(readFileSync(homePaths(home).log, "utf8"), /Pairing was reset/);
});

test("the host key is made at the first start and kept; the connection engine starts with its public half", async (t) => {
  const { home, machine, supervisor } = await door(t);
  const key = readHostKey(homePaths(home).hostKey)!;
  assert.equal(machine.starts[0]!.request.hostKey, publicHalf(key));
  await supervisor.stop();
  const again = await startSupervisor({ home, configuration: testConfiguration(path.dirname(home)), machine: standInMachine(path.dirname(home)) });
  t.after(() => again.stop());
  assert.equal(publicHalf(readHostKey(homePaths(home).hostKey)!), publicHalf(key));
});
