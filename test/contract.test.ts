import assert from "node:assert/strict";
import { test } from "node:test";
import { compileAll } from "./stand-ins/contract.ts";

test("every schema the stand-in engines check with compiles, also one no other test reaches", () => {
  assert.ok(compileAll() > 0);
});
