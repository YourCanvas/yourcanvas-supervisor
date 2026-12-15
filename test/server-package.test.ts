import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { zstdCompressSync } from "node:zlib";
import { makeMap, type SyncProgress } from "@yourcanvas/protocol/sync";
import { networkHelper } from "../krun/machine.ts";
import { readConfiguration, writeFirstConfiguration } from "../src/configuration.ts";
import { prepareHome } from "../src/home.ts";
import { pieces, prepare } from "../src/prepare.ts";
import { heldImage, HOME_APP_EXECUTABLE, HOME_APP_ID, HOME_APP_NAME, homeApp, imagesToFetch, lasting, runningImage, serverPackage } from "../src/server-package.ts";
import { putAside } from "../src/update-copy.ts";
import { testDir } from "./support/home.ts";
import { KEYS, writeSignedList } from "./support/release.ts";

const arch = process.arch === "arm64" ? "arm64" : "x64";
const image = (fill: string) => Buffer.concat([Buffer.from(fill), Buffer.alloc(32 * 1024 * 1024), Buffer.from(`${fill} end`)]);
const IMAGES = { "engine-root": image("root disk"), "agent-root": image("guest image") };

function fakePackage(dir: string, change: (name: string, bytes: Buffer) => Buffer = (_, b) => b, platform: "linux" | "darwin" = "linux", version = "1.2.3", images: Record<string, Buffer> = IMAGES) {
  const root = path.join(dir, "yourcanvas-server");
  const release = path.join(dir, "release");
  mkdirSync(release, { recursive: true });
  const files = Object.entries(images).map(([name, bytes]) => {
    const file = `${name}-${version}-${arch}.img.zst`;
    const packed = zstdCompressSync(bytes);
    writeFileSync(path.join(release, file), change(file, Buffer.from(packed)));
    return { name: file, size: packed.length, sha256: createHash("sha256").update(packed).digest("hex") };
  });
  for (const file of [
    ...(platform === "darwin" ? ["machine/bin/vmnet-helper", "agentvm/libkrun/lib/libkrun.1.dylib"] : ["machine/bin/passt", "agentvm/libkrun/lib64/libkrun.so.1"]),
    "machine/bin/yce-machine-launch", "agentvm/bin/yce-starter",
    "yourcanvas-assistant-engine/src/main.ts", "yourcanvas-assistant-engine/node_modules/.modules.yaml",
    "yourcanvas-connection-engine/src/main.ts", "yourcanvas-connection-engine/node_modules/.modules.yaml",
    "client/index.html",
  ]) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), "");
  }
  const list = { version, releases: `https://releases.invalid/v${version}`, repos: {}, outside: {}, files };
  writeSignedList(root, list);
  return { root, release, list };
}

async function run(list: ReturnType<typeof pieces>, o: { check: boolean; from?: string | string[]; progress?: (piece: string) => SyncProgress }) {
  const lines: string[] = [];
  const ready = await prepare(list, { ...o, from: typeof o.from === "string" ? [o.from] : o.from, say: (line) => lines.push(line) });
  return { ready, lines };
}

async function serve(t: TestContext, folder: string): Promise<string> {
  const server = http.createServer((req, res) => {
    const file = path.join(folder, path.basename(req.url ?? ""));
    if (!existsSync(file)) return void res.writeHead(404).end();
    res.writeHead(200).end(readFileSync(file));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  t.after(() => server.close());
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1.2.3`;
}

test("a server package is the supervisor's parent folder holding its release's list; anywhere else there is none", (t) => {
  const dir = testDir(t);
  const { root } = fakePackage(dir);
  const p = serverPackage(root, KEYS)!;
  assert.equal(p.list.version, "1.2.3");
  assert.deepEqual([p.machine, p.agentVm, p.client], [path.join(root, "machine"), path.join(root, "agentvm"), path.join(root, "client")]);
  assert.equal(serverPackage(dir, KEYS), null);
  writeSignedList(root, { version: "1.2.3", releases: "https://x", files: [{ name: "../engine-root.img.zst", size: 1, sha256: "0" }] });
  assert.throws(() => serverPackage(root, KEYS), /The server package's list at .*manifest\.json was refused: a file in it is not named, sized and summed as a list's are\. Unpack the package again\./);
});

test("a server package whose list the release key did not sign is not taken: changed after signing, without its signature, or by the pinned key that is not the tests'", (t) => {
  const dir = testDir(t);
  const { root, list } = fakePackage(dir);
  assert.throws(() => serverPackage(root), /was refused: it is not signed by the release key/, "the pinned key");
  writeFileSync(path.join(root, "manifest.json"), JSON.stringify({ ...list, releases: "https://elsewhere.invalid/v1.2.3" }));
  assert.throws(() => serverPackage(root, KEYS), /was refused: it is not signed by the release key\. Unpack the package again\./);
  writeSignedList(root, list);
  rmSync(path.join(root, "manifest.json.sig"));
  assert.throws(() => serverPackage(root, KEYS), /was refused: it is not signed by the release key/);
});

test("a package set up in a place, <place>/<version>, is named through <place>/current; unpacked anywhere else, as it is", (t) => {
  const dir = testDir(t);
  const { root } = fakePackage(dir);
  assert.equal(serverPackage(root, KEYS)!.place, undefined);
  const place = path.join(dir, "runtime");
  mkdirSync(place);
  renameSync(root, path.join(place, "1.2.3"));
  const p = serverPackage(path.join(place, "1.2.3"), KEYS)!;
  assert.equal(p.place, place);
  assert.equal(p.machine, path.join(place, "1.2.3", "machine"), "prepare fetches into the release's own folder");
  assert.equal(lasting(p, path.join(p.root, "node", "bin", "node")), path.join(place, "current", "node", "bin", "node"));
  assert.equal(lasting(p, "/usr/bin/env"), "/usr/bin/env");
  const home = path.join(dir, "home");
  prepareHome(home);
  writeFirstConfiguration(home, path.join(p.root, "yourcanvas-assistant-engine"), {}, p);
  const json = JSON.parse(readFileSync(path.join(home, "supervisor.json"), "utf8"));
  assert.deepEqual([json.engineMachine.built, json.assistantEngine.code, json.assistantEngine.agentVm, json.frontDoor.client],
    ["machine", "yourcanvas-assistant-engine", "agentvm", "client"].map((f) => path.join(place, "current", f)));
  assert.equal(homeApp(p), undefined, "no home app bundle in a Linux package");
  const appBin = path.join(p.root, "home", HOME_APP_NAME, "Contents", "MacOS", HOME_APP_EXECUTABLE);
  mkdirSync(path.dirname(appBin), { recursive: true });
  writeFileSync(appBin, "");
  assert.deepEqual(homeApp(p), {
    id: HOME_APP_ID,
    source: path.join(p.root, "home", HOME_APP_NAME),
    bundle: path.join(place, HOME_APP_NAME),
    executable: path.join(place, HOME_APP_NAME, "Contents", "MacOS", HOME_APP_EXECUTABLE),
  });
  mkdirSync(path.join(place, HOME_APP_NAME));
  mkdirSync(path.join(place, "0.0.1"));
  putAside(home, place, ["1.2.3"]);
  assert.equal(existsSync(path.join(place, HOME_APP_NAME)), true, "putAside keeps the shared home app bundle");
  assert.equal(existsSync(path.join(place, "0.0.1")), false, "putAside still moves old release folders aside");
});

test("from a server package prepare checks its images and builds nothing; then it fetches each from a folder, checks it against the list and unpacks it", async (t) => {
  const dir = testDir(t);
  const { root, release } = fakePackage(dir);
  const p = serverPackage(root, KEYS)!;
  const list = pieces(path.join(dir, "home"), null, path.join(root, "yourcanvas-assistant-engine"), { PATH: "/nowhere" }, "linux", p);
  assert.equal(list.find((x) => x.what === "passt")!.file, path.join(root, "machine", "bin", "passt"), "passt beside the launcher");

  const checked = await run(list, { check: true, from: release });
  assert.equal(checked.ready, false);
  assert.deepEqual(checked.lines, [
    "Ready: libkrun 1.19.8 with block devices and networking.",
    "Ready: passt.",
    "Ready: the engine machine's launcher.",
    `Missing: the engine machine's root disk (${root}/machine/engine-root.img). Fetch it: prepare (${p.list.files[0]!.size} bytes from ${release}).`,
    "Ready: the connection engine's code.",
    "Ready: the assistant engine's packages.",
    "Ready: the agent VM's starter.",
    `Missing: the agent VM's guest image (${root}/agentvm/agent-root.img). Fetch it: prepare (${p.list.files[1]!.size} bytes from ${release}).`,
    "Not everything is ready; see above.",
  ]);
  assert.equal(existsSync(path.join(root, "machine", "engine-root.img")), false, "a check changes nothing");

  const fetched = await run(list, { check: false, from: release });
  assert.equal(fetched.ready, true, fetched.lines.join("\n"));
  assert.match(fetched.lines.join("\n"), /\nFetched and checked the engine machine's root disk in \d+ s\.\n/);
  for (const [file, name] of [["machine/engine-root.img", "engine-root"], ["agentvm/agent-root.img", "agent-root"]] as const) {
    const unpacked = path.join(root, file);
    assert.deepEqual(readFileSync(unpacked), IMAGES[name]);
    if (process.platform !== "win32") assert.ok(statSync(unpacked).blocks * 512 < IMAGES[name].length / 2, "the zeros stay holes");
  }
  assert.deepEqual(readdirSync(path.join(root, "machine")).sort(), ["bin", "engine-root.img"], "nothing else is left");
  assert.equal((await run(list, { check: true, from: release })).ready, true);
});

test("an image another release in the place holds, the same by the signed lists' SHA-256, is linked there, not fetched or unpacked again", async (t) => {
  const dir = testDir(t);
  const place = path.join(dir, "runtime");
  mkdirSync(place);
  const setUp = (version: string, images: Record<string, Buffer>) => {
    const made = fakePackage(path.join(dir, version), undefined, "linux", version, images);
    renameSync(made.root, path.join(place, version));
    const p = serverPackage(path.join(place, version), KEYS)!;
    return { p, release: made.release, list: pieces(path.join(dir, "home"), null, path.join(p.root, "yourcanvas-assistant-engine"), { PATH: "/nowhere" }, "linux", p) };
  };
  const old = setUp("1.2.3", IMAGES);
  assert.equal((await run(old.list, { check: false, from: old.release })).ready, true);
  const next = setUp("1.2.4", { ...IMAGES, "agent-root": image("guest image, newer") });
  const held = path.join(place, "1.2.3", "machine", "engine-root.img");
  assert.equal(heldImage(place, next.p.list, "engine-root", KEYS), held);
  assert.equal(heldImage(place, next.p.list, "agent-root", KEYS), undefined, "another SHA-256");
  assert.equal(heldImage(place, next.p.list, "engine-root"), undefined, "only a release whose list the release key signed counts");
  assert.deepEqual(imagesToFetch(next.p.list, next.p.root, place, KEYS), ["agent-root"], "update and setup count only that one's room");

  const checked = await run(next.list, { check: true, from: next.release });
  assert.ok(checked.lines.includes(`Missing: the engine machine's root disk (${next.p.root}/machine/engine-root.img). It is the same as release 1.2.3's: prepare takes it from there, with nothing to fetch.`), checked.lines.join("\n"));
  rmSync(path.join(next.release, `engine-root-1.2.4-${arch}.img.zst`));
  const fetched = await run(next.list, { check: false, from: next.release });
  assert.equal(fetched.ready, true, fetched.lines.join("\n"));
  assert.ok(fetched.lines.includes("Ready: the engine machine's root disk, the same as release 1.2.3's: nothing to fetch for release 1.2.4."));
  assert.match(fetched.lines.join("\n"), /Fetched and checked the agent VM's guest image/);
  const linked = path.join(next.p.root, "machine", "engine-root.img");
  assert.equal(statSync(linked).ino, statSync(held).ino, "one file, two names: no room taken");
  rmSync(path.join(place, "1.2.3"), { recursive: true });
  assert.deepEqual(readFileSync(linked), IMAGES["engine-root"]);
  assert.deepEqual(imagesToFetch(next.p.list, next.p.root, place, KEYS), []);
});

test("prepare fetches a package's images from an address too (by default its release's own); an address that does not have one says so", async (t) => {
  const dir = testDir(t);
  const { root, release } = fakePackage(dir);
  const list = pieces(path.join(dir, "home"), null, path.join(root, "yourcanvas-assistant-engine"), { PATH: "/nowhere" }, "linux", serverPackage(root, KEYS)!);
  const empty = path.join(dir, "empty");
  mkdirSync(empty);
  const none = await run(list, { check: false, from: await serve(t, empty) });
  assert.equal(none.ready, false);
  assert.match(none.lines.join("\n"), new RegExp(`\nCould not fetch the engine machine's root disk: http://127\\.0\\.0\\.1:\\d+/v1\\.2\\.3/engine-root-1\\.2\\.3-${arch}\\.img\\.zst answered 404\\. Nothing was kept\\.\n`));
  const from = await serve(t, release);
  const fetched = await run(list, { check: false, from });
  assert.equal(fetched.ready, true, fetched.lines.join("\n"));
  assert.match(fetched.lines.join("\n"), new RegExp(`Fetching the agent VM's guest image: \\d+ bytes from ${from.replace(/\./g, "\\.")}\\.`));
  assert.deepEqual(readFileSync(path.join(root, "agentvm", "agent-root.img")), IMAGES["agent-root"]);
});

test("prepare fetches each image from the list's fallback when its own address cannot give it", async (t) => {
  const dir = testDir(t);
  const { root, release } = fakePackage(dir);
  const list = pieces(path.join(dir, "home"), null, path.join(root, "yourcanvas-assistant-engine"), { PATH: "/nowhere" }, "linux", serverPackage(root, KEYS)!);
  const empty = path.join(dir, "empty");
  mkdirSync(empty);
  const [first, fallback] = [await serve(t, empty), await serve(t, release)];
  const fetched = await run(list, { check: false, from: [first, fallback] });
  assert.equal(fetched.ready, true, fetched.lines.join("\n"));
  const said = fetched.lines.join("\n");
  assert.match(said, new RegExp(`\nCould not fetch the agent VM's guest image: ${first.replace(/\./g, "\\.")}/agent-root-1\\.2\\.3-${arch}\\.img\\.zst answered 404\\. Nothing was kept\\.\nFetching the agent VM's guest image: \\d+ bytes from ${fallback.replace(/\./g, "\\.")}\\.\nFetched and checked`));
  assert.deepEqual(readFileSync(path.join(root, "agentvm", "agent-root.img")), IMAGES["agent-root"]);
});

test("an image whose size or checksum is not the list's is refused in a sentence, and nothing of it is kept", async (t) => {
  const dir = testDir(t);
  const { root, release } = fakePackage(dir, (name, bytes) => {
    if (name.startsWith("engine-root")) bytes[bytes.length - 1]! ^= 1;
    return name.startsWith("agent-root") ? Buffer.concat([bytes, Buffer.from("more")]) : bytes;
  });
  const list = pieces(path.join(dir, "home"), null, path.join(root, "yourcanvas-assistant-engine"), { PATH: "/nowhere" }, "linux", serverPackage(root, KEYS)!);
  for (const from of [release, await serve(t, release)]) {
    const { ready, lines } = await run(list, { check: false, from });
    assert.equal(ready, false);
    const said = lines.join("\n");
    assert.match(said, new RegExp(`Could not fetch the engine machine's root disk: engine-root-1\\.2\\.3-${arch}\\.img\\.zst does not match the list of release 1\\.2\\.3: its SHA-256 differs\\. It was refused, and nothing was kept\\.`));
    assert.match(said, new RegExp(`Could not fetch the agent VM's guest image: agent-root-1\\.2\\.3-${arch}\\.img\\.zst does not match the list of release 1\\.2\\.3: it is larger than the list says\\. It was refused, and nothing was kept\\.`));
    assert.deepEqual(readdirSync(path.join(root, "machine")), ["bin"]);
    assert.deepEqual(readdirSync(path.join(root, "agentvm")).sort(), ["bin", "libkrun"]);
  }
});

const noise = (seed: string, size: number) => {
  const out = Buffer.alloc(size);
  for (let at = 0, i = 0; at < size; i++) at += createHash("sha256").update(`${seed}:${i}`).digest().copy(out, at);
  return out;
};
const disk = (name: string, v: string) => Buffer.concat([noise(`${name} base`, 3_000_000), Buffer.alloc(8_000_000), noise(`${name} ${v}`, 40_000), noise(`${name} tail`, 1_000_000)]);

async function withMaps(made: ReturnType<typeof fakePackage>, images: Record<string, Buffer>, version: string) {
  const files = [...made.list.files];
  for (const [name, bytes] of Object.entries(images)) {
    const base = `${name}-${version}-${arch}.img`;
    const raw = path.join(made.release, "..", `${name}.img`);
    writeFileSync(raw, bytes);
    writeFileSync(path.join(made.release, `${base}.ycmap.zst`), await makeMap(raw, path.join(made.release, `${base}.ycpack`)));
    rmSync(raw);
    for (const file of [`${base}.ycmap.zst`, `${base}.ycpack`]) {
      const b = readFileSync(path.join(made.release, file));
      files.push({ name: file, size: b.length, sha256: createHash("sha256").update(b).digest("hex") });
    }
  }
  writeSignedList(made.root, { ...made.list, files });
}

async function serveRanges(t: TestContext, folder: string, whole = false) {
  const seen = { bytes: 0, files: {} as Record<string, number> };
  const server = http.createServer((req, res) => {
    const name = path.basename(req.url ?? "");
    const file = path.join(folder, name);
    if (!existsSync(file)) return void res.writeHead(404).end();
    const body = readFileSync(file);
    const m = whole ? null : /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? "");
    const part = m ? body.subarray(Number(m[1]), Number(m[2]) + 1) : body;
    seen.bytes += part.length;
    seen.files[name] = (seen.files[name] ?? 0) + part.length;
    if (!m) return void res.writeHead(200).end(body);
    res.writeHead(206, { "content-range": `bytes ${m[1]}-${m[2]}/${body.length}` }).end(part);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  t.after(() => server.close());
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v`, seen };
}

async function twoReleases(t: TestContext, next: Record<string, Buffer>) {
  const dir = testDir(t);
  const place = path.join(dir, "runtime");
  mkdirSync(place);
  const first = { "engine-root": disk("engine", "1"), "agent-root": disk("agent", "1") };
  const setUp = async (version: string, images: Record<string, Buffer>) => {
    const made = fakePackage(path.join(dir, version), undefined, "linux", version, images);
    await withMaps(made, images, version);
    renameSync(made.root, path.join(place, version));
    const p = serverPackage(path.join(place, version), KEYS)!;
    return { p, release: made.release, list: pieces(path.join(dir, "home"), null, path.join(p.root, "yourcanvas-assistant-engine"), { PATH: "/nowhere" }, "linux", p) };
  };
  const old = await setUp("1.2.3", first);
  assert.equal((await run(old.list, { check: false, from: old.release })).ready, true);
  symlinkSync("1.2.3", path.join(place, "current"));
  return { place, first, next: await setUp("1.2.4", next) };
}

test("an image that changed is rebuilt from the one the home runs: only what changed is fetched, by range, checked, and nothing is left beside it", async (t) => {
  const images = { "engine-root": disk("engine", "2"), "agent-root": disk("agent", "2") };
  const { place, next } = await twoReleases(t, images);
  assert.deepEqual(runningImage(place, "1.2.4", "engine-root"), { file: realpathSync(path.join(place, "1.2.3", "machine", "engine-root.img")), version: "1.2.3" });
  assert.equal(runningImage(place, "1.2.3", "engine-root"), undefined, "the release that runs has no other to start from");
  const served = await serveRanges(t, next.release);
  const told = new Map<string, { fetched: number; total: number }>();
  const done = await run(next.list, { check: false, from: served.url, progress: (piece) => (p) => void told.set(piece, p) });
  assert.equal(done.ready, true, done.lines.join("\n"));
  assert.deepEqual([...told.keys()].sort(), [`agent-root-1.2.4-${arch}.img.zst`, `engine-root-1.2.4-${arch}.img.zst`], "each image's progress, by its file");
  assert.ok([...told.values()].every((p) => p.fetched === p.total && p.total > 0));
  assert.equal([...told.values()].reduce((n, p) => n + p.total, 0), served.seen.bytes, "what came, its maps included");
  const said = done.lines.join("\n");
  assert.match(said, new RegExp(`Fetching what changed in the engine machine's root disk since release 1\\.2\\.3 from ${served.url.replace(/\./g, "\\.")}\\.\nFetched \\d+ bytes of the engine machine's root disk and checked it in \\d+ s\\. The rest was here already\\.`));
  for (const [file, name] of [["machine/engine-root.img", "engine-root"], ["agentvm/agent-root.img", "agent-root"]] as const) {
    assert.deepEqual(readFileSync(path.join(next.p.root, file)), images[name], `${name} bit for bit`);
    assert.equal(served.seen.files[`${name}-1.2.4-${arch}.img.zst`], undefined, `${name} not fetched whole`);
  }
  const whole = next.p.list.files.filter((f) => f.name.endsWith(".img.zst")).reduce((n, f) => n + f.size, 0);
  assert.ok(served.seen.bytes < whole / 4, `fetched ${served.seen.bytes} of ${whole}`);
  assert.deepEqual(readdirSync(path.join(next.p.root, "machine")).sort(), ["bin", "engine-root.img"], "nothing else is left");
});

test("an image comes whole on a first setup, from a folder, from a server without ranges, or when most of it changed; a damaged seed is healed", async (t) => {
  const images = { "engine-root": disk("engine", "2"), "agent-root": noise("another agent image", 4_000_000) };
  const { place, next } = await twoReleases(t, images);
  const engine = path.join(next.p.root, "machine", "engine-root.img");
  const agent = path.join(next.p.root, "agentvm", "agent-root.img");
  const again = () => (rmSync(engine, { force: true }), rmSync(agent, { force: true }));

  const fromFolder = await run(next.list, { check: false, from: next.release });
  assert.equal(fromFolder.ready, true);
  assert.ok(!fromFolder.lines.some((l) => l.includes("what changed")), fromFolder.lines.join("\n"));
  again();

  const noRanges = await serveRanges(t, next.release, true);
  const whole = await run(next.list, { check: false, from: noRanges.url });
  assert.equal(whole.ready, true, whole.lines.join("\n"));
  assert.ok(whole.lines.includes("The engine machine's root disk comes whole: the server sends whole files only."), whole.lines.join("\n"));
  assert.ok(whole.lines.includes("The agent VM's guest image comes whole: most of it is missing."), whole.lines.join("\n"));
  assert.deepEqual(readFileSync(engine), images["engine-root"]);
  again();

  mkdirSync(path.join(next.p.root, "machine", ".engine-root.img.syncing"));
  writeFileSync(path.join(next.p.root, "machine", ".engine-root.img.syncing", "engine-root.img"), "half");
  const running = path.join(place, "1.2.3", "machine", "engine-root.img");
  const bytes = readFileSync(running);
  bytes[1_000] ^= 1;
  rmSync(running);
  writeFileSync(running, bytes);
  const served = await serveRanges(t, next.release);
  const healed = await run(next.list, { check: false, from: served.url });
  assert.equal(healed.ready, true, healed.lines.join("\n"));
  assert.deepEqual(readFileSync(engine), images["engine-root"], "the damaged chunk is fetched");
  assert.deepEqual(readdirSync(path.join(next.p.root, "machine")).sort(), ["bin", "engine-root.img"]);

  rmSync(path.join(place, "current"));
  again();
  const firstSetup = await run(next.list, { check: false, from: served.url });
  assert.equal(firstSetup.ready, true);
  assert.ok(!firstSetup.lines.some((l) => l.includes("what changed")), "no release runs: nothing to start from");
});

test("a first configuration from a server package names the package's machine, agent VM and screens", (t) => {
  const dir = testDir(t);
  const { root } = fakePackage(dir);
  const home = path.join(dir, "home");
  prepareHome(home);
  assert.equal(writeFirstConfiguration(home, path.join(root, "yourcanvas-assistant-engine"), {}, serverPackage(root, KEYS)), true);
  const c = readConfiguration(home);
  assert.equal(c.engineMachine.built, path.join(root, "machine"));
  assert.equal(c.assistantEngine.agentVm, path.join(root, "agentvm"));
  assert.equal(c.frontDoor.client, path.join(root, "client"));
});

test("the Mac app's runtime is a server package of a Mac: its libkrun and vmnet-helper are its own, beside the launcher, and nothing of Homebrew is asked for", async (t) => {
  const dir = testDir(t);
  const { root, release } = fakePackage(dir, undefined, "darwin");
  const list = pieces(path.join(dir, "home"), null, path.join(root, "yourcanvas-assistant-engine"), { PATH: "/nowhere" }, "darwin", serverPackage(root, KEYS)!);
  assert.deepEqual(list.slice(0, 2).map((p) => [p.what, p.file]), [
    ["libkrun 1.19.8 with block devices and networking", path.join(root, "agentvm", "libkrun", "lib", "libkrun.1.dylib")],
    ["vmnet-helper", path.join(root, "machine", "bin", "vmnet-helper")],
  ]);
  assert.ok(list.every((p) => !p.file.startsWith("/opt/homebrew")));
  const checked = await run(list, { check: true, from: release });
  assert.deepEqual(checked.lines.filter((l) => !l.startsWith("Ready: ")).map((l) => l.replace(/ \(.*/, "")), [
    "Missing: the engine machine's root disk", "Missing: the agent VM's guest image", "Not everything is ready; see above.",
  ]);
});

test("on a Mac the engine machine's vmnet-helper is the one beside its launcher when there is one (the app's runtime), else Homebrew's", (t) => {
  const dir = testDir(t);
  mkdirSync(path.join(dir, "bin"));
  writeFileSync(path.join(dir, "bin", "vmnet-helper"), "");
  const launcher = path.join(dir, "bin", "yce-machine-launch");
  assert.deepEqual(networkHelper("darwin", {}, launcher), { kind: "vmnet-helper", path: path.join(dir, "bin", "vmnet-helper") });
  assert.deepEqual(networkHelper("darwin", {}, path.join(dir, "other", "yce-machine-launch")), { kind: "vmnet-helper", path: "/opt/homebrew/opt/vmnet-helper/libexec/vmnet-helper" });
});

test("on Linux the engine machine's passt is the one beside its launcher when there is one, else the PATH's", (t) => {
  const dir = testDir(t);
  mkdirSync(path.join(dir, "bin"));
  writeFileSync(path.join(dir, "bin", "passt"), "");
  const launcher = path.join(dir, "bin", "yce-machine-launch");
  assert.equal(networkHelper("linux", { PATH: "/nowhere" }, launcher).path, path.join(dir, "bin", "passt"));
  assert.equal(networkHelper("linux", { PATH: "/nowhere" }, path.join(dir, "other", "yce-machine-launch")).path, "/usr/bin/passt");
  assert.equal(networkHelper("darwin", {}, launcher).kind, "vmnet-helper");
});
