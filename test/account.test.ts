import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import https from "node:https";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { ACCOUNT_FILE } from "../src/account.ts";
import { makeCertificate } from "../src/certificate.ts";
import { parseConfiguration, type Configuration } from "../src/configuration.ts";
import { ask } from "../src/control.ts";
import { eraseHost } from "../src/erase.ts";
import { homePaths } from "../src/home.ts";
import { sealedPath } from "@yourcanvas/protocol/sealed";
import { newKey, type DeviceKey } from "../src/signing.ts";
import { standInAccountService } from "./stand-ins/account-service.ts";
import { until } from "./support/home.ts";
import { holding, host } from "./support/host.ts";

const SECOND_MS = 20;
const UNLOCK = "correct horse battery";
const A_WHILE = 15 * SECOND_MS;

async function signedInHost(t: test.TestContext, service: { expiresIn?: number; interval?: number } = {}, more: { now?: () => number; timeoutMs?: number; maxBytes?: number } = {}) {
  const s = await standInAccountService(t, { ...service, secondMs: SECOND_MS });
  const h = await host(t, {
    configure: (c) => (c.account.address = s.address),
    options: { account: { ca: s.cert, secondMs: SECOND_MS, ...more } },
  });
  const phone = await h.device("phone");
  const answers: string[] = [];
  const route = async (what: "read" | "start" | "sign-out", key: DeviceKey = phone) => {
    const answer = what === "read" ? await h.signed(key, "GET", "/supervisor/account") : await h.signed(key, "POST", `/supervisor/account/${what}`, {});
    answers.push(answer.text);
    return answer;
  };
  const signIn = async (who?: { name: string; email: string }) => {
    const started = await route("start");
    assert.equal(started.status, 200, started.text);
    s.approve(started.json.code, who);
    await until(async () => (await route("read")).json.state === "signed in");
    return [...s.sessions.keys()].at(-1)!;
  };
  const file = path.join(h.home, ACCOUNT_FILE);
  const signedOut = { state: "signed out", site: s.address, link: null, code: null, endsAt: null, name: null, email: null, reason: null };
  return { ...h, s, phone, route, signIn, answers, file, signedOut };
}

test("the whole sign-in: a link and a code on the service's own site, polled no faster than it says, then who is signed in; the token only in the home", async (t) => {
  const h = await signedInHost(t);
  assert.deepEqual((await h.route("read")).json, h.signedOut);
  const before = Date.now();
  const started = await h.route("start");
  assert.equal(started.status, 200, started.text);
  const { state, site, link, code, endsAt, name, email, reason } = started.json;
  assert.deepEqual({ state, site, name, email, reason }, { state: "waiting for you", site: h.s.address, name: null, email: null, reason: null });
  assert.equal(link, `${h.s.address}/device?user_code=${code}`);
  assert.match(code, /^[0-9A-F]{8}$/);
  assert.ok(Math.abs(Date.parse(endsAt) - (before + 900 * SECOND_MS)) < 2_000, "when the code expires, as the service said");
  assert.deepEqual((await h.route("read")).json, started.json, "the state while it waits");

  const asked = h.s.seen.find((r) => r.path === "/api/auth/device/code")!;
  assert.equal(asked.method, "POST");
  assert.deepEqual(JSON.parse(asked.body), { client_id: "yourcanvas-app" });
  assert.deepEqual(Object.keys(asked.headers).sort(), ["accept", "connection", "content-length", "content-type", "host", "user-agent"]);
  assert.equal(asked.headers["user-agent"], "yourcanvas-supervisor");

  await until(() => h.s.polls().length >= 3);
  h.s.approve(code, { name: "Anna de Vries", email: "anna@example.org" });
  await until(async () => (await h.route("read")).json.state === "signed in");
  const polls = h.s.polls();
  assert.deepEqual(h.s.tooSoon, [], "never polled sooner than the interval");
  assert.ok(polls.every((p) => Object.keys(JSON.parse(p.body)).sort().join() === "client_id,device_code,grant_type"));
  const pollsDone = polls.length;
  await sleep(A_WHILE);
  assert.equal(h.s.polls().length, pollsDone, "no polling once it ended");

  const who = await h.route("read");
  assert.deepEqual(who.json, { ...h.signedOut, state: "signed in", name: "Anna de Vries", email: "anna@example.org" });
  const token = [...h.s.sessions.keys()][0]!;
  const read = h.s.seen.filter((r) => r.path === "/api/auth/get-session").at(-1)!;
  assert.equal(read.headers.authorization, `Bearer ${token}`);
  assert.equal(statSync(h.file).mode & 0o777, 0o600);
  assert.equal(h.s.sessions.size, 1);
  assert.equal((await h.route("start")).status, 409, "signed in already: sign out first");

  for (const text of h.answers) assert.ok(!text.includes(token), "no answer holds the token");
  assert.deepEqual(holding(h.dir, token).map((f) => path.relative(h.home, f)), [ACCOUNT_FILE], "only the home's account file holds it");
  assert.doesNotMatch(h.log(), new RegExp(code), "the short code is in no log line");
  assert.doesNotMatch(h.log(), /anna@example\.org|Anna de Vries/, "nothing of the person in the log");
  assert.ok(h.log().includes(`A sign-in to the Your Canvas account began from the device ${h.phone.device}.`));
  assert.match(h.log(), /The host is signed in to a Your Canvas account\./);
});

test("declined on the account site, or expired there or here: the state says so, nothing is kept, and a new start begins again", async (t) => {
  const h = await signedInHost(t, { expiresIn: 100 });
  const declined = (await h.route("start")).json;
  h.s.decline(declined.code);
  await until(async () => (await h.route("read")).json.state === "declined");
  assert.deepEqual((await h.route("read")).json, { ...h.signedOut, state: "declined", reason: { code: "account sign-in declined" } });

  const expired = (await h.route("start")).json;
  h.s.expire(expired.code);
  await until(async () => (await h.route("read")).json.state === "expired");
  assert.deepEqual((await h.route("read")).json.reason, { code: "account sign-in timed out" });

  await h.route("start");
  await until(async () => (await h.route("read")).json.state === "expired");
  const polls = h.s.polls().length;
  await sleep(A_WHILE);
  assert.equal(h.s.polls().length, polls, "no polling after the code's end");

  const first = (await h.route("start")).json;
  const second = (await h.route("start")).json;
  assert.notEqual(first.code, second.code);
  h.s.approve(first.code);
  await sleep(A_WHILE);
  assert.equal((await h.route("read")).json.state, "waiting for you", "the replaced code signs nothing in");
  h.s.approve(second.code);
  await until(async () => (await h.route("read")).json.state === "signed in");
  assert.equal(existsSync(h.file), true);
});

test("slow_down is honoured: each one adds five seconds to the interval, for the rest of the sign-in", async (t) => {
  const h = await signedInHost(t);
  const { code } = (await h.route("start")).json;
  await until(() => h.s.polls().length >= 2);
  h.s.slowDown(code);
  await until(() => h.s.polls().length >= 6);
  h.s.approve(code);
  await until(async () => (await h.route("read")).json.state === "signed in");
  const at = h.s.polls().map((p) => p.at);
  const gaps = at.slice(1).map((a, i) => a - at[i]!);
  assert.deepEqual(h.s.tooSoon, [], "never sooner than the service's interval");
  assert.ok(gaps[0]! >= 5 * SECOND_MS - 5, `${gaps}`);
  for (const gap of gaps.slice(2)) assert.ok(gap >= 10 * SECOND_MS - 5, `after slow_down every gap is ten seconds or more: ${gaps}`);
});

test("sign out: at the service and here; the token is gone; when the service cannot be told it is still forgotten here", async (t) => {
  const h = await signedInHost(t);
  const token = await h.signIn();
  const out = await h.route("sign-out");
  assert.equal(out.status, 200, out.text);
  assert.deepEqual(out.json, h.signedOut);
  assert.equal(h.s.sessions.has(token), false, "signed out at the service");
  const told = h.s.seen.filter((r) => r.path === "/api/auth/sign-out").at(-1)!;
  assert.equal(told.headers.authorization, `Bearer ${token}`);
  assert.equal(existsSync(h.file), false);
  assert.deepEqual(holding(h.dir, token), []);
  assert.equal((await h.route("sign-out")).status, 409, "nobody is signed in");
  await assert.rejects(h.supervisor().galleryToken(), /not signed in to a Your Canvas account/);
  assert.ok(h.log().includes(`The Your Canvas account was signed out from the device ${h.phone.device}.`));

  const second = await h.signIn();
  h.s.answer((req, res) => (req.path === "/api/auth/sign-out" ? (res.writeHead(500).end(), true) : false));
  const alone = await h.route("sign-out");
  assert.equal(alone.json.state, "signed out");
  assert.deepEqual(alone.json.reason, { code: "account signed out here only" });
  assert.equal(existsSync(h.file), false, "forgotten here all the same");
  assert.deepEqual(holding(h.dir, second), []);

  h.s.answer(undefined);
  const waiting = (await h.route("start")).json;
  assert.deepEqual((await h.route("sign-out")).json, h.signedOut);
  h.s.approve(waiting.code);
  await sleep(A_WHILE);
  assert.equal((await h.route("read")).json.state, "signed out");
});

test("a session the service no longer knows (deleted, signed out elsewhere, expired): the token is forgotten and the state says why", async (t) => {
  const h = await signedInHost(t);
  const token = await h.signIn();
  h.s.endSessions();
  const read = await h.route("read");
  assert.equal(read.json.state, "signed out");
  assert.deepEqual(read.json.reason, { code: "account gone" });
  assert.equal(existsSync(h.file), false);
  assert.deepEqual(holding(h.dir, token), []);
  assert.match(h.log(), /The Your Canvas account is signed out on this host: the account service no longer knows this sign-in\./);

  await h.signIn();
  h.s.endSessions();
  await assert.rejects(h.supervisor().galleryToken(), /no longer knows this sign-in/);
  assert.equal((await h.route("read")).json.state, "signed out");
  assert.equal(existsSync(h.file), false);
});

test("the JWT for the gallery: fetched with the session, cached until shortly before it expires, then fetched anew; never in an answer or the log", async (t) => {
  let clock = Date.parse("2026-11-26T12:00:00.000Z");
  const h = await signedInHost(t, {}, { now: () => clock });
  h.s.setClock(() => clock);
  await assert.rejects(h.supervisor().galleryToken(), /not signed in to a Your Canvas account/);
  const token = await h.signIn();
  const asked = () => h.s.seen.filter((r) => r.path === "/api/auth/token");
  const [a, b] = await Promise.all([h.supervisor().galleryToken(), h.supervisor().galleryToken()]);
  assert.equal(a, b);
  assert.equal(asked().length, 1, "two asks at once fetch once");
  assert.equal(asked()[0]!.headers.authorization, `Bearer ${token}`);
  const claims = JSON.parse(Buffer.from(a.split(".")[1]!, "base64url").toString());
  assert.equal(claims.aud, "gallery");
  clock += 13 * 60_000;
  assert.equal(await h.supervisor().galleryToken(), a, "cached");
  assert.equal(asked().length, 1);
  clock += 60_000;
  const renewed = await h.supervisor().galleryToken();
  assert.notEqual(renewed, a);
  assert.equal(asked().length, 2);
  assert.equal(await h.supervisor().galleryToken(), renewed);
  for (const text of h.answers) assert.ok(!text.includes(a) && !text.includes(renewed));
  assert.equal(h.log().includes(a.split(".")[2]!), false);

  await h.route("sign-out");
  await assert.rejects(h.supervisor().galleryToken(), /not signed in/);
});

test("a hostile service: a redirect elsewhere is not followed, a huge body or a slow answer ends in a sentence, a link to another site is refused", async (t) => {
  const h = await signedInHost(t, {}, { timeoutMs: 500, maxBytes: 4096 });
  const elsewhere: string[] = [];
  const { cert, key } = makeCertificate([]);
  const other = https.createServer({ cert, key }, (req, res) => (elsewhere.push(String(req.headers.authorization)), res.end("{}")));
  await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => (other.closeAllConnections(), other.close(() => resolve()))));
  const away = `https://localhost:${(other.address() as AddressInfo).port}`;

  const cases: Array<[string, (res: import("node:http").ServerResponse) => void, string]> = [
    ["elsewhere", (res) => res.writeHead(307, { location: `${away}/api/auth/device/code` }).end(), "account service unreachable"],
    ["same host", (res) => res.writeHead(302, { location: "/api/auth/device/code2" }).end(), "account service unreachable"],
    ["huge, said", (res) => res.writeHead(200, { "content-length": "100000" }).end(Buffer.alloc(100_000, 32)), "account service unreachable"],
    ["huge, not said", (res) => (res.writeHead(200), res.write(Buffer.alloc(3000, 32)), res.end(Buffer.alloc(3000, 32))), "account service unreachable"],
    ["slow", (res) => res.writeHead(200).write("{"), "account service unreachable"],
    ["not json", (res) => res.writeHead(200).end("<html>"), "account service error"],
    ["a link elsewhere", (res) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      device_code: "d".repeat(30), user_code: "ABCD1234", verification_uri: `${away}/device`, verification_uri_complete: `${away}/device?user_code=ABCD1234`, expires_in: 900, interval: 5,
    })), "account service error"],
  ];
  for (const [what, answer, why] of cases) {
    h.s.answer((req, res) => (req.path === "/api/auth/device/code" ? (answer(res), true) : false));
    const started = Date.now();
    const refused = await h.route("start");
    assert.equal(refused.status, 502, `${what}: ${refused.text}`);
    assert.deepEqual(refused.json, { code: why }, what);
    assert.ok(Date.now() - started < 3_000, `${what} ends soon`);
    assert.equal((await h.route("read")).json.state, "signed out", what);
  }
  assert.deepEqual(elsewhere, [], "nothing reached the other site");

  h.s.answer(undefined);
  const token = await h.signIn();
  h.s.answer((req, res) => (req.path.startsWith("/api/auth/get-session") || req.path === "/api/auth/token" ? (res.writeHead(307, { location: `${away}${req.path}` }).end(), true) : false));
  const read = await h.route("read");
  assert.equal(read.json.state, "signed in");
  assert.deepEqual(read.json.reason, { code: "account service unreachable" });
  await assert.rejects(h.supervisor().galleryToken(), /it was not followed\./);
  assert.deepEqual(elsewhere, []);
  assert.equal(existsSync(h.file), true, "a hostile answer is not a session that ended");
  for (const text of h.answers) assert.ok(!text.includes(token));
  assert.deepEqual(holding(h.dir, token).map((f) => path.relative(h.home, f)), [ACCOUNT_FILE]);
});

test("the routes refuse an unknown device, and are 423 while the host is locked", async (t) => {
  const h = await signedInHost(t);
  const stranger = { device: "nobody", privateKey: newKey().privateKey };
  for (const what of ["read", "start", "sign-out"] as const) assert.equal((await h.route(what, stranger)).status, 401, what);
  assert.equal(h.s.seen.length, 0, "nothing reached the service");
  assert.equal((await h.request("/supervisor/account/start", { method: "POST", body: "{}" })).status, 401, "unsigned");
  assert.equal((await h.signed(h.phone, "POST", "/supervisor/account")).status, 405);
  assert.equal((await h.signed(h.phone, "GET", "/supervisor/account/start")).status, 405);
  assert.equal((await h.signed(h.phone, "POST", "/supervisor/account/delete", {})).status, 404);
});

test("with encryption on the token is sealed; locked, the host gives nothing; unlocked it is signed in still; off, plain again; erase takes it", async (t) => {
  const h = await signedInHost(t);
  const token = await h.signIn();
  await h.encryptOn(UNLOCK);
  assert.equal(existsSync(h.file), false, "no plain file with the switch on");
  assert.ok(existsSync(sealedPath(h.file)));
  assert.deepEqual(holding(h.dir, token), [], "no file holds it readably");
  assert.equal((await h.route("read")).json.state, "signed in");

  await h.restart();
  assert.equal((await h.signed(h.phone, "GET", "/supervisor/state")).json.lock, "locked");
  for (const what of ["read", "start", "sign-out"] as const) assert.equal((await h.route(what)).status, 423, what);
  await assert.rejects(h.supervisor().galleryToken(), /locked/);

  assert.equal(await h.terminalUnlock(UNLOCK), "ok");
  await until(h.running);
  await until(async () => (await h.route("read")).status === 200);
  assert.equal((await h.route("read")).json.state, "signed in");
  assert.ok((await h.supervisor().galleryToken()).split(".").length === 3);

  await h.supervisor().stop();
  eraseHost(h.home, { assistantEngine: { home: h.ae } } as Configuration, undefined);
  assert.equal(existsSync(sealedPath(h.file)), false, "erase takes it");
});

test("off again after on: the token is written plain, and only there", async (t) => {
  const h = await signedInHost(t);
  const token = await h.signIn();
  await h.encryptOn(UNLOCK);
  const off = await ask(homePaths(h.home).socket, "encrypt-off", 60_000, { password: UNLOCK });
  assert.equal(off?.ok, true, String(off?.error));
  assert.equal(existsSync(sealedPath(h.file)), false);
  assert.equal(readFileSync(h.file, "utf8").includes(token), true);
  assert.equal((await h.route("read")).json.state, "signed in");
  assert.deepEqual(holding(h.dir, token).map((f) => path.relative(h.home, f)), [ACCOUNT_FILE]);
});

test("the service's address is one https origin; its default is account. and the product's domain", () => {
  const minimal = { engineMachine: { kind: "krun" }, assistantEngine: { code: path.resolve(import.meta.dirname, "stand-ins/assistant-engine") } };
  assert.equal(parseConfiguration(minimal, "/h").account.address, "https://account.yourcanvas.ai");
  assert.equal(parseConfiguration({ ...minimal, account: { address: "https://account.example.test" } }, "/h").account.address, "https://account.example.test");
  assert.equal(parseConfiguration({ ...minimal, account: { address: "https://account.example.test/" } }, "/h").account.address, "https://account.example.test");
  for (const address of ["http://account.example.test", "https://a:b@example.test", "https://example.test/api", "https://example.test/?x=1", "https://example.test/#x", "ftp://x", 7]) {
    assert.throws(() => parseConfiguration({ ...minimal, account: { address } }, "/h"), /account\.address must be an https address/, String(address));
  }
  assert.throws(() => parseConfiguration({ ...minimal, account: { other: 1 } }, "/h"), /account\.other is not a setting/);
});

test("a pairing reset signs the host out of its Your Canvas account too, at the service and here (open decision: the strictest)", async (t) => {
  const h = await signedInHost(t);
  const token = await h.signIn();
  const reset = await ask(homePaths(h.home).socket, "reset-pairing", 60_000, { confirm: "reset pairing" });
  assert.equal(reset?.ok, true, String(reset?.error));
  assert.equal(h.s.sessions.has(token), false, "signed out at the service");
  assert.equal(existsSync(h.file), false);
  assert.deepEqual(holding(h.dir, token), []);
  assert.match(h.log(), /The Your Canvas account was signed out at a pairing reset on the host\./);
});

test("answers that come late change nothing that happened meanwhile: a start after a sign-out, a JWT after a sign-out", async (t) => {
  const h = await signedInHost(t);
  let held: import("node:http").ServerResponse | undefined;
  h.s.answer((req, res) => (req.path === "/api/auth/device/code" ? ((held = res), true) : false));
  const late = h.route("start");
  await until(() => held !== undefined);
  h.s.answer(undefined);
  const waiting = (await h.route("start")).json;
  assert.equal((await h.route("sign-out")).json.state, "signed out");
  held!.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
    device_code: "d".repeat(30), user_code: "LATE1234", verification_uri: `${h.s.address}/device`, verification_uri_complete: `${h.s.address}/device?user_code=LATE1234`, expires_in: 900, interval: 5,
  }));
  assert.equal((await late).status, 409);
  assert.equal((await h.route("read")).json.state, "signed out");
  assert.notEqual(waiting.code, "LATE1234");

  await h.signIn();
  held = undefined;
  h.s.answer((req, res) => (req.path === "/api/auth/token" ? ((held = res), true) : false));
  const jwt = h.supervisor().galleryToken();
  await until(() => held !== undefined);
  h.s.answer(undefined);
  await h.route("sign-out");
  held!.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ token: "aaaa.eyJleHAiOjk5OTk5OTk5OTl9.bbbb" }));
  await assert.rejects(jwt, /signed out of its Your Canvas account meanwhile/);
  await assert.rejects(h.supervisor().galleryToken(), /not signed in/);
});

test("feedback goes on to the account service, with the home's account when it has one; its diagnosis is scrubbed again and fits; its text is never logged", async (t) => {
  const h = await signedInHost(t);
  const text = "The Utrecht weather widget still says rain from 15:00.";
  const diagnosis = "Your Canvas 0.0.41 on this computer\n2026-12-08T08:02:11.913Z Paired as “Anna’s laptop” with the front door at https://192.168.1.20:8443.";
  const sent = await h.signed(h.phone, "POST", "/supervisor/feedback", { text: `  ${text}  `, diagnosis, app: "0.0.41", platform: "macOS arm64" });
  assert.equal(sent.status, 204, sent.text);
  const [anonymous] = h.s.feedback;
  assert.equal(anonymous!.user, null);
  assert.equal(h.s.seen.at(-1)!.headers.authorization, undefined);
  assert.equal(anonymous!.text, text);
  assert.equal(anonymous!.app, "0.0.41");
  assert.match(anonymous!.home!, /^\d+\.\d+\.\d+/);
  assert.match(anonymous!.platform!, new RegExp(`^macOS arm64 · home ${process.platform} ${process.arch}$`));
  assert.equal(anonymous!.diagnosis, "Your Canvas 0.0.41 on this computer\n2026-12-08T08:02:11.913Z Paired as “[name]” with the front door at https://[address]:8443.");

  await h.signIn();
  assert.equal((await h.signed(h.phone, "POST", "/supervisor/feedback", { text })).status, 204);
  assert.equal(h.s.feedback[1]!.user, [...h.s.sessions.values()][0]!.id);
  assert.equal(h.s.feedback[1]!.diagnosis, undefined);

  const long = Array.from({ length: 2000 }, (_, i) => `line ${i} ${"é".repeat(28)}`).join("\n");
  assert.equal((await h.signed(h.phone, "POST", "/supervisor/feedback", { text, diagnosis: long.slice(-60_000) })).status, 204);
  const fitted = h.s.seen.at(-1)!;
  assert.ok(Buffer.byteLength(fitted.body) <= 64 * 1024, `${Buffer.byteLength(fitted.body)} bytes`);
  assert.ok(long.endsWith(h.s.feedback[2]!.diagnosis!), "the newest lines are kept");

  for (const wrong of [{ text: "   " }, { text: "x".repeat(5001) }, { text, app: 41 }, { text, diagnosis: "x".repeat(60_001) }]) {
    assert.equal((await h.signed(h.phone, "POST", "/supervisor/feedback", wrong)).status, 400);
  }
  assert.equal((await h.signed(h.phone, "GET", "/supervisor/feedback")).status, 405);

  h.s.endSessions();
  const gone = await h.signed(h.phone, "POST", "/supervisor/feedback", { text });
  assert.deepEqual([gone.status, gone.json.code], [409, "account gone"]);
  h.s.answer((r, res) => r.path === "/api/feedback" && (res.writeHead(429).end(), true));
  const busy = await h.signed(h.phone, "POST", "/supervisor/feedback", { text });
  assert.deepEqual([busy.status, busy.json.code], [502, "account service error"]);
  assert.equal(h.s.feedback.length, 3);
  const log = readFileSync(homePaths(h.home).log, "utf8");
  assert.ok(!log.includes("weather"), "the text is not in the log");
  assert.match(log, /Feedback was sent to Your Canvas from the device phone \(\w+\), without an account and with a diagnosis\./);
  assert.match(log, /Feedback was sent to Your Canvas from the device phone \(\w+\), with the account\./);
});
