import assert from "node:assert/strict";
import https from "node:https";
import path from "node:path";
import { test } from "node:test";
import { ACCOUNT_FILE } from "../src/account.ts";
import { makeCertificate } from "../src/certificate.ts";
import { newKey, type DeviceKey } from "../src/signing.ts";
import { standInAccountService } from "./stand-ins/account-service.ts";
import { standInGallery } from "./stand-ins/gallery.ts";
import { until } from "./support/home.ts";
import { holding, host } from "./support/host.ts";

const SECOND_MS = 20;
const MINUTE = 60_000;
const UNLOCK = "correct horse battery";

async function likesHost(t: test.TestContext, likes: { timeoutMs?: number; maxBytes?: number } = {}) {
  const s = await standInAccountService(t, { secondMs: SECOND_MS });
  const g = await standInGallery(t);
  const clock = { now: Date.parse("2026-11-27T12:00:00.000Z") };
  const h = await host(t, {
    configure: (c) => {
      c.account.address = s.address;
      c.connectionEngine.gallery = g.address;
    },
    options: { account: { ca: s.cert, secondMs: SECOND_MS }, gallery: { ca: g.cert, likes: { ...likes, now: () => clock.now } } },
  });
  await until(() => /The list of widgets (was fetched|was not taken)/.test(h.log()));
  const phone = await h.device("phone");
  const answers: string[] = [];
  const call = async (method: string, target: string, input?: unknown, key: DeviceKey = phone) => {
    const answer = await h.signed(key, method, target, input);
    answers.push(answer.text, JSON.stringify(answer.headers));
    return answer;
  };
  const read = (key?: DeviceKey) => call("GET", "/supervisor/gallery/likes", undefined, key);
  const like = (widget: unknown, liked: unknown = true, key?: DeviceKey) => call("POST", "/supervisor/gallery/like", { widget, liked }, key);
  const report = (widget: unknown, reason: unknown, key?: DeviceKey) => call("POST", "/supervisor/gallery/report", { widget, reason }, key);
  const signIn = async () => {
    const started = await call("POST", "/supervisor/account/start", {});
    s.approve(started.json.code);
    await until(async () => (await call("GET", "/supervisor/account")).json.state === "signed in");
    return [...s.sessions.keys()].at(-1)!;
  };
  const api = () => g.seen.filter((r) => r.path.startsWith("/gallery/api/"));
  const jwtsSent = () => api().map((r) => /^Bearer (\S+)$/.exec(String(r.headers.authorization ?? ""))?.[1]).filter((j): j is string => !!j);
  const jwtsFetched = () => s.seen.filter((r) => r.path === "/api/auth/token").length;
  return { ...h, s, g, clock, phone, call, read, like, report, signIn, answers, api, jwtsSent, jwtsFetched };
}

test("signed out: the counts and mine null; a like or a report is 409 and says where to sign in; nothing with a JWT goes out", async (t) => {
  const h = await likesHost(t);
  h.g.likes.set("news", new Set(["someone", "another"]));
  const read = await h.read();
  assert.equal(read.status, 200, read.text);
  assert.deepEqual(read.json, { likes: { news: 2 }, mine: null, problem: null });
  assert.equal(read.headers["cache-control"], "no-store");
  const [asked] = h.api();
  assert.deepEqual([asked!.method, asked!.path], ["GET", "/gallery/api/likes"]);
  assert.deepEqual(Object.keys(asked!.headers).sort(), ["accept", "connection", "host", "user-agent"], "nothing of the person, no JWT");

  for (const answer of [await h.like("news"), await h.report("news", "spam-or-misleading")]) {
    assert.equal(answer.status, 409, answer.text);
    assert.deepEqual(answer.json, { code: "gallery needs sign-in" });
  }
  assert.equal(h.api().length, 1, "only the counts were asked");
  assert.equal(h.jwtsFetched(), 0);
});

test("signed in: a like and an unlike go with a JWT, the kept counts and mine follow at once; the counts are kept a minute; no secret leaves", async (t) => {
  const h = await likesHost(t);
  const token = await h.signIn();
  h.g.likes.set("news", new Set(["someone"]));
  assert.deepEqual((await h.read()).json, { likes: { news: 1 }, mine: [], problem: null });

  const liked = await h.like("news");
  assert.equal(liked.status, 200, liked.text);
  assert.deepEqual(liked.json, { widget: "news", liked: true, count: 2 });
  const put = h.api().find((r) => r.method === "PUT")!;
  assert.equal(put.path, "/gallery/api/likes/news");
  assert.deepEqual(Object.keys(put.headers).sort(), ["accept", "authorization", "connection", "content-length", "host", "user-agent"]);
  const jwt = h.jwtsSent()[0]!;
  assert.equal(JSON.parse(Buffer.from(jwt.split(".")[1]!, "base64url").toString()).aud, "gallery");

  assert.deepEqual((await h.like("weather")).json, { widget: "weather", liked: true, count: 1 });
  assert.deepEqual((await h.read()).json, { likes: { news: 2, weather: 1 }, mine: ["news", "weather"], problem: null });
  assert.equal(h.g.asked("api/likes"), 1, "the kept counts followed the likes; the gallery was not asked again");
  assert.deepEqual((await h.like("weather", false)).json, { widget: "weather", liked: false, count: 0 });
  assert.equal(h.api().at(-1)!.method, "DELETE");
  assert.deepEqual((await h.read()).json, { likes: { news: 2 }, mine: ["news"], problem: null });
  assert.deepEqual((await h.like("weather", false)).json, { widget: "weather", liked: false, count: 0 }, "again: the same");

  h.g.likes.get("news")!.add("another");
  h.clock.now += MINUTE - 1;
  assert.deepEqual((await h.read()).json.likes, { news: 2 });
  h.clock.now += 1;
  assert.deepEqual((await h.read()).json.likes, { news: 3 });
  assert.equal(h.g.asked("api/likes"), 2);
  assert.equal(h.jwtsFetched(), 1, "one JWT for all of it");

  for (const secret of [token, ...new Set(h.jwtsSent())]) {
    for (const text of h.answers) assert.ok(!text.includes(secret), "no answer holds a secret");
    assert.equal(h.log().includes(secret), false, "no log line holds a secret");
    assert.deepEqual(holding(h.dir, secret).map((f) => path.relative(h.home, f)), secret === token ? [ACCOUNT_FILE] : [], "no file holds a JWT");
  }
  assert.ok(h.log().includes(`The widget news was liked in the gallery from the device ${h.phone.device}.`));
  assert.ok(h.log().includes(`The widget weather was unliked in the gallery from the device ${h.phone.device}.`));
});

test("a report goes with its reason; an id or a reason not as the contract says is refused here, before anything is sent", async (t) => {
  const h = await likesHost(t);
  await h.signIn();
  const done = await h.report("inbox", "reads-too-much");
  assert.equal(done.status, 200, done.text);
  assert.deepEqual(done.json, { reported: true });
  const sent = h.api().at(-1)!;
  assert.deepEqual([sent.method, sent.path, JSON.parse(sent.body)], ["POST", "/gallery/api/reports", { widget: "inbox", reason: "reads-too-much" }]);
  assert.deepEqual([...h.g.reports.values()], ["reads-too-much"]);
  assert.deepEqual((await h.report("inbox", "not-what-it-says")).json, { reported: true });
  assert.deepEqual([...h.g.reports.values()], ["not-what-it-says"], "again: the reason replaced");
  assert.ok(h.log().includes(`The widget inbox was reported to the gallery from the device ${h.phone.device}.`));

  const before = h.api().length;
  const refused = [
    await h.like("News"), await h.like("a".repeat(65)), await h.like("../reports"), await h.like(""), await h.like(7), await h.like("news", "yes"),
    await h.call("POST", "/supervisor/gallery/like", { widget: "news" }), await h.report("news", "rude"), await h.report("news", undefined), await h.report("two words", "reads-too-much"),
    await h.call("POST", "/supervisor/gallery/like", []),
  ];
  for (const answer of refused) assert.equal(answer.status, 400, answer.text);
  assert.equal(h.api().length, before, "nothing was sent");

  const unknown = await h.like("a".repeat(64));
  assert.deepEqual([unknown.status, unknown.json], [404, { code: "gallery no widget" }], "the gallery's 404, as a code");
});

test("the gallery's refusals: 404, 400 and 429 with Retry-After come through, in the supervisor's words; anything else is 502", async (t) => {
  const h = await likesHost(t);
  await h.signIn();
  assert.equal((await h.like("news")).status, 200);
  const answer = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    (h.g.handle = (_, res) => void res.writeHead(status, { "content-type": "application/json", ...headers }).end(typeof body === "string" ? body : JSON.stringify(body)));

  answer(429, { error: "Too many likes at once. Try again in a minute." }, { "retry-after": "42" });
  const slow = await h.like("news");
  assert.deepEqual([slow.status, slow.json, slow.headers["retry-after"]], [429, { code: "gallery too often", retryAfter: 42 }, "42"]);
  answer(400, { error: "The request is not as the gallery takes it." });
  assert.deepEqual([(await h.report("news", "reads-too-much")).status, (await h.report("news", "reads-too-much")).json], [400, { code: "gallery error", status: 400 }]);

  h.g.handle = (req, res) => {
    const sent = String(h.g.seen.at(-1)!.headers.authorization);
    res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: `No such widget for ${sent.slice(7)}` }));
  };
  const quoted = await h.like("news");
  assert.equal(quoted.status, 404);
  assert.deepEqual(quoted.json, { code: "gallery no widget" });

  for (const [status, body, coded] of [
    [503, { error: "The gallery is resting." }, { code: "gallery error", status: 503 }],
    [500, "<html>oops</html>", { code: "gallery error", status: 500 }],
    [405, { error: "No." }, { code: "gallery error", status: 405 }],
    [200, { widget: "weather", liked: true, count: 1 }, { code: "gallery error" }],
    [200, { widget: "news", liked: true, count: -1 }, { code: "gallery error" }],
    [200, "not json", { code: "gallery error" }],
  ] as const) {
    answer(status, body);
    const got = await h.like("news");
    assert.deepEqual([got.status, got.json], [502, coded], `${status} ${JSON.stringify(body)}`);
  }

  const elsewhere: string[] = [];
  const { cert, key } = makeCertificate([]);
  const other = https.createServer({ cert, key }, (req, res) => (elsewhere.push(String(req.headers.authorization)), res.end("{}")));
  await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => (other.closeAllConnections(), other.close(() => resolve()))));
  for (const location of [`https://127.0.0.1:${(other.address() as { port: number }).port}/`, "/gallery/api/likes/news"]) {
    h.g.handle = (_, res) => void res.writeHead(307, { location }).end();
    const moved = await h.like("news");
    assert.deepEqual([moved.status, moved.json], [502, { code: "gallery unreachable" }]);
  }
  assert.deepEqual(elsewhere, []);
});

test("a 401 from the gallery: a fresh JWT once and one more try; a session the account service no longer knows signs the host out", async (t) => {
  const h = await likesHost(t);
  await h.signIn();
  assert.equal((await h.like("news")).status, 200);
  const first = h.jwtsSent().at(-1)!;
  h.g.refused.add(first);
  const again = await h.like("weather");
  assert.equal(again.status, 200, again.text);
  assert.equal(h.jwtsFetched(), 2, "one fresh JWT");
  const [refused, fresh] = h.jwtsSent().slice(-2);
  assert.equal(refused, first);
  assert.notEqual(fresh, first);
  assert.deepEqual((await h.read()).json.mine, ["news", "weather"], "mine with the fresh one, no new JWT");
  assert.equal(h.jwtsFetched(), 2);

  const tries = h.api().length;
  h.g.handle = (_, res) => void res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "Not you." }));
  const twice = await h.like("news", false);
  assert.deepEqual([twice.status, twice.json], [502, { code: "gallery error", status: 401 }]);
  assert.equal(h.api().length, tries + 2);
  assert.equal(h.jwtsFetched(), 3);
  h.g.handle = undefined;

  h.s.endSessions();
  h.g.refused.add(h.jwtsSent().at(-1)!);
  const gone = await h.like("news");
  assert.equal(gone.status, 409, gone.text);
  assert.deepEqual(gone.json, { code: "gallery needs sign-in again" });
  const account = (await h.call("GET", "/supervisor/account")).json;
  assert.equal(account.state, "signed out");
  assert.deepEqual(account.reason, { code: "account gone" });
  assert.deepEqual((await h.read()).json, { likes: { news: 1, weather: 1 }, mine: null, problem: null });
});

test("the gallery out of reach: the counts as last kept, or none, and a sentence why; and mine null with the sentence when only it fails", async (t) => {
  const h = await likesHost(t, { timeoutMs: 400, maxBytes: 4096 });
  const read = async () => (await h.read()).json;
  h.g.handle = (_, res) => void res.socket?.destroy();
  assert.deepEqual(await read(), { likes: {}, mine: null, problem: { code: "gallery unreachable" } });
  h.g.handle = undefined;
  h.g.likes.set("news", new Set(["someone"]));
  assert.deepEqual(await read(), { likes: { news: 1 }, mine: null, problem: null });

  h.clock.now += MINUTE;
  for (const [handle, problem] of [
    [(_: unknown, res: any) => void res.socket?.destroy(), { code: "gallery unreachable" }],
    [() => {}, { code: "gallery unreachable" }],
    [(_: unknown, res: any) => void res.writeHead(200).end(JSON.stringify({ likes: { news: 1 }, pad: "x".repeat(5000) })), { code: "gallery unreachable" }],
    [(_: unknown, res: any) => void res.writeHead(302, { location: "/gallery/api/likes?again" }).end(), { code: "gallery unreachable" }],
    [(_: unknown, res: any) => void res.writeHead(200).end(JSON.stringify({ likes: { News: 1 } })), { code: "gallery error" }],
    [(_: unknown, res: any) => void res.writeHead(200).end(JSON.stringify({ likes: { news: 0 } })), { code: "gallery error" }],
    [(_: unknown, res: any) => void res.writeHead(503).end(JSON.stringify({ error: "Resting." })), { code: "gallery error", status: 503 }],
  ] as const) {
    h.g.handle = handle as any;
    assert.deepEqual(await read(), { likes: { news: 1 }, mine: null, problem }, JSON.stringify(problem));
  }
  assert.match(h.log(), /The likes were not fetched from the gallery: The gallery could not be reached\./);

  h.g.handle = undefined;
  await h.signIn();
  h.g.handle = (req, res) => (req.path === "/gallery/api/likes/mine" ? void res.writeHead(503).end() : void res.writeHead(200).end(JSON.stringify({ likes: { news: 1 } })));
  assert.deepEqual(await read(), { likes: { news: 1 }, mine: null, problem: { code: "gallery error", status: 503 } });
});

test("the routes refuse an unknown device, a wrong method or route, and are 423 while the host is locked", async (t) => {
  const h = await likesHost(t);
  const stranger = { device: "nobody", privateKey: newKey().privateKey };
  assert.equal((await h.read(stranger)).status, 401);
  assert.equal((await h.like("news", true, stranger)).status, 401);
  assert.equal((await h.report("news", "reads-too-much", stranger)).status, 401);
  assert.equal(h.api().length, 0, "nothing reached the gallery service");
  assert.equal((await h.call("POST", "/supervisor/gallery/likes", {})).status, 405);
  assert.equal((await h.call("GET", "/supervisor/gallery/like")).status, 405);
  assert.equal((await h.call("GET", "/supervisor/gallery/likes?fresh=1")).status, 400);
  assert.equal((await h.call("POST", "/supervisor/gallery/share", {})).status, 404);

  await h.signIn();
  await h.encryptOn(UNLOCK);
  await h.restart();
  for (const answer of [await h.read(), await h.like("news"), await h.report("news", "reads-too-much")]) assert.equal(answer.status, 423);
  assert.equal(h.api().length, 0);
});
