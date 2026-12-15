import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { makeCertificate } from "../src/certificate.ts";
import { parseConfiguration } from "../src/configuration.ts";
import { galleryFetcher, type GalleryFetcher } from "../src/gallery.ts";
import { homePaths } from "../src/home.ts";
import { savedLogins } from "../src/logins.ts";
import { startSupervisor } from "../src/supervisor.ts";
import { BUNDLE, SIGNATURE, standInGallery, type Handler } from "./stand-ins/gallery.ts";
import { testConfiguration, testDir, until } from "./support/home.ts";
import { standInMachine } from "./support/stand-in-machine.ts";

const logged: string[] = [];
/** Not a closed port: a host's firewall may drop a connection there instead of refusing it. */
async function refusing(t: TestContext): Promise<string> {
  const server = net.createServer((c) => c.resetAndDestroy());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return `https://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
}

const fetcher = (address: string, cert: string, more: Partial<Parameters<typeof galleryFetcher>[0]> = {}): GalleryFetcher =>
  galleryFetcher({ address, ca: cert, log: (l) => logged.push(l), ...more });

test("the two files are fetched as they are, with nothing of the person in the request", async (t) => {
  const g = await standInGallery(t);
  const got = await fetcher(g.address, g.cert).bundle();
  assert.deepEqual(got, { bundle: BUNDLE, signature: SIGNATURE });
  assert.deepEqual(g.seen.map((s) => `${s.method} ${s.path}`).sort(), ["GET /gallery/sources-bundle.json", "GET /gallery/sources-bundle.sig"]);
  for (const { headers } of g.seen) {
    assert.deepEqual(Object.keys(headers).sort(), ["accept", "connection", "host", "user-agent"]);
    assert.equal(headers["user-agent"], "yourcanvas-supervisor");
  }
});

test("a fetch that fails, is too big, too slow, or is sent to another host gives a sentence and nothing else", async (t) => {
  const cases: Array<[string, Handler, RegExp, Partial<Parameters<typeof galleryFetcher>[0]>?]> = [
    ["an error", (_, res) => void res.writeHead(500).end("oops"), /The gallery answered with an error \(500\)\.$/],
    ["too big, said", (_, res) => void res.writeHead(200, { "content-length": "5000" }).end(Buffer.alloc(5000)), /The gallery's answer was larger than allowed\.$/, { maxBundleBytes: 1000 }],
    ["too big, not said", (_, res) => (res.writeHead(200), res.write(Buffer.alloc(800)), res.end(Buffer.alloc(800))), /The gallery's answer was larger than allowed\.$/, { maxBundleBytes: 1000 }],
    ["too slow", (_, res) => res.writeHead(200).write("{"), /The gallery did not answer in time\.$/, { timeoutMs: 300 }],
    ["elsewhere", (_, res) => void res.writeHead(302, { location: "https://localhost:1/sources-bundle.json" }).end(), /The gallery sent the catalogue to another address; it was not followed\.$/],
    ["plain http", (_, res) => void res.writeHead(301, { location: "http://127.0.0.1/gallery/sources-bundle.json" }).end(), /The gallery sent the catalogue to another address; it was not followed\.$/],
  ];
  for (const [what, handle, why, more] of cases) {
    const g = await standInGallery(t, handle);
    const started = Date.now();
    await assert.rejects(fetcher(g.address, g.cert, more).bundle(), why, what);
    assert.ok(Date.now() - started < 5_000, `${what} ends soon`);
  }
  const closed = await standInGallery(t);
  await assert.rejects(fetcher(`${await refusing(t)}/gallery/`, closed.cert).bundle(), /The gallery could not be reached\.$/);
  const other = await standInGallery(t);
  await assert.rejects(fetcher(other.address, makeCertificate([]).cert).bundle(), /The gallery could not be reached\.$/);
});

test("a redirect on the gallery's own host is followed; a fetch is shared while it runs and reused for a minute", async (t) => {
  const g = await standInGallery(t, (req, res) => {
    if (req.path.startsWith("/gallery/")) return void res.writeHead(307, { location: `/moved/${req.path.slice("/gallery/".length)}` }).end();
    res.writeHead(200).end(req.path.endsWith(".sig") ? SIGNATURE : BUNDLE);
  });
  let now = 0;
  const f = fetcher(g.address, g.cert, { now: () => now });
  const [a, b] = await Promise.all([f.bundle(), f.bundle()]);
  assert.deepEqual([a, b], [{ bundle: BUNDLE, signature: SIGNATURE }, { bundle: BUNDLE, signature: SIGNATURE }]);
  assert.equal(g.seen.length, 4, "two files, each redirected once, fetched once for both asks");
  now = 59_000;
  await f.bundle();
  assert.equal(g.seen.length, 4);
  now = 61_000;
  await f.bundle();
  assert.equal(g.seen.length, 8);
});

test("the gallery's address must be https, without a name and password, a query or a fragment; its default is the product's", () => {
  const minimal = { engineMachine: { kind: "krun" }, assistantEngine: { code: path.resolve(import.meta.dirname, "stand-ins/assistant-engine") } };
  assert.equal(parseConfiguration(minimal, "/h").connectionEngine.gallery, "https://gallery.yourcanvas.ai/");
  assert.equal(parseConfiguration({ ...minimal, connectionEngine: { gallery: "https://example.test/g/" } }, "/h").connectionEngine.gallery, "https://example.test/g/");
  for (const gallery of ["http://example.test/", "https://a:b@example.test/", "https://example.test/?x=1", "https://example.test/#x", "https://example.test/g", "ftp://x/", 7]) {
    assert.throws(() => parseConfiguration({ ...minimal, connectionEngine: { gallery } }, "/h"), /connectionEngine\.gallery must be an https address of a folder/, String(gallery));
  }
});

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

test("the connection engine's ask for the bundle at the host's socket gets the two files, or the gallery's sentence; also while the host is locked", async (t) => {
  const g = await standInGallery(t);
  const dir = testDir(t);
  mkdirSync(path.join(dir, "home"));
  const socket = path.join(dir, "home", "logins.sock");
  let locked = false;
  const logins = savedLogins({ home: path.join(dir, "home"), form: () => (locked ? "locked" : { sealed: false }), log: () => {}, gallery: fetcher(g.address, g.cert) });
  const port = await logins.serve(socket);
  t.after(() => port.close());
  assert.deepEqual(await asksAt(socket, { ask: "bundle" }), { bundle: BUNDLE.toString("base64"), signature: SIGNATURE.toString("base64") });
  locked = true;
  assert.deepEqual(Object.keys(await asksAt(socket, { ask: "bundle" })), ["bundle", "signature"]);
  assert.match((await asksAt(socket, { ask: "saved", account: "a1" })).error, /locked/);

  const failing = savedLogins({ home: path.join(dir, "home"), form: () => ({ sealed: false }), log: () => {}, gallery: fetcher(`${await refusing(t)}/g/`, g.cert) });
  const other = path.join(dir, "home", "other.sock");
  const port2 = await failing.serve(other);
  t.after(() => port2.close());
  assert.deepEqual(await asksAt(other, { ask: "bundle" }), { error: "The gallery could not be reached." });
});

test("the supervisor fetches from the configured address only when the connection engine asks", async (t) => {
  const g = await standInGallery(t);
  const dir = testDir(t);
  const home = path.join(dir, "home");
  const configuration = testConfiguration(dir);
  configuration.connectionEngine.gallery = g.address;
  const supervisor = await startSupervisor({ home, configuration, machine: standInMachine(dir), gallery: { ca: g.cert } });
  t.after(() => supervisor.stop());
  await until(async () => (await supervisor.state()).connectionEngine.state === "running");
  const bundleFiles = () => g.asked("sources-bundle.json") + g.asked("sources-bundle.sig");
  assert.equal(bundleFiles(), 0, "the bundle is not fetched before the engine asks");
  const answer = await asksAt(homePaths(home).logins, { ask: "bundle" });
  assert.deepEqual(answer, { bundle: BUNDLE.toString("base64"), signature: SIGNATURE.toString("base64") });
  assert.equal(bundleFiles(), 2);
});
