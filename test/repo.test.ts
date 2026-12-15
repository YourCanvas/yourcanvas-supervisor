import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

const ROOT = path.resolve(import.meta.dirname, "..");
const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");

test("the installed @yourcanvas/protocol matches the public release archive pinned in package.json", () => {
  const pin: string = JSON.parse(read("package.json")).dependencies["@yourcanvas/protocol"];
  const installed: string = JSON.parse(read("node_modules/@yourcanvas/protocol/package.json")).version;
  assert.match(installed, /^\d+\.\d+\.\d+$/);
  assert.equal(pin, `https://github.com/YourCanvas/yourcanvas-protocol/releases/download/v${installed}/yourcanvas-protocol-${installed}.tgz`);
});

const DOCS = ["AGENTS.md", ...readdirSync(path.join(ROOT, "docs")).filter((f) => f.endsWith(".md")).map((f) => `docs/${f}`)];
const FOLDERS = readdirSync(ROOT, { withFileTypes: true }).filter((e) => e.isDirectory() && !["node_modules", ".git"].includes(e.name)).map((e) => e.name);

export function repoPaths(text: string): string[] {
  return [...text.matchAll(/`([^`\s]+)`/g)]
    .map((m) => m[1]!.replace(/:\d+(-\d+)?$/, ""))
    .filter((p) => FOLDERS.includes(p.split("/")[0]!) && p.includes("/") && !/[<>…*{}$]/.test(p));
}

const SIBLINGS = "krun/test/support.ts";
export function siblingPaths(text: string): string[] {
  return [...text.matchAll(/process\.env\.(YCE_ENGINE_REPO|YCE_ASSISTANT_\w+|YCE_CLIENT_REPO|YC_CLIENT_DIST|YC_GALLERY)\b|["'`/]\.\.\/(?:\.\.\/)+yourcanvas-[\w-]+/g)].map((m) => m[0]);
}

test(`a heavy test finds the other repos only through ${SIBLINGS}`, () => {
  const tests = ["test/heavy", "krun/test"].flatMap((dir) => readdirSync(path.join(ROOT, dir), { recursive: true, encoding: "utf8" })
    .filter((f) => /\.(ts|js|mjs)$/.test(f)).map((f) => `${dir}/${f}`)).filter((f) => f !== SIBLINGS);
  const copies = tests.flatMap((file) => siblingPaths(read(file)).map((found) => `${file}: ${found}; import it from ${SIBLINGS}`));
  assert.deepEqual(copies, []);
});

test("every repo path the docs name in backticks exists", () => {
  const missing = DOCS.flatMap((doc) => repoPaths(read(doc)).filter((p) => !existsSync(path.join(ROOT, p))).map((p) => `${doc}: ${p}`));
  assert.deepEqual(missing, []);
});
