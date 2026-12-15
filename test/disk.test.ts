import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { freeBytes } from "../src/disk.ts";
import { testDir } from "./support/home.ts";

test("free disk is the smaller of this folder's and the host disk's, when the host names one; else this folder's", (t) => {
  const dir = testDir(t);
  const hostDisk = path.join(dir, "host-disk");
  const free = (d: string) => ({ "/home/yc": 1024e9, "/mnt/c": 85e9 })[d] ?? Number.NaN;
  assert.equal(freeBytes("/home/yc", { hostDisk, free }), 1024e9, "no file");
  writeFileSync(hostDisk, "/mnt/c\n");
  assert.equal(freeBytes("/home/yc", { hostDisk, free }), 85e9);
  assert.equal(freeBytes("/home/yc", { hostDisk, free: (d) => (d === "/mnt/c" ? 85e9 : 2e9) }), 2e9);
  writeFileSync(hostDisk, "mnt/c\n");
  assert.equal(freeBytes("/home/yc", { hostDisk, free }), 1024e9, "a relative name counts for nothing");
  writeFileSync(hostDisk, path.join(dir, "gone"));
  assert.ok(freeBytes(dir, { hostDisk }) > 0, "a named folder that is gone counts for nothing");
});
