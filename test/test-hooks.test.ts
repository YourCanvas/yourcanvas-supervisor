import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { cpSync, existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { freePort } from "../krun/test/support.ts";
import { KEPT_INDEX } from "../src/gallery.ts";
import { homePaths, prepareHome } from "../src/home.ts";
import { GALLERY_TEST_KEYS, INDEX, standInGallery } from "./stand-ins/gallery.ts";
import { STAND_IN_ASSISTANT, testDir, until } from "./support/home.ts";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const LEFT_OUT = new Set(["test", "fixtures", "docs", "node_modules", ".git"]);

function releaseFiles(dir: string, version: string): string {
  const root = path.join(dir, "yourcanvas-supervisor");
  cpSync(REPO, root, { recursive: true, filter: (from) => !path.relative(REPO, from).split(path.sep).some((part) => LEFT_OUT.has(part)) });
  symlinkSync(path.join(REPO, "node_modules"), path.join(root, "node_modules"));
  const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ ...pkg, version }));
  return path.join(root, "src", "main.ts");
}

test("a release refuses --test-hooks before its home is touched: by its version, and with no hooks to load in its files", async (t) => {
  const dir = testDir(t);
  const hooks = path.join(dir, "hooks.json");
  writeFileSync(hooks, JSON.stringify({ galleryKeys: ["a key"], galleryCa: "a certificate", hostServices: [] }));
  for (const [what, version] of [["a release's version", "0.0.41"], ["a checkout's version, as a release's files", "0.0.0"]] as const) {
    const at = path.join(dir, version);
    const home = path.join(at, "home");
    const main = releaseFiles(at, version);
    assert.ok(!existsSync(path.join(path.dirname(main), "..", "test")), `${what}: no test/`);
    const ran = await promisify(execFile)(process.execPath, [main, "run", "--home", home, "--test-hooks", hooks]).then(() => ({ code: 0, stderr: "" }), (e) => e);
    assert.deepEqual([ran.code, ran.stderr], [2, "--test-hooks is for the heavy tests, from a checkout. This supervisor runs from a release, which refuses it.\n"], what);
    assert.ok(!existsSync(home), `${what}: the home was not made`);
  }
});

test("from a checkout the hooks are on, in one line in the log; a file that is no hooks is refused", async (t) => {
  const dir = testDir(t);
  const home = path.join(dir, "home");
  const hooks = path.join(dir, "hooks.json");
  const run = (file: string) => promisify(execFile)(process.execPath, [path.join(REPO, "src", "main.ts"), "run", "--home", home, "--test-hooks", file]).then(() => ({ code: 0, stderr: "" }), (e) => e);
  writeFileSync(hooks, JSON.stringify({ galleryKeys: ["a key"], galleryCa: "a certificate", hostServices: [] }));
  const ran = await run(hooks);
  assert.match(ran.stderr, /^Test hooks are on: the engine trusts 1 test gallery key\(s\), with 0 host service\(s\)\. Never in a release\.\n/);
  writeFileSync(hooks, JSON.stringify({ galleryKeys: [] }));
  const refused = await run(hooks);
  assert.deepEqual([refused.code, refused.stderr.split("\n")[0]], [2, `${hooks} is not test hooks: { galleryKeys: [<key>], galleryCa: <pem>, hostServices: [{ name, port, socket }] }`]);
});

test("run --test-hooks gives its gallery keys to the supervisor's widget list too, not only to the engine", async (t) => {
  const dir = testDir(t);
  const g = await standInGallery(t);
  const home = path.join(dir, "home");
  prepareHome(home);
  const paths = homePaths(home);
  writeFileSync(paths.configuration, JSON.stringify({
    engineMachine: { kind: "krun", built: path.join(dir, "no-machine"), port: await freePort() },
    connectionEngine: { gallery: g.address },
    assistantEngine: { code: STAND_IN_ASSISTANT },
    frontDoor: { port: await freePort(), network: false },
  }));
  const hooks = path.join(dir, "hooks.json");
  writeFileSync(hooks, JSON.stringify({ galleryKeys: GALLERY_TEST_KEYS, galleryCa: g.cert, hostServices: [] }));
  const child = spawn(process.execPath, [path.join(REPO, "src", "main.ts"), "run", "--home", home, "--test-hooks", hooks], { stdio: "ignore" });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await exited;
  });
  const kept = path.join(home, KEPT_INDEX);
  await until(() => {
    if (existsSync(kept)) return true;
    const log = existsSync(paths.log) ? readFileSync(paths.log, "utf8") : "";
    if (log.includes("The list of widgets was not taken")) throw new Error(log);
    return false;
  });
  assert.deepEqual(readFileSync(kept), INDEX);
});
