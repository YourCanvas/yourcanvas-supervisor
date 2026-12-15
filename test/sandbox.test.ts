import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { defaultHome } from "../src/home.ts";
import { serviceManager } from "../src/service.ts";
import { FORBIDDEN } from "./support/sandbox.ts";

const root = process.env.YCS_SANDBOX;

const which = (name: string) => process.env.PATH!.split(path.delimiter).map((dir) => path.join(dir, name)).find((file) => existsSync(file));

test("pnpm test runs in the sandbox: the home is a temporary folder of the run's own", () => {
  assert.ok(root, "run with --import ./test/support/sandbox.ts, as pnpm test does");
  assert.equal(homedir(), path.join(root, "home"));
  for (const variable of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"]) assert.ok(process.env[variable]!.startsWith(root), variable);
});

test("launchctl, systemctl, security and docker are the sandbox's failing stand-ins", () => {
  for (const name of FORBIDDEN) assert.equal(which(name), path.join(root!, "bin", name), name);
});

test("the job's files and the default home fall back into the sandbox, never the real home", () => {
  for (const platform of ["darwin", "linux"] as const) {
    assert.ok(serviceManager(platform, { home: "/nowhere" }).file.startsWith(root!), platform);
    assert.ok(defaultHome(platform).startsWith(root!), platform);
  }
});
