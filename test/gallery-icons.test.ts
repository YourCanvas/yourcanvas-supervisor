import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import path from "node:path";
import { test } from "node:test";
import { ICON_FOLDER, KEPT_INDEX } from "../src/gallery.ts";
import { GALLERY_TEST_KEYS, INDEX, signIndex, standInGallery, type Handler } from "./stand-ins/gallery.ts";
import { until } from "./support/home.ts";
import { heldPauses } from "./support/pauses.ts";
import { host } from "./support/host.ts";

const MINUTE = 60_000;
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const PNG = Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), Buffer.alloc(200, 1)]);
const ICO = Buffer.concat([Buffer.from([0, 0, 1, 0, 1, 0]), Buffer.alloc(100, 2)]);
const GIF = Buffer.concat([Buffer.from("GIF89a"), Buffer.alloc(50, 3)]);

let serial = 4;
function listWith(icons: Record<string, Buffer>): Buffer {
  const index = JSON.parse(INDEX.toString());
  index.serial = ++serial;
  for (const source of index.sources) if (icons[source.id]) source.icon = sha(icons[source.id]!);
  return Buffer.from(JSON.stringify(index));
}

async function iconHost(t: test.TestContext, icons: Record<string, Buffer> = { weather: PNG, "air-quality": ICO }) {
  const gallery = { list: listWith(icons), icons: { ...icons } as Record<string, Buffer>, icon: undefined as Handler | undefined };
  const g = await standInGallery(t, (req, res) => {
    if (req.path === "/gallery/index.json") return void res.writeHead(200).end(gallery.list);
    const id = /^\/gallery\/source-icons\/([^/]+)$/.exec(req.path)?.[1];
    if (id && gallery.icon) return gallery.icon(req, res);
    if (id && gallery.icons[id]) return void res.writeHead(200, { "content-type": "application/octet-stream" }).end(gallery.icons[id]);
    res.writeHead(404).end();
  });
  g.indexSignature = signIndex(gallery.list);
  const clock = { now: Date.parse("2026-11-28T12:00:00.000Z") };
  const pauses = heldPauses();
  const h = await host(t, {
    configure: (c) => (c.connectionEngine.gallery = g.address),
    options: { gallery: { ca: g.cert, index: { keys: GALLERY_TEST_KEYS, now: () => clock.now, timeoutMs: 1_000, wait: pauses.wait } } },
  });
  const phone = await h.device("phone");
  await h.signed(phone, "GET", "/supervisor/gallery/index");
  const icon = (id: string, v = gallery.icons[id] ? sha(gallery.icons[id]!) : "0".repeat(64), o: { method?: string; target?: string } = {}) =>
    h.request(o.target ?? `/supervisor/gallery/icon/${id}?v=${v}`, { method: o.method });
  const folder = path.join(h.home, ICON_FOLDER);
  const kept = () => (existsSync(folder) ? readdirSync(folder).sort() : []);
  const ask = async () => {
    const before = g.asked("index.json");
    clock.now += 2 * MINUTE;
    await pauses.cycle();
    assert.ok(g.asked("index.json") > before, "the gallery was asked");
    return h.signed(phone, "GET", "/supervisor/gallery/index");
  };
  const newList = async (icons: Record<string, Buffer>) => {
    gallery.list = listWith(icons);
    g.indexSignature = signIndex(gallery.list);
    gallery.icons = { ...icons };
    assert.equal((await ask()).json.problem, null);
  };
  return { ...h, g, gallery, clock, phone, icon, folder, kept, newList, ask };
}

test("an icon the list names: its bytes, its type by its bytes, nosniff, a long immutable cache, nothing else; fetched once and kept by its hash", async (t) => {
  const h = await iconHost(t);
  const answer = await h.icon("weather");
  assert.equal(answer.status, 200, answer.text);
  assert.deepEqual(answer.bytes, PNG);
  assert.deepEqual(
    Object.fromEntries(Object.entries(answer.headers).filter(([name]) => !["date", "connection", "keep-alive"].includes(name))),
    { "content-type": "image/png", "content-length": String(PNG.length), "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "content-security-policy": "default-src 'none'; frame-ancestors 'none'; sandbox", "cache-control": "public, max-age=31536000, immutable" },
  );
  const ico = await h.icon("air-quality");
  assert.deepEqual([ico.status, ico.headers["content-type"]], [200, "image/x-icon"]);
  assert.deepEqual(ico.bytes, ICO);

  assert.equal(h.g.asked("source-icons/weather"), 1);
  const [asked] = h.g.seen.filter((s) => s.path === "/gallery/source-icons/weather");
  assert.deepEqual(Object.keys(asked!.headers).sort(), ["accept", "connection", "host", "user-agent"], "nothing of the person");
  assert.deepEqual(h.kept(), [sha(ICO), sha(PNG)].sort());
  assert.deepEqual(readFileSync(path.join(h.folder, sha(PNG))), PNG);

  assert.deepEqual((await h.icon("weather")).bytes, PNG);
  await h.restart();
  await until(h.running);
  assert.deepEqual((await h.icon("weather")).bytes, PNG, "from the home after a restart");
  assert.equal(h.g.asked("source-icons/weather"), 1, "never fetched again while kept");
});

test("not in the list, no icon, another hash, another question, another method, a path in the id: no answer, nothing fetched", async (t) => {
  const h = await iconHost(t);
  writeFileSync(path.join(h.home, "outside.png"), PNG);
  const v = sha(PNG);
  const cases: Array<[string, number, { method?: string; target?: string }]> = [
    ["unknown", 404, {}],
    ["gmail", 404, {}],
    ["weather", 404, { target: `/supervisor/gallery/icon/weather?v=${sha(ICO)}` }],
    ["weather", 400, { target: "/supervisor/gallery/icon/weather" }],
    ["weather", 400, { target: `/supervisor/gallery/icon/weather?v=${v}&x=1` }],
    ["weather", 400, { target: `/supervisor/gallery/icon/weather?w=${v}` }],
    ["weather", 405, { method: "POST" }],
    ["weather", 405, { method: "HEAD" }],
    ["..", 404, { target: `/supervisor/gallery/icon/%2e%2e%2F${KEPT_INDEX}?v=${v}` }],
    ["..", 404, { target: `/supervisor/gallery/icon/..%2Foutside.png?v=${v}` }],
    ["..", 404, { target: `/supervisor/gallery/icon/${v}?v=${v}` }],
    ["%", 400, { target: `/supervisor/gallery/icon/%E0%A4%A?v=${v}` }],
    ["", 404, { target: `/supervisor/gallery/icon/?v=${v}` }],
    ["__proto__", 404, {}],
  ];
  for (const [id, status, o] of cases) {
    const answer = await h.icon(id, v, o);
    assert.equal(answer.status, status, `${id} ${JSON.stringify(o)}: ${answer.text}`);
    assert.equal(answer.headers["content-type"], "application/json", id);
  }
  assert.equal(h.g.seen.filter((s) => s.path.startsWith("/gallery/source-icons/")).length, 0, "none of these fetched");
  assert.deepEqual(h.kept(), []);

  assert.equal((await h.request("/supervisor/gallery/icon")).status, 404);
  assert.equal((await h.request(`/supervisor/gallery/icon/weather?v=${v}`, { headers: { host: "elsewhere.example" } })).status, 421);
});

test("a gallery that gives something else: 502, not kept, the page shows its letter; not asked again within a minute", async (t) => {
  const h = await iconHost(t);
  const big = Buffer.concat([PNG, Buffer.alloc(64 * 1024)]);
  const html = Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>");
  const cases: Array<[string, Handler]> = [
    ["another picture", (_, res) => void res.writeHead(200).end(GIF)],
    ["too big, said", (_, res) => void res.writeHead(200, { "content-length": String(big.length) }).end(big)],
    ["too big, not said", (_, res) => (res.writeHead(200), res.write(big.subarray(0, 60_000)), res.end(big.subarray(60_000)))],
    ["a drawing", (_, res) => void res.writeHead(200).end(html)],
    ["an error", (_, res) => void res.writeHead(500).end("oops")],
    ["elsewhere", (_, res) => void res.writeHead(302, { location: "https://localhost:1/source-icons/weather" }).end()],
    ["unreachable", (_, res) => void res.socket?.destroy()],
    ["too slow", (_, res) => void res.writeHead(200).write(PNG.subarray(0, 10))],
  ];
  for (const [what, handle] of cases) {
    h.gallery.icon = handle;
    h.clock.now += 2 * MINUTE;
    const before = h.g.asked("source-icons/weather");
    const answer = await h.icon("weather");
    assert.equal(answer.status, 502, what);
    assert.equal(answer.headers["cache-control"], "no-store", what);
    assert.equal(h.g.asked("source-icons/weather"), before + 1, what);
    assert.deepEqual(h.kept(), [], what);
    assert.equal((await h.icon("weather")).status, 502, `${what}, again`);
    assert.equal(h.g.asked("source-icons/weather"), before + 1, `${what}: not asked again within a minute`);
  }
  assert.match(h.log(), /The icon of weather was not taken from https:\/\/127\.0\.0\.1:\d+\/gallery\/: /);
  h.gallery.icon = (req, res) => {
    if (req.path === "/gallery/source-icons/weather") return void res.writeHead(307, { location: "/gallery/source-icons/weather-moved" }).end();
    res.writeHead(200).end(PNG);
  };
  h.clock.now += 2 * MINUTE;
  const back = await h.icon("weather");
  assert.equal(back.status, 200);
  assert.deepEqual(h.kept(), [sha(PNG)]);
});

test("asks at the same time share one fetch; a kept file that no longer matches its hash is fetched anew", async (t) => {
  const h = await iconHost(t);
  const waiting: ServerResponse[] = [];
  h.gallery.icon = (_, res) => void waiting.push(res);
  const asks = Promise.all([h.icon("weather"), h.icon("weather"), h.icon("weather")]);
  await until(() => waiting.length === 1);
  waiting[0]!.writeHead(200).end(PNG);
  assert.deepEqual((await asks).map((a) => a.status), [200, 200, 200]);
  assert.equal(h.g.asked("source-icons/weather"), 1);

  h.gallery.icon = undefined;
  writeFileSync(path.join(h.folder, sha(PNG)), GIF);
  assert.deepEqual((await h.icon("weather")).bytes, PNG);
  assert.equal(h.g.asked("source-icons/weather"), 2);
  assert.deepEqual(readFileSync(path.join(h.folder, sha(PNG))), PNG);
});

test("a new list: an icon that changed is fetched under its new hash; files of hashes the list no longer names are removed", async (t) => {
  const h = await iconHost(t);
  await h.icon("weather");
  await h.icon("air-quality");
  writeFileSync(path.join(h.folder, "left-over"), "x");
  assert.deepEqual(h.kept(), [sha(ICO), sha(PNG), "left-over"].sort());

  await h.newList({ weather: GIF });
  assert.deepEqual(h.kept(), [], "neither old hash is named any more");
  assert.equal((await h.icon("weather", sha(PNG))).status, 404, "the old address answers no more");
  assert.equal((await h.icon("air-quality", sha(ICO))).status, 404, "its icon went");
  const changed = await h.icon("weather");
  assert.deepEqual([changed.status, changed.headers["content-type"]], [200, "image/gif"]);
  assert.deepEqual(h.kept(), [sha(GIF)]);
});

test("the list's form: an icon that is not a sha256 in hex refuses the list; 423 while the host is locked", async (t) => {
  const h = await iconHost(t);
  for (const icon of ["ABC", "0".repeat(63), "G".repeat(64), "A".repeat(64), 7, null, { sha256: sha(PNG) }]) {
    const index = JSON.parse(INDEX.toString());
    index.sources[0].icon = icon;
    index.serial = 100;
    h.gallery.list = Buffer.from(JSON.stringify(index));
    h.g.indexSignature = signIndex(h.gallery.list);
    const answer = await h.ask();
    assert.deepEqual(answer.json.problem, { code: "gallery error" }, JSON.stringify(icon));
  }
  assert.equal((await h.icon("weather")).status, 200, "the list kept from before still names it");

  await h.encryptOn("correct horse battery");
  await h.restart();
  assert.equal((await h.icon("weather")).status, 423);
});
