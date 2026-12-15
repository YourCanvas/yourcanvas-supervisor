import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

const root = path.resolve(import.meta.dirname, "..");
const read = (p: string) => readFileSync(path.join(root, p), "utf8");
const MANIFESTS = ["package.json"];

test("AGPL-3.0-or-later, the GNU text alone, with both permissions, a notice and the DCO", () => {
  assert.match(read("LICENSE"), /^\s+GNU AFFERO GENERAL PUBLIC LICENSE\s+Version 3/);
  assert.match(read("LICENSE"), /<https:\/\/www\.gnu\.org\/licenses\/>\.\n$/);
  for (const manifest of MANIFESTS) assert.equal(JSON.parse(read(manifest)).license, "AGPL-3.0-or-later", manifest);
  assert.match(read("LICENSE-APP-STORE"), /^Additional permission under GNU AGPL version 3 section 7: application store/);
  assert.match(read("LICENSE-EXTENSIONS"), /^Additional permission under GNU AGPL version 3 section 7: extensions/);
  assert.match(read("NOTICE"), /^YourCanvas .+\nCopyright \(C\) 2026 The YourCanvas authors\n/);
  assert.match(read("NOTICE"), /either\s+version\s+3\s+of\s+the\s+License,\s+or\s+\(at\s+your\s+option\)\s+any\s+later\s+version/);
  assert.match(read("DCO"), /^Developer Certificate of Origin\nVersion 1\.1\n/);
});
