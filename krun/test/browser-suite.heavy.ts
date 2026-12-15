import assert from "node:assert/strict";
import { cpSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { runInMachine } from "../machine.ts";
import { GALLERY, machineOptions, testDir } from "./support.ts";

test("the connection engine's browser suite passes inside the engine machine", async (t) => {
  const dir = testDir(t);
  const out = path.join(dir, "out");
  mkdirSync(out);
  cpSync(path.join(GALLERY, "sources"), path.join(out, "gallery", "sources"), { recursive: true });
  const code = await runInMachine({
    ...machineOptions(dir, 0), out, network: true,
    command: "YC_GALLERY=/out/gallery node --import ./test/support/isolate.ts --test --test-concurrency=1 --test-timeout=120000 'test/browser/*.test.ts' > /out/browser.log 2>&1\n",
  });
  const log = readFileSync(path.join(out, "browser.log"), "utf8");
  const count = (what: string) => Number(new RegExp(`^ℹ ${what} (\\d+)$`, "m").exec(log)?.[1]);
  t.diagnostic(`browser suite in the machine: ${count("tests")} tests, ${count("pass")} passed, ${count("fail")} failed`);
  assert.equal(code, 0, log.slice(log.indexOf("✖ failing tests:"), log.indexOf("✖ failing tests:") + 4000));
  assert.ok(count("pass") > 50, "the whole suite ran");
});
