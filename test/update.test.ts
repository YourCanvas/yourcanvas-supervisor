import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { makeMap } from "@yourcanvas/protocol/sync";
import type { ServerPackage } from "../src/server-package.ts";
import { currentRelease, fetchRelease, newerRelease, newestFrom, pointCurrent } from "../src/update.ts";
import { setTimeout as sleep } from "node:timers/promises";
import { startSupervisor } from "../src/supervisor.ts";
import { testConfiguration, testDir } from "./support/home.ts";
import { standInMachine } from "./support/stand-in-machine.ts";
import { KEYS, writeSignedList } from "./support/release.ts";

async function serve(t: TestContext, folder: string, seen?: { ranges: boolean; names: string[]; bytes: number }): Promise<string> {
  const server = http.createServer((req, res) => {
    const file = path.join(folder, path.basename(req.url ?? ""));
    seen?.names.push(path.basename(file));
    if (!existsSync(file)) return void res.writeHead(404).end();
    const bytes = readFileSync(file);
    const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? "");
    if (seen?.ranges && range) {
      const part = bytes.subarray(Number(range[1]), Number(range[2]) + 1);
      seen.bytes += part.length;
      return void res.writeHead(206, { "content-range": `bytes ${range[1]}-${range[2]}/${bytes.length}`, "content-length": part.length }).end(part);
    }
    if (seen) seen.bytes += bytes.length;
    res.writeHead(200).end(bytes);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  t.after(() => server.close());
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/o/r`;
}

const listed = (file: string) => ({ name: path.basename(file), size: readFileSync(file).length, sha256: createHash("sha256").update(readFileSync(file)).digest("hex") });

const noise = (seed: string, size: number) => Buffer.concat(Array.from({ length: Math.ceil(size / 32) }, (_, i) => createHash("sha256").update(`${seed}:${i}`).digest())).subarray(0, size);

function packageTree(root: string, version: string) {
  mkdirSync(path.join(root, "node", "bin"), { recursive: true });
  writeFileSync(path.join(root, "node", "bin", "node"), noise("node", 2_000_000));
  chmodSync(path.join(root, "node", "bin", "node"), 0o755);
  mkdirSync(path.join(root, "yourcanvas-supervisor", "src"), { recursive: true });
  writeFileSync(path.join(root, "yourcanvas-supervisor", "src", "main.ts"), `export const VERSION = "${version}";\n`);
  symlinkSync("yourcanvas-supervisor/src/main.ts", path.join(root, "main.ts"));
  mkdirSync(path.join(root, "machine"));
}

function release(dir: string, version: string, address: string, o: { signed?: boolean; change?: (b: Buffer) => Buffer; tree?: boolean } = {}) {
  const out = path.join(dir, `release-${version}`);
  const pkg = path.join(dir, `build-${version}`, "yourcanvas-server");
  mkdirSync(path.join(pkg, "yourcanvas-supervisor"), { recursive: true });
  mkdirSync(out, { recursive: true });
  if (o.tree) packageTree(pkg, version);
  writeSignedList(pkg, { version, releases: `${address}/releases/download/v${version}`, files: [] });
  const tarball = path.join(out, `yourcanvas-server-${version}-linux-arm64.tar.xz`);
  execFileSync("tar", ["-cJf", tarball, "-C", path.dirname(pkg), "yourcanvas-server"]);
  const file = listed(tarball);
  if (o.change) writeFileSync(tarball, o.change(readFileSync(tarball)));
  return { out, pkg, file };
}

async function smallRelease(dir: string, version: string, address: string) {
  const { out, pkg, file } = release(dir, version, address, { tree: true });
  const base = path.join(out, `yourcanvas-server-${version}-linux-arm64`);
  writeFileSync(`${base}.ycmap.zst`, await makeMap(pkg, `${base}.ycpack`));
  writeSignedList(out, { version, releases: `${address}/releases/download/v${version}`, files: [file, listed(`${base}.ycmap.zst`), listed(`${base}.ycpack`)] }, "yourcanvas-manifest.json");
  return { out, pkg };
}

function releaseList(dir: string, version: string, address: string, o: { signed?: boolean; change?: (b: Buffer) => Buffer } = {}) {
  const { out, file } = release(dir, version, address, o);
  const list = { version, releases: `${address}/releases/download/v${version}`, files: [file] };
  if (o.signed === false) writeFileSync(path.join(out, "yourcanvas-manifest.json"), JSON.stringify(list));
  else writeSignedList(out, list, "yourcanvas-manifest.json");
  return out;
}

function walk(root: string, rel = ""): string[] {
  return readdirSync(path.join(root, rel)).sort().flatMap((name) => {
    const sub = rel ? `${rel}/${name}` : name;
    const st = lstatSync(path.join(root, sub));
    if (st.isSymbolicLink()) return [`${sub} -> ${readlinkSync(path.join(root, sub))}`];
    const mode = (st.mode & 0o777).toString(8);
    if (st.isDirectory()) return [`${sub}/ ${mode}`, ...walk(root, sub)];
    return [`${sub} ${mode} ${createHash("sha256").update(readFileSync(path.join(root, sub))).digest("hex")}`];
  });
}

function running(dir: string): ServerPackage {
  const place = path.join(dir, "runtime");
  const root = path.join(place, "1.2.3");
  mkdirSync(root, { recursive: true });
  pointCurrent(place, "1.2.3");
  const list = { version: "1.2.3", releases: "https://github.com/o/r/releases/download/v1.2.3", addresses: ["https://github.com/o/r/releases/download/v1.2.3"], files: [], urgent: false };
  return { root, list, machine: path.join(root, "machine"), agentVm: path.join(root, "agentvm"), client: path.join(root, "client"), place, keys: [] };
}

test("the newest release's list is looked for beside the release's own address, read once the release key signed it, and taken only when newer", async (t) => {
  const dir = testDir(t);
  assert.deepEqual(newestFrom(running(dir)), ["https://github.com/o/r/releases/latest/download"]);
  assert.deepEqual(newestFrom(running(dir), "/x"), ["/x"]);
  const from = [releaseList(dir, "1.2.4", "http://127.0.0.1:9/o/r")];
  assert.equal((await newerRelease("1.2.3", from, KEYS))?.version, "1.2.4");
  assert.equal(await newerRelease("1.2.4", from, KEYS), undefined, "the same release");
  assert.equal(await newerRelease("1.10.0", from, KEYS), undefined, "an older one");
  await assert.rejects(newerRelease("1.2.3", from), /The list of the newest release at .* was refused: it is not signed by the release key\. Nothing was changed\./, "the pinned key");
  const unsigned = releaseList(path.join(dir, "u"), "1.2.4", "http://127.0.0.1:9/o/r", { signed: false });
  await assert.rejects(newerRelease("1.2.3", [unsigned], KEYS), /was refused: it is not signed by the release key/);
  await assert.rejects(newerRelease("1.2.3", [path.join(dir, "none")], KEYS), /There is no list of a release at /);
});

test("a list that names a fallback: the newest release is looked for beside both addresses in turn, and its server package fetched from the next when one cannot give it", async (t) => {
  const dir = testDir(t);
  const pkg = running(dir);
  const fallback = "https://github.com/o/r/releases/download/v1.2.3";
  const both = { ...pkg, list: { ...pkg.list, releases: "https://yourcanvas.invalid/releases/v1.2.3", addresses: ["https://yourcanvas.invalid/releases/v1.2.3", fallback] } };
  assert.deepEqual(newestFrom(both), ["https://yourcanvas.invalid/releases/latest", "https://github.com/o/r/releases/latest/download"]);
  assert.deepEqual(newestFrom(both, "/x"), ["/x"], "--from alone");
  const address = await serve(t, path.join(dir, "release-1.2.4"));
  releaseList(dir, "1.2.4", address);
  const gone = "http://127.0.0.1:9/o/r/releases/latest/download";
  const from = [gone, `${address}/releases/latest/download`];
  const newest = (await newerRelease("1.2.3", from, KEYS))!;
  assert.equal(newest?.version, "1.2.4");
  const next = await fetchRelease(pkg, newest, { from, say: () => {}, platform: "linux", arch: "arm64", keys: KEYS });
  assert.equal(next.list.version, "1.2.4");
  await assert.rejects(newerRelease("1.2.3", [gone, path.join(dir, "none")], KEYS), new RegExp(`^Error: ${gone.replace(/\./g, "\\.")}/yourcanvas-manifest\\.json could not be reached \\(.+\\) There is no list of a release at `));
});

test("update fetches the newer release's server package, checks it against the signed list and unpacks it beside the release that runs; `current` stays", async (t) => {
  const dir = testDir(t);
  const pkg = running(dir);
  const address = await serve(t, path.join(dir, "release-1.2.4"));
  releaseList(dir, "1.2.4", address);
  const from = [`${address}/releases/latest/download`];
  const newest = (await newerRelease("1.2.3", from, KEYS))!;
  const lines: string[] = [];
  const next = await fetchRelease(pkg, newest, { from, say: (l) => lines.push(l), platform: "linux", arch: "arm64", keys: KEYS });
  assert.equal(next.root, path.join(pkg.place!, "1.2.4"));
  assert.equal(next.list.version, "1.2.4");
  assert.equal(next.place, pkg.place);
  assert.equal(readlinkSync(path.join(pkg.place!, "current")), "1.2.3", "it moves only when the new one takes over");
  assert.deepEqual(readdirSync(pkg.place!).sort(), ["1.2.3", "1.2.4", "current"], "nothing left of the download");
  assert.deepEqual(lines, ["Fetching release 1.2.4: 0 MB."]);
  await assert.rejects(fetchRelease(pkg, newest, { from, say: () => {}, platform: "linux", arch: "riscv64", keys: KEYS }), /has no yourcanvas-server-1\.2\.4-linux-riscv64\.tar\.xz/);
  await assert.rejects(fetchRelease(pkg, newest, { from, say: () => {}, platform: "darwin", arch: "arm64", keys: KEYS }), /has no yourcanvas-server-1\.2\.4-mac-arm64\.tar\.xz/, "a Mac home fetches the Mac's package");
});

async function smallUpdate(t: TestContext, ranges = true) {
  const dir = testDir(t);
  const pkg = running(dir);
  packageTree(pkg.root, "1.2.3");
  const seen = { ranges, names: [] as string[], bytes: 0 };
  const address = await serve(t, path.join(dir, "release-1.2.4"), seen);
  const { out, pkg: built } = await smallRelease(dir, "1.2.4", address);
  const from = [`${address}/releases/latest/download`];
  const newest = (await newerRelease("1.2.3", from, KEYS))!;
  seen.names.length = 0;
  seen.bytes = 0;
  return { dir, pkg, built, out, from, newest, seen };
}

test("a release with a map is built from the one that runs plus the chunks that changed: bit for bit its package, unchanged files linked, the bytes fetched said", async (t) => {
  const u = await smallUpdate(t);
  const lines: string[] = [];
  const told: { piece: string; fetched: number; total: number }[] = [];
  const next = await fetchRelease(u.pkg, u.newest, { from: u.from, say: (l) => lines.push(l), platform: "linux", arch: "arm64", keys: KEYS, progress: (piece) => (p) => told.push({ piece, ...p }) });
  assert.equal(next.root, path.join(u.pkg.place!, "1.2.4"));
  const map = statSync(path.join(u.out, "yourcanvas-server-1.2.4-linux-arm64.ycmap.zst")).size;
  assert.deepEqual(told[0], { piece: "yourcanvas-server-1.2.4-linux-arm64.tar.xz", fetched: map, total: u.seen.bytes }, "the bytes it will fetch, its map's included, before it fetches the rest");
  assert.deepEqual(told.at(-1), { ...told[0], fetched: u.seen.bytes });
  assert.deepEqual(walk(next.root), walk(u.built));
  const node = (root: string) => statSync(path.join(root, "node", "bin", "node")).ino;
  assert.equal(node(next.root), node(u.pkg.root), "the unchanged program is the running release's, linked");
  assert.deepEqual(u.seen.names.filter((n) => !n.endsWith(".ycpack")), ["yourcanvas-server-1.2.4-linux-arm64.ycmap.zst"], "no tarball");
  assert.ok(u.seen.bytes < 100_000, `fetched ${u.seen.bytes} bytes`);
  assert.equal(lines[0], "Fetching what changed in release 1.2.4.");
  assert.match(lines[1]!, /^Fetched \d+ bytes of release 1\.2\.4\. The rest was on this server already\.$/);
  assert.deepEqual(readdirSync(u.pkg.place!).sort(), ["1.2.3", "1.2.4", "current"], "nothing left of the sync");
});

test("a damaged file in the release that runs is not taken: the chunks it should have are fetched", async (t) => {
  const u = await smallUpdate(t);
  const file = path.join(u.pkg.root, "node", "bin", "node");
  const bytes = readFileSync(file);
  bytes[1_000_000]! ^= 1;
  writeFileSync(file, bytes);
  const next = await fetchRelease(u.pkg, u.newest, { from: u.from, say: () => {}, platform: "linux", arch: "arm64", keys: KEYS });
  assert.deepEqual(walk(next.root), walk(u.built));
  assert.notEqual(statSync(path.join(next.root, "node", "bin", "node")).ino, statSync(file).ino);
  assert.ok(u.seen.bytes > 0 && u.seen.bytes < 600_000, `fetched ${u.seen.bytes} bytes`);
});

test("a server that sends whole files only, or a release in a folder: the whole package, unpacked as before", async (t) => {
  const u = await smallUpdate(t, false);
  const lines: string[] = [];
  let last: { fetched: number; total: number } | undefined;
  const next = await fetchRelease(u.pkg, u.newest, { from: u.from, say: (l) => lines.push(l), platform: "linux", arch: "arm64", keys: KEYS, progress: () => (p) => void (last = p) });
  assert.deepEqual(walk(next.root), walk(u.built));
  assert.ok(u.seen.names.includes("yourcanvas-server-1.2.4-linux-arm64.tar.xz"));
  const size = u.newest.files.find((f) => f.name === "yourcanvas-server-1.2.4-linux-arm64.tar.xz")!.size;
  assert.deepEqual(last, { fetched: size, total: size }, "the whole package's progress is its listed size");
  assert.deepEqual(lines.slice(0, 2), ["Fetching what changed in release 1.2.4.", "Release 1.2.4 comes whole. The server sends whole files only."]);
  const offline = await smallUpdate(t);
  const said: string[] = [];
  const unpacked = await fetchRelease(offline.pkg, offline.newest, { from: [offline.out], say: (l) => said.push(l), platform: "linux", arch: "arm64", keys: KEYS });
  assert.deepEqual(walk(unpacked.root), walk(offline.built));
  assert.match(said.join("\n"), /^Fetching release 1\.2\.4: \d+ MB\.$/);
  assert.deepEqual(offline.seen.names, [], "nothing asked of a server");
});

test("a server package that does not match the list is refused, and nothing of it is kept", async (t) => {
  const dir = testDir(t);
  const pkg = running(dir);
  const out = releaseList(dir, "1.2.4", "http://127.0.0.1:9/o/r", { change: (b) => (b[b.length - 1]! ^= 1, b) });
  const newest = (await newerRelease("1.2.3", [out], KEYS))!;
  await assert.rejects(fetchRelease(pkg, newest, { from: [out], say: () => {}, platform: "linux", arch: "arm64", keys: KEYS }), /yourcanvas-server-1\.2\.4-linux-arm64\.tar\.xz does not match the list of release 1\.2\.4: its SHA-256 differs/);
  assert.deepEqual(readdirSync(pkg.place!).sort(), ["1.2.3", "current"]);
  assert.equal(currentRelease(pkg.place!), "1.2.3");
});

test("a supervisor of a release says in its state when a newer one is out, looked for at its start and again later; a look that fails keeps what it knew", async (t) => {
  const dir = testDir(t);
  const out = path.join(dir, "newest");
  mkdirSync(out);
  const supervisor = await startSupervisor({
    home: path.join(dir, "home"), configuration: testConfiguration(dir), machine: standInMachine(dir),
    releases: { version: "1.2.3", from: [out], keys: KEYS, everyMs: 50 },
  });
  t.after(() => supervisor.stop());
  await sleep(100);
  assert.equal((await supervisor.state()).supervisor.newer, undefined, "no list there yet");
  writeSignedList(out, { version: "1.2.3", releases: "https://x/releases/download/v1.2.3", files: [] }, "yourcanvas-manifest.json");
  await sleep(150);
  assert.equal((await supervisor.state()).supervisor.newer, undefined, "the same release");
  writeSignedList(out, { version: "1.2.4", releases: "https://x/releases/download/v1.2.4", files: [] }, "yourcanvas-manifest.json");
  await sleep(150);
  assert.equal((await supervisor.state()).supervisor.newer, "1.2.4");
  writeFileSync(path.join(out, "yourcanvas-manifest.json.sig"), "broken\n");
  await sleep(150);
  assert.equal((await supervisor.state()).supervisor.newer, "1.2.4", "kept");
  const log = readFileSync(path.join(dir, "home", "supervisor.log"), "utf8");
  assert.match(log, /Release 1\.2\.4 is out; this host runs 1\.2\.3\./);
  assert.equal(log.match(/Could not look for a newer release: The list of the newest release at .* was refused/g)?.length, 1, "said once");
});

test("a supervisor with no address to look for a newer release says so in its log, once", async (t) => {
  const dir = testDir(t);
  const supervisor = await startSupervisor({ home: path.join(dir, "home"), configuration: testConfiguration(dir), machine: standInMachine(dir), releases: null });
  t.after(() => supervisor.stop());
  await sleep(100);
  const log = readFileSync(path.join(dir, "home", "supervisor.log"), "utf8");
  assert.equal(log.match(/This host does not look for a newer release: it has no address to look at/g)?.length, 1);
  assert.equal((await supervisor.state()).supervisor.newer, undefined);
});
