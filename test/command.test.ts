import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { commandScript, NO_HOME, PROFILE_LINES, putCommandOnPath } from "../src/command.ts";
import { NO_HOME_HELP } from "../src/help.ts";
import { defaultHome } from "../src/home.ts";
import { testDir } from "./support/home.ts";

const SCRIPT_HASH = "28b8b6ef19849def14c9f3cbf7de13bbd180c61ffebc993275660cd1de861ba7";

test("yourcanvas runs the home's release through current, and says so when this computer has no home", (t) => {
  const dir = testDir(t);
  const place = path.join(dir, "it's runtime");
  const script = path.join(dir, "yourcanvas");
  writeFileSync(script, commandScript(place), { mode: 0o755 });
  const said = (() => {
    try {
      execFileSync(script, ["status"], { stdio: "pipe" });
      return undefined;
    } catch (error) {
      return { code: (error as { status: number }).status, err: String((error as { stderr: Buffer }).stderr) };
    }
  })();
  assert.deepEqual(said, { code: 3, err: `${NO_HOME}\n` });
  const run = (...args: string[]) => {
    const r = spawnSync(script, args, { encoding: "utf8" });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const help = { code: 0, out: `${NO_HOME_HELP}\n`, err: "" };
  for (const args of [[], ["help"], ["-h"], ["--help"], ["help", "status"], ["save-login", "--help"], ["logs", "-f", "-h"]]) assert.deepEqual(run(...args), help, args.join(" "));
  const noHome = { code: 3, out: "", err: `${NO_HOME}\n` };
  for (const args of [["status"], ["encrypt", "on"], ["--home", "/x", "status"]]) assert.deepEqual(run(...args), noHome, args.join(" "));
  const unknown = { code: 2, out: "", err: 'Unknown command "foo".\nRun "yourcanvas help" to see the available commands.\n' };
  assert.deepEqual([run("foo"), run("help", "foo"), run("foo", "--help")], [unknown, unknown, unknown]);
  assert.deepEqual(run("stat"), { ...unknown, err: unknown.err.replace("foo", "stat") }, "a part of a name is no name");
  assert.deepEqual(run("--bogus"), { code: 2, out: "", err: 'Unknown option "--bogus".\nRun "yourcanvas help" to see the available options.\n' });
  mkdirSync(path.join(place, "1.2.3"), { recursive: true });
  writeFileSync(path.join(place, "1.2.3", "yourcanvas"), '#!/bin/sh\necho "release 1.2.3: $*"\n');
  chmodSync(path.join(place, "1.2.3", "yourcanvas"), 0o755);
  execFileSync("ln", ["-s", "1.2.3", path.join(place, "current")]);
  assert.equal(execFileSync(script, ["logs", "-f"], { encoding: "utf8" }), "release 1.2.3: logs -f\n");
});

test("the command goes on PATH for the default home only; on a Mac once in .zprofile, and .bash_profile when there is one", (t) => {
  const user = testDir(t);
  const place = path.join(user, "runtime");
  assert.equal(putCommandOnPath({ home: path.join(user, "a test's home"), place, platform: "darwin", user }), undefined);
  assert.equal(existsSync(path.join(user, ".local")), false, "a test's home changes nothing");
  writeFileSync(path.join(user, ".zprofile"), "eval something\n");
  const home = defaultHome("darwin");
  assert.match(putCommandOnPath({ home, place, platform: "darwin", user })!, /\.local\/bin: it works in a new terminal/);
  putCommandOnPath({ home, place, platform: "darwin", user });
  assert.equal(readFileSync(path.join(user, ".zprofile"), "utf8"), `eval something\n${PROFILE_LINES}`, "once");
  assert.equal(existsSync(path.join(user, ".bash_profile")), false);
  assert.equal(readFileSync(path.join(user, ".local", "bin", "yourcanvas"), "utf8"), commandScript(place));
  const linux = testDir(t);
  putCommandOnPath({ home: defaultHome("linux"), place, platform: "linux", user: linux });
  assert.deepEqual([existsSync(path.join(linux, ".local", "bin", "yourcanvas")), existsSync(path.join(linux, ".zprofile"))], [true, false]);
});

test("the command's script is the desktop app's, to the byte: the same hash is in yourcanvas-client's test/command.test.ts", () => {
  assert.equal(createHash("sha256").update(commandScript("/place")).digest("hex"), SCRIPT_HASH);
});

test("the command on PATH is renewed where it is ours, and a file of the person's own stays", (t) => {
  const user = testDir(t);
  const place = path.join(user, "runtime");
  const file = path.join(user, ".local", "bin", "yourcanvas");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "#!/bin/sh\n# Your Canvas: its command, yourcanvas\necho an older one\n");
  assert.match(putCommandOnPath({ home: defaultHome("linux"), place, platform: "linux", user })!, /it works in a new terminal/);
  assert.equal(readFileSync(file, "utf8"), commandScript(place));
  writeFileSync(file, "#!/bin/sh\necho my own\n");
  assert.equal(putCommandOnPath({ home: defaultHome("linux"), place, platform: "linux", user }), undefined);
  assert.equal(readFileSync(file, "utf8"), "#!/bin/sh\necho my own\n");
});
