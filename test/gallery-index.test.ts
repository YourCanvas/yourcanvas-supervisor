import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { gunzipSync, gzipSync } from "node:zlib";
import { publicKeyOf, signBundle } from "@yourcanvas/protocol/bundle";
import path from "node:path";
import { test } from "node:test";
import { galleryIndex, KEPT_INDEX, KEPT_INDEX_ETAG, KEPT_INDEX_FLOORS, KEPT_INDEX_SIGNATURE } from "../src/gallery.ts";
import { newKey, signatureHeaders, type DeviceKey } from "../src/signing.ts";
import { GALLERY_TEST_KEY, GALLERY_TEST_KEYS, INDEX, INDEX_SIGNATURE, signIndex, standInGallery, type Handler } from "./stand-ins/gallery.ts";
import { commandsReached, until } from "./support/home.ts";
import { heldPauses } from "./support/pauses.ts";
import { host } from "./support/host.ts";

const ROUTE = "/supervisor/gallery/index";
const MINUTE = 60_000;
const FIRST = Date.parse("2026-11-26T20:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

async function galleryHost(t: test.TestContext, index: { timeoutMs?: number; maxBytes?: number } = {}, handle?: Handler) {
  const g = await standInGallery(t, handle);
  const clock = { now: FIRST };
  const pauses = heldPauses();
  const h = await host(t, {
    configure: (c) => (c.connectionEngine.gallery = g.address),
    options: { gallery: { ca: g.cert, index: { keys: GALLERY_TEST_KEYS, ...index, now: () => clock.now, wait: pauses.wait } } },
  });
  const phone = await h.device("phone");
  const read = async (o: { etag?: string; key?: DeviceKey; target?: string; method?: string; encodings?: string } = {}) => {
    const target = o.target ?? ROUTE;
    const method = o.method ?? "GET";
    return h.request(target, { method, headers: { ...(await signatureHeaders(o.key ?? phone, method, target, "")), ...(o.etag ? { "if-none-match": o.etag } : {}), ...(o.encodings ? { "accept-encoding": o.encodings } : {}) } });
  };
  const kept = path.join(h.home, KEPT_INDEX);
  const ask = async () => {
    const before = g.asked("index.json");
    clock.now += 2 * MINUTE;
    await pauses.cycle();
    assert.ok(g.asked("index.json") > before, "the gallery was asked");
  };
  return { ...h, g, clock, phone, read, kept, ask, pauses };
}

test("a good list: as the gallery gave it, with when it was fetched, kept in the home; nothing of the person in the request", async (t) => {
  const h = await galleryHost(t);
  const answer = await h.read();
  assert.equal(answer.status, 200, answer.text);
  assert.deepEqual(answer.json, { fetchedAt: iso(FIRST), problem: null, index: JSON.parse(INDEX.toString()) });
  assert.ok(answer.text.includes(INDEX.toString()), "the list's own bytes, as they came");
  assert.equal(answer.headers["content-type"], "application/json");
  assert.equal(answer.headers["cache-control"], "private, no-cache");
  assert.match(String(answer.headers.etag), /^"[A-Za-z0-9_-]{43}"$/);

  assert.equal(h.g.asked("index.json"), 1, "fetched once, at the start");
  const [asked] = h.g.seen;
  assert.equal(asked.method, "GET");
  assert.deepEqual(Object.keys(asked.headers).sort(), ["accept", "accept-encoding", "connection", "host", "user-agent"]);
  assert.equal(asked.headers["accept-encoding"], "gzip", "as gzip: an eighth of the bytes");
  assert.equal(asked.headers["user-agent"], "yourcanvas-supervisor");

  assert.deepEqual(readFileSync(h.kept), INDEX, "kept as it came");
  assert.equal(statSync(h.kept).mode & 0o777, 0o600);
  assert.match(h.log(), /The list of widgets was fetched from the gallery: 5 widgets\./);
});

test("unchanged: a device's conditional read is 304 without a body; the supervisor asks the gallery with the kept list's tag, and an unchanged list (304) changes nothing", async (t) => {
  const h = await galleryHost(t);
  const first = await h.read();
  const etag = String(first.headers.etag);
  const again = await h.read({ etag });
  assert.deepEqual([again.status, again.text, again.headers.etag, again.headers["cache-control"]], [304, "", etag, "private, no-cache"]);
  assert.equal((await h.read({ etag: `W/"other", ${etag}` })).status, 304, "one of a list of tags, a weak one too");
  assert.equal((await h.read({ etag: '"other"' })).status, 200);
  const tag = readFileSync(path.join(h.home, KEPT_INDEX_ETAG), "utf8");
  assert.match(tag, /^"[0-9a-f]{16}"$/, "the gallery's tag kept beside the list");

  await h.ask();
  const asked = h.g.seen.filter((s) => s.path === "/gallery/index.json").at(-1)!;
  assert.deepEqual([asked.headers["if-none-match"], asked.headers["accept-encoding"]], [tag, "gzip"]);
  assert.equal((await h.read({ etag })).status, 304, "unchanged: the same answer, when it was fetched too");
  assert.equal(h.g.asked("index.json"), 2);
  assert.equal(h.g.asked("index.sig"), 1, "no signature asked for an unchanged list");
  assert.equal(h.log().match(/The list of widgets was fetched/g)?.length, 1, "nothing in the log every five minutes");
  h.g.indexSignature = undefined;
  await h.ask();
  assert.equal((await h.read({ etag })).status, 304, "no problem said");
});

test("gzipped for a device that takes it: the same answer in fewer bytes, with its own tag; plain for one that does not (C-DISC)", async (t) => {
  const h = await galleryHost(t);
  const plain = await h.read();
  assert.equal(plain.headers["content-encoding"], undefined);
  for (const encodings of ["gzip, deflate, br", "br;q=1.0, gzip;q=0.8, *;q=0.1"]) {
    const zipped = await h.read({ encodings });
    assert.equal(zipped.status, 200);
    assert.equal(zipped.headers["content-encoding"], "gzip", encodings);
    assert.match(String(zipped.headers.vary), /accept-encoding/i, "a cache keeps the two apart");
    assert.equal(zipped.headers.etag, String(plain.headers.etag).replace(/"$/, '-gzip"'), "other bytes, a tag of their own");
    assert.equal(Number(zipped.headers["content-length"]), zipped.bytes.length);
    assert.deepEqual(gunzipSync(zipped.bytes), plain.bytes);
    assert.equal((await h.read({ encodings, etag: String(zipped.headers.etag) })).status, 304);
    assert.equal((await h.read({ encodings, etag: String(plain.headers.etag) })).status, 200, "the plain tag does not stand for the gzipped bytes");
    assert.equal((await h.read({ etag: String(zipped.headers.etag) })).status, 200, "nor the other way round");
  }
  for (const encodings of ["identity", "gzip;q=0, br", "deflate"]) assert.equal((await h.read({ encodings })).headers["content-encoding"], undefined, encodings);
});

test("the gallery unreachable with a kept list: the kept one, when it was fetched, and that the refresh failed; also after a restart", async (t) => {
  const h = await galleryHost(t);
  await h.read();
  h.g.handle = (_, res) => void res.socket?.destroy();
  await h.ask();
  const answer = await h.read();
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.json, { fetchedAt: iso(FIRST), problem: { code: "gallery unreachable" }, index: JSON.parse(INDEX.toString()) });
  assert.match(h.log(), new RegExp(`The list of widgets was not taken from ${h.g.address.replace(/[.]/g, "\\.")}: The gallery could not be reached\\.`));

  await h.restart();
  await until(h.running);
  await until(() => h.g.asked("index.json") === 3);
  const kept = await h.read();
  assert.deepEqual(kept.json, { fetchedAt: iso(FIRST), problem: { code: "gallery unreachable" }, index: JSON.parse(INDEX.toString()) }, "the kept one, from the home");
  assert.deepEqual(readFileSync(h.kept), INDEX);
});

test("the gallery unreachable with none kept: no list, and why", async (t) => {
  // A host's firewall may drop the connection to the closed port instead of refusing it.
  const h = await host(t, { options: { gallery: { index: { timeoutMs: 1_000 } } } });
  const phone = await h.device("phone");
  const answer = await h.signed(phone, "GET", ROUTE);
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.json, { fetchedAt: null, problem: { code: "gallery unreachable" }, index: null });
  assert.equal(existsSync(path.join(h.home, KEPT_INDEX)), false);
});

test("too big, too slow, not JSON, not a list's form, an error, a redirect elsewhere: each changes nothing, says why, and is in the log", async (t) => {
  const h = await galleryHost(t, { maxBytes: INDEX.length + 100, timeoutMs: 500 });
  const good = await h.read();
  const signedList = (body: string | Buffer): Handler => {
    h.g.indexSignature = signIndex(Buffer.from(body));
    return (_, res) => void res.writeHead(200).end(body);
  };
  const cases: Array<[string, Handler | (() => Handler), [string, object]]> = [
    ["too big, said", (_, res) => void res.writeHead(200, { "content-length": String(INDEX.length + 200) }).end(Buffer.alloc(INDEX.length + 200, 32)), ["The gallery's answer was larger than allowed.", { code: "gallery unreachable" }]],
    ["too big, not said", (_, res) => (res.writeHead(200), res.write(Buffer.alloc(INDEX.length, 32)), res.end(Buffer.alloc(200, 32))), ["The gallery's answer was larger than allowed.", { code: "gallery unreachable" }]],
    ["too slow", (_, res) => void res.writeHead(200).write("{"), ["The gallery did not answer in time.", { code: "gallery unreachable" }]],
    ["not JSON", () => signedList("<html>Not here</html>"), ["The gallery's list of widgets is not JSON.", { code: "gallery error" }]],
    ["not UTF-8", () => signedList(Buffer.from([0x22, 0xff, 0x22])), ["The gallery's list of widgets is not JSON.", { code: "gallery error" }]],
    ["an array", () => signedList("[]"), ["The gallery's list of widgets does not have the form of one.", { code: "gallery error" }]],
    ["no widgets", () => signedList('{"format":2,"serial":5,"widgets":{},"sources":[]}'), ["The gallery's list of widgets does not have the form of one.", { code: "gallery error" }]],
    ["a widget a bare file", () => signedList('{"format":2,"serial":5,"widgets":[{"id":"inbox","format":4}],"sources":[]}'), ["The gallery's list of widgets does not have the form of one.", { code: "gallery error" }]],
    ["a widget without files", () => signedList('{"format":2,"serial":5,"widgets":[{"id":"inbox","files":[]}],"sources":[]}'), ["The gallery's list of widgets does not have the form of one.", { code: "gallery error" }]],
    ["a widget without an id", () => signedList('{"format":2,"serial":5,"widgets":[{"files":[{}]}],"sources":[]}'), ["The gallery's list of widgets does not have the form of one.", { code: "gallery error" }]],
    ["no serial", () => signedList('{"format":2,"widgets":[],"sources":[]}'), ["The gallery's list of widgets does not have the form of one.", { code: "gallery error" }]],
    ["the first format", () => signedList('{"format":1,"serial":5,"widgets":[],"sources":[]}'), ["The gallery's list of widgets is of a format your home does not know.", { code: "gallery format unknown" }]],
    ["a later format", () => signedList('{"format":3,"serial":5,"widgets":[],"sources":[]}'), ["The gallery's list of widgets is of a format your home does not know.", { code: "gallery format unknown" }]],
    ["too big once unpacked", (_, res) => void res.writeHead(200, { "content-encoding": "gzip" }).end(gzipSync(Buffer.alloc(INDEX.length + 200, 32))), ["The gallery's answer was larger than allowed.", { code: "gallery unreachable" }]],
    ["gzip that does not unpack", (_, res) => void res.writeHead(200, { "content-encoding": "gzip" }).end("not gzip"), ["The gallery could not be reached.", { code: "gallery unreachable" }]],
    ["an encoding not asked for", (_, res) => void res.writeHead(200, { "content-encoding": "br" }).end(INDEX), ["The gallery could not be reached.", { code: "gallery unreachable" }]],
    ["an error", (_, res) => void res.writeHead(500).end("oops"), ["The gallery answered with an error (500).", { code: "gallery error", status: 500 }]],
    ["an error that goes on", (_, res) => void res.writeHead(503).write("Busy"), ["The gallery answered with an error (503).", { code: "gallery error", status: 503 }]],
    ["an error larger than a list", (_, res) => void res.writeHead(404).end(Buffer.alloc(INDEX.length + 200, 32)), ["The gallery answered with an error (404).", { code: "gallery error", status: 404 }]],
    ["elsewhere", (_, res) => void res.writeHead(302, { location: "https://localhost:1/index.json" }).end(), ["The gallery sent the list of widgets to another address; it was not followed.", { code: "gallery unreachable" }]],
    ["plain http", (_, res) => void res.writeHead(301, { location: `http://127.0.0.1:${h.g.port}/gallery/index.json` }).end(), ["The gallery sent the list of widgets to another address; it was not followed.", { code: "gallery unreachable" }]],
  ];
  for (const [what, handle, [why, problem]] of cases) {
    h.g.indexSignature = INDEX_SIGNATURE;
    h.g.handle = handle.length === 0 ? (handle as () => Handler)() : (handle as Handler);
    const started = Date.now();
    await h.ask();
    const answer = await h.read();
    assert.ok(Date.now() - started < 5_000, `${what} ends soon`);
    assert.deepEqual(answer.json, { fetchedAt: iso(FIRST), problem, index: JSON.parse(INDEX.toString()) }, what);
    assert.ok(h.log().includes(`The list of widgets was not taken from ${h.g.address}: ${why}`), what);
    assert.deepEqual(readFileSync(h.kept), INDEX, what);
  }
  h.g.indexSignature = INDEX_SIGNATURE;
  h.g.handle = (req, res) => {
    if (req.path === "/gallery/index.json") return void res.writeHead(307, { location: "/moved/index.json" }).end();
    res.writeHead(200).end(INDEX);
  };
  await h.ask();
  const back = await h.read({ etag: String(good.headers.etag) });
  assert.deepEqual([back.status, back.json.problem, back.json.fetchedAt], [200, null, iso(h.clock.now)]);
});

test("not the gallery's, or older: a list without a signature, signed by another key, of a lower serial, or of the kept serial with other bytes changes nothing; a higher one is taken", async (t) => {
  const h = await galleryHost(t);
  await h.read();
  const index = (serial: number, more: object = {}) => Buffer.from(JSON.stringify({ ...JSON.parse(INDEX.toString()), serial, ...more }));
  const stranger = generateKeyPairSync("ed25519").privateKey;
  const cases: Array<[string, Buffer, Buffer | undefined, string]> = [
    ["no signature", index(5), undefined, "The gallery answered with an error (404)."],
    ["another key", index(5), signBundle(index(5), stranger), "The gallery's list of widgets is not signed by a key your home trusts."],
    ["another list's signature", index(5), INDEX_SIGNATURE, "The gallery's list of widgets is not signed by a key your home trusts."],
    ["a lower serial", index(3), signIndex(index(3)), "The gallery's list of widgets has the serial 3, lower than the one kept, 4."],
    ["the kept serial, other bytes", index(4, { widgets: [] }), signIndex(index(4, { widgets: [] })), "The gallery's list of widgets has the serial of the one kept, 4, with other contents."],
  ];
  for (const [what, body, signature, why] of cases) {
    h.g.handle = (req, res) => void res.writeHead(200).end(body);
    h.g.indexSignature = signature;
    await h.ask();
    const answer = await h.read();
    assert.deepEqual([answer.json.fetchedAt, answer.json.index], [iso(FIRST), JSON.parse(INDEX.toString())], what);
    assert.ok(answer.json.problem, what);
    assert.ok(h.log().includes(`The list of widgets was not taken from ${h.g.address}: ${why}`), `${what}:\n${h.log()}`);
    assert.deepEqual(readFileSync(h.kept), INDEX, what);
  }
  h.g.handle = (req, res) => void res.writeHead(200).end(index(5));
  h.g.indexSignature = signIndex(index(5));
  await h.ask();
  const taken = await h.read();
  assert.deepEqual([taken.json.problem, taken.json.index.serial], [null, 5]);
  assert.deepEqual(readFileSync(h.kept), index(5));
  assert.deepEqual(readFileSync(path.join(h.home, KEPT_INDEX_SIGNATURE)), signIndex(index(5)), "its signature kept beside it");
});

test("a kept list is checked again at the start: one whose key is no longer trusted, or whose signature does not hold, is not used", async (t) => {
  const home = mkdtempSync(path.join(tmpdir(), "yct-gallery-index-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(path.join(home, KEPT_INDEX), INDEX);
  writeFileSync(path.join(home, KEPT_INDEX_SIGNATURE), INDEX_SIGNATURE);
  const lines: string[] = [];
  const kept = async (keys: readonly string[]) => {
    const index = galleryIndex({ address: "https://127.0.0.1:1/gallery/", home, log: (l) => lines.push(l), keys, timeoutMs: 200 });
    t.after(() => index.stop());
    return JSON.parse((await index.answer()).body.toString()).index;
  };
  assert.deepEqual(await kept(GALLERY_TEST_KEYS), JSON.parse(INDEX.toString()));
  assert.equal(await kept([publicKeyOf(generateKeyPairSync("ed25519").privateKey)]), null, "a key no longer trusted");
  assert.ok(lines.includes("The kept list of widgets is not used: The gallery's list of widgets is not signed by a key your home trusts."), lines.join("\n"));
  writeFileSync(path.join(home, KEPT_INDEX_SIGNATURE), signBundle(Buffer.from("other bytes"), GALLERY_TEST_KEY));
  assert.equal(await kept(GALLERY_TEST_KEYS), null, "a signature of other bytes");
});

test("a stop between keeping the list and its signature: that list is not used, but a lower serial than its own is still refused", async (t) => {
  const g = await standInGallery(t);
  const home = mkdtempSync(path.join(tmpdir(), "yct-gallery-index-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const index = (serial: number) => Buffer.from(JSON.stringify({ ...JSON.parse(INDEX.toString()), serial }));
  writeFileSync(path.join(home, KEPT_INDEX_FLOORS), JSON.stringify({ [GALLERY_TEST_KEYS[0]!]: 6 }));
  writeFileSync(path.join(home, KEPT_INDEX), index(6));
  writeFileSync(path.join(home, KEPT_INDEX_SIGNATURE), signIndex(index(5)));
  const lines: string[] = [];
  const start = () => {
    const kept = galleryIndex({ address: g.address, home, log: (l) => lines.push(l), keys: GALLERY_TEST_KEYS, ca: g.cert });
    t.after(() => kept.stop());
    return kept;
  };
  const first = start();
  assert.equal(JSON.parse((await first.answer()).body.toString()).index, null);
  g.handle = (req, res) => void res.writeHead(200).end(index(5));
  g.indexSignature = signIndex(index(5));
  await first.refresh();
  const answer = JSON.parse((await first.answer()).body.toString());
  assert.deepEqual([answer.index, answer.problem], [null, { code: "gallery error" }]);
  assert.ok(lines.includes(`The list of widgets was not taken from ${g.address}: The gallery's list of widgets has the serial 5, lower than the one kept, 6.`), lines.join("\n"));
  first.stop();
  g.handle = (req, res) => void res.writeHead(200).end(index(6));
  g.indexSignature = signIndex(index(6));
  const second = start();
  await second.refresh();
  const taken = JSON.parse((await second.answer()).body.toString());
  assert.deepEqual([taken.problem, taken.index?.serial], [null, 6]);
  assert.deepEqual(readFileSync(path.join(home, KEPT_INDEX_SIGNATURE)), signIndex(index(6)));
  rmSync(path.join(home, KEPT_INDEX_SIGNATURE));
  mkdirSync(path.join(home, KEPT_INDEX_SIGNATURE, "in-the-way"), { recursive: true });
  g.handle = (req, res) => void res.writeHead(200).end(index(7));
  g.indexSignature = signIndex(index(7));
  await start().refresh();
  assert.equal(JSON.parse(readFileSync(path.join(home, KEPT_INDEX), "utf8")).serial, 7);
});

test("the spare key counts its own serials: after a recovery its first list is taken, and from then on the first key is refused, also after a restart", async (t) => {
  const g = await standInGallery(t);
  const home = mkdtempSync(path.join(tmpdir(), "yct-gallery-index-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const spare = generateKeyPairSync("ed25519").privateKey;
  const keys = [...GALLERY_TEST_KEYS, publicKeyOf(spare)];
  const index = (serial: number) => Buffer.from(JSON.stringify({ ...JSON.parse(INDEX.toString()), serial }));
  const lines: string[] = [];
  const start = () => {
    const kept = galleryIndex({ address: g.address, home, log: (l) => lines.push(l), keys, ca: g.cert });
    t.after(() => kept.stop());
    return kept;
  };
  const serve = (bytes: Buffer, signature: Buffer) => {
    g.handle = (req, res) => void res.writeHead(200).end(bytes);
    g.indexSignature = signature;
  };
  const served = async (kept: ReturnType<typeof start>) => JSON.parse((await kept.answer()).body.toString());
  serve(index(40), signIndex(index(40)));
  const first = start();
  await first.refresh();
  assert.equal((await served(first)).index.serial, 40);
  first.stop();

  serve(index(2), signBundle(index(2), spare));
  const second = start();
  await second.refresh();
  assert.deepEqual([(await served(second)).problem, (await served(second)).index.serial], [null, 2], "the spare key's first list");
  second.stop();

  const third = start();
  serve(index(1), signBundle(index(1), spare));
  await third.refresh();
  assert.ok(lines.includes(`The list of widgets was not taken from ${g.address}: The gallery's list of widgets has the serial 1, lower than the one kept, 2.`), lines.join("\n"));
  third.stop();
  serve(index(41), signIndex(index(41)));
  const fourth = start();
  await fourth.refresh();
  assert.ok(lines.includes(`The list of widgets was not taken from ${g.address}: The gallery's list of widgets is not signed by a key your home trusts.`), "the first key, which may have leaked, is refused after a restart");
  assert.equal((await served(fourth)).index.serial, 2);
});

test("a stop between keeping a serial and its list: the list of that serial is still taken after the restart", async (t) => {
  const g = await standInGallery(t);
  const home = mkdtempSync(path.join(tmpdir(), "yct-gallery-index-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const index = (serial: number) => Buffer.from(JSON.stringify({ ...JSON.parse(INDEX.toString()), serial }));
  writeFileSync(path.join(home, KEPT_INDEX_FLOORS), JSON.stringify({ [GALLERY_TEST_KEYS[0]!]: 6 }));
  writeFileSync(path.join(home, KEPT_INDEX), index(5));
  writeFileSync(path.join(home, KEPT_INDEX_SIGNATURE), signIndex(index(5)));
  g.handle = (req, res) => void res.writeHead(200).end(index(6));
  g.indexSignature = signIndex(index(6));
  const kept = galleryIndex({ address: g.address, home, log: () => {}, keys: GALLERY_TEST_KEYS, ca: g.cert });
  t.after(() => kept.stop());
  await kept.refresh();
  const answer = JSON.parse((await kept.answer()).body.toString());
  assert.deepEqual([answer.problem, answer.index.serial], [null, 6]);
});

test("asked too often: at most one ask a minute; asks meanwhile share the one under way", async (t) => {
  let slow = 0;
  const g = await standInGallery(t, (_, res) => void setTimeout(() => res.writeHead(200).end(INDEX), slow));
  const home = mkdtempSync(path.join(tmpdir(), "yct-gallery-index-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const clock = { now: FIRST };
  const index = galleryIndex({ address: g.address, home, log: () => {}, keys: GALLERY_TEST_KEYS, ca: g.cert, pollMs: 3_600_000, now: () => clock.now });
  t.after(() => index.stop());
  await index.refresh();
  assert.equal(g.asked("index.json"), 1);
  await Promise.all([index.refresh(), index.refresh()]);
  clock.now += 59_000;
  await index.refresh();
  assert.equal(g.asked("index.json"), 1, "less than a minute after the last ask ended");
  clock.now += 2_000;
  slow = 300;
  await Promise.all([index.refresh(), index.refresh(), index.answer()]);
  assert.equal(g.asked("index.json"), 2, "one ask for both");
  g.handle = (_, res) => void res.writeHead(500).end();
  clock.now += 2 * MINUTE;
  await index.refresh();
  await index.refresh();
  assert.equal(g.asked("index.json"), 3);
});

test("once a fetched list is kept, refresh is no longer in flight: a next ask after the reuse window asks the gallery again", async (t) => {
  const g = await standInGallery(t);
  const home = mkdtempSync(path.join(tmpdir(), "yct-gallery-index-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const clock = { now: FIRST };
  let second: Promise<void> | undefined;
  const index = galleryIndex({
    address: g.address, home, log: () => {}, keys: GALLERY_TEST_KEYS, ca: g.cert, pollMs: 3_600_000, now: () => clock.now,
    taken: () => {
      if (second) return;
      clock.now += 2 * MINUTE;
      second = index.refresh();
    },
  });
  t.after(() => index.stop());
  await index.refresh();
  await second;
  assert.equal(g.asked("index.json"), 2, "running was already cleared when the kept list became visible");
});

test("every five minutes by itself, with up to a minute at random, never sooner than a minute after the last", async (t) => {
  const h = await galleryHost(t);
  await h.read();
  assert.equal(h.g.asked("index.json"), 1);
  for (const ms of h.pauses.asked()) assert.ok(ms >= 5 * MINUTE && ms <= 6 * MINUTE, String(ms));
  await h.pauses.cycle();
  assert.equal(h.g.asked("index.json"), 1, "not again within a minute");
  h.clock.now += 2 * MINUTE;
  await h.pauses.cycle();
  assert.equal(h.g.asked("index.json"), 2);
  for (const ms of h.pauses.asked()) assert.ok(ms >= 5 * MINUTE && ms <= 6 * MINUTE, String(ms));
});

test("the route: a person's device only, GET, no question (a device never makes the supervisor ask the gallery); 423 while the host is locked, which fetches all the same", async (t) => {
  const h = await galleryHost(t);
  assert.equal((await h.read({ key: { device: "nobody", privateKey: newKey().privateKey } })).status, 401);
  assert.equal((await h.request(ROUTE)).status, 401, "unsigned");
  assert.equal((await h.read({ method: "POST" })).status, 405);
  for (const target of ["/supervisor/gallery", "/supervisor/gallery/", "/supervisor/gallery/sources", "/supervisor/gallery/index.json"]) {
    assert.equal((await h.read({ target })).status, 404, target);
  }
  for (const query of ["?fresh=1", "?fresh=yes", "?other=1", "?fresh"]) {
    assert.equal((await h.read({ target: `${ROUTE}${query}` })).status, 400, query);
  }
  assert.equal(h.g.asked("index.json"), 1, "none of these fetched");

  await h.encryptOn("correct horse battery");
  await h.restart();
  await until(() => h.g.asked("index.json") === 2);
  const locked = await h.read();
  assert.equal(locked.status, 423);
  assert.equal(existsSync(`${h.kept}.sealed`), false, "it holds nothing of the person: never sealed");
});

test("the kept list goes to the assistant engine at its start and with each new list, as the gallery gave it, so it checks the widgets at home (V21)", async (t) => {
  const h = await galleryHost(t);
  const taken = () => commandsReached(h.dir).filter((c) => c.command === "gallery.take").map((c) => c.input.index);
  const given = JSON.parse(INDEX.toString());
  await until(() => taken().length >= 1);
  assert.deepEqual(taken().at(-1), { serial: given.serial, widgets: given.widgets }, "the serial and the widgets");

  const index = (serial: number) => Buffer.from(JSON.stringify({ ...given, serial }));
  h.g.handle = (req, res) => void res.writeHead(200).end(index(5));
  h.g.indexSignature = signIndex(index(5));
  const count = taken().length;
  await h.ask();
  await until(() => taken().length === count + 1);
  assert.equal(taken().at(-1).serial, 5);

  h.g.handle = (req, res) => void res.writeHead(200).end(index(3));
  h.g.indexSignature = signIndex(index(3));
  await h.ask();
  assert.equal(taken().length, count + 1);

  await h.restart();
  await until(() => taken().length === count + 2);
  assert.equal(taken().at(-1).serial, 5, "the kept one again at the engine's start");
  assert.ok(!h.log().includes("did not take the list of widgets"), h.log());
});
