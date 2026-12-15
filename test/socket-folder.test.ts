import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { test } from "node:test";
import { answersSocket } from "../src/children.ts";
import { ask } from "../src/control.ts";
import { askAssistant } from "../src/front-door.ts";
import { machinePaths } from "../krun/machine.ts";
import { homePaths, prepareSocketFolder, removeSocketFolder } from "../src/home.ts";
import { assistantSocket, socketFolder } from "@yourcanvas/protocol/socket-folder";
import { testDir } from "./support/home.ts";

const LONG_HOME = `/Users/${"a".repeat(32)}/Library/Application Support/yourcanvas-supervisor`;

test("with a user name of 32 letters every socket path of the supervisor and its engine machine is at most 103 bytes", () => {
  const paths = homePaths(LONG_HOME);
  const machine = machinePaths(path.join(LONG_HOME, "engine-machine"));
  const assistant = assistantSocket(path.join(LONG_HOME, "assistant-engine"));
  for (const socket of [paths.socket, paths.logins, machine.api, machine.control, machine.net, assistant]) {
    assert.ok(Buffer.byteLength(socket) <= 103, `${socket}: ${Buffer.byteLength(socket)} bytes`);
  }
  assert.equal(machine.console, path.join(LONG_HOME, "engine-machine", "console.log"));
  assert.notEqual(socketFolder("supervisor", LONG_HOME), socketFolder("supervisor", path.join(LONG_HOME, "engine-machine")));
});

test("the socket folder is made closed to others, and refused when it is not this user's own folder", (t) => {
  const dir = testDir(t);
  const home = path.join(dir, "home");
  t.after(() => removeSocketFolder(home));
  const made = prepareSocketFolder(home);
  assert.equal(made, socketFolder("supervisor", home));
  assert.equal(prepareSocketFolder(home), made, "again: the same folder");
  chmodSync(made, 0o755);
  assert.throws(() => prepareSocketFolder(home), /is not this user's own and closed to others: remove it, then start again\./);
  rmSync(made, { recursive: true });
  mkdirSync(path.join(dir, "elsewhere"), { mode: 0o700 });
  symlinkSync(path.join(dir, "elsewhere"), made);
  assert.throws(() => prepareSocketFolder(home), /is not this user's own/);
  rmSync(made);
  assert.equal(existsSync(made), false);
});

test("a socket in a folder that is not this user's own and closed is never connected to: what would be sent there stays here", async (t) => {
  const dir = testDir(t);
  const open = path.join(dir, "open");
  mkdirSync(open, { mode: 0o700 });
  chmodSync(open, 0o755);
  const socket = path.join(open, "supervisor.sock");
  let heard = "";
  const listener = net.createServer((c) => c.on("data", (d) => (heard += d)));
  await new Promise<void>((r) => listener.listen(socket, r));
  t.after(() => listener.close());
  assert.equal(await ask(socket, "unlock", 1_000, { password: "never sent" }), null);
  assert.equal(await answersSocket(socket), false);
  await assert.rejects(askAssistant(socket, "sign-in.take", { signIn: "never sent" }), /The assistant engine cannot be reached right now\./);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(heard, "");
  chmodSync(open, 0o700);
  assert.equal(await answersSocket(socket), true, "the same socket in a closed folder of our own is reached");
});
