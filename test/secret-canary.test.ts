import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { homePaths } from "../src/home.ts";
import { until } from "./support/home.ts";
import { host } from "./support/host.ts";
import { leaked, mintedSecrets } from "./support/secrets.ts";

const PASSWORD = "Qv7-canary-pw-2kx9";
const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));

test("no secret the test helpers mint reaches the operator log or the command line's output", async (t) => {
  const h = await host(t);
  const phone = await h.device("phone");
  const laptop = await h.device("laptop");
  await h.encryptOn(PASSWORD);
  await h.restart();
  assert.equal((await h.state()).lock, "locked");
  assert.equal((await h.signed(phone, "POST", "/supervisor/unlock", { password: PASSWORD })).status, 200);
  await until(h.running);
  assert.equal((await h.signed(phone, "DELETE", `/supervisor/devices/${laptop.device}`)).status, 200);
  assert.ok(mintedSecrets().length >= 6, "two keys, two codes, the password and the phrase were minted");

  const run = async (...args: string[]) => {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [MAIN, ...args, "--home", h.home]);
    return stdout + stderr;
  };
  const output = (await run("status", "--json")) + (await run("status")) + (await run("logs")) + (await run("encrypt", "status"));
  assert.deepEqual(leaked(readFileSync(homePaths(h.home).log, "utf8")), [], "the operator log");
  assert.deepEqual(leaked(output), [], "the command line's output");
});
