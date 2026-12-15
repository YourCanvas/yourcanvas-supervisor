import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { NO_HOME } from "../src/command.ts";
import { COMMANDS, NO_HOME_HELP, OVERVIEW, parseCommandLine } from "../src/help.ts";

const MAIN = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
const names = Object.keys(COMMANDS);

function flags(text: string, section: string): string[] {
  const at = text.split("\n").indexOf(section);
  if (at < 0) return [];
  const lines = text.split("\n").slice(at + 1);
  const body = lines.slice(0, lines.findIndex((line) => !line.startsWith("  ")) >>> 0);
  return body.flatMap((line) => /^  (?:(-[a-z]), )?(--[a-z-]+)/.exec(line)?.slice(1).filter((f): f is string => !!f) ?? []);
}

test("every command main.ts dispatches has help, and every command with help is dispatched", () => {
  const dispatched = new Set([...MAIN.matchAll(/command === "([a-z-]+)"/g)].map((m) => m[1]));
  assert.deepEqual([...dispatched].sort(), names.filter((n) => n !== "help").sort());
  for (const name of names.filter((n) => n !== "help")) assert.match(OVERVIEW, new RegExp(`^  ${name} +[A-Z]`, "m"), `${name} in the overview`);
});

test("each command parses exactly the options its help names, and its usage names no other", () => {
  for (const [name, spec] of Object.entries(COMMANDS)) {
    const parsed = Object.entries(spec.options).flatMap(([n, o]) => [`--${n}`, ...(o.short ? [`-${o.short}`] : [])]);
    const helped = flags(spec.help, "Options");
    assert.deepEqual(helped.filter((f) => f !== "--help" && f !== "-h").sort(), parsed.sort(), name);
    if (name !== "help") assert.ok(helped.includes("--help") && helped.includes("-h"), `${name} names -h, --help`);
    const usage = spec.help.slice(0, spec.help.indexOf("\n\n"));
    for (const flag of usage.match(/(?<![a-z])--?[a-z-]+/g) ?? []) assert.ok(parsed.includes(flag), `${name}'s usage names ${flag}`);
  }
});

test("all help fits an 80-column terminal", () => {
  for (const [name, text] of [["overview", OVERVIEW], ["no home", NO_HOME_HELP], ["no home line", NO_HOME], ...names.map((n) => [n, COMMANDS[n]!.help])] as const) {
    for (const line of text.split("\n")) assert.ok(line.length <= 80, `${name}: ${line}`);
  }
});

test("help: no command, help, -h and --help give the overview; help <command> and <command> --help give its own", () => {
  for (const argv of [[], ["help"], ["-h"], ["--help"], ["--home", "/x"], ["--home=/x", "--help", "status"]]) assert.deepEqual(parseCommandLine(argv), { help: OVERVIEW }, argv.join(" "));
  for (const name of names) {
    assert.deepEqual(parseCommandLine(["help", name]), { help: COMMANDS[name]!.help });
    assert.deepEqual(parseCommandLine([name, "--help"]), { help: COMMANDS[name]!.help });
    assert.deepEqual(parseCommandLine([name, "--bogus", "-h"]), { help: COMMANDS[name]!.help }, "help wins over a wrong line");
  }
  assert.deepEqual(parseCommandLine(["save-login", "-h"]), { help: COMMANDS["save-login"]!.help }, "before its required option");
  assert.deepEqual(parseCommandLine(["--home", "/x", "status", "-h"]), { help: COMMANDS.status!.help });
});

test("a wrong command line says what is wrong and where its help is, in the exact lines", () => {
  const error = (...argv: string[]) => (parseCommandLine(argv) as { error: string }).error;
  assert.equal(error("foo"), 'Unknown command "foo".\nRun "yourcanvas help" to see the available commands.');
  assert.equal(error("help", "foo"), 'Unknown command "foo".\nRun "yourcanvas help" to see the available commands.');
  assert.equal(error("constructor"), 'Unknown command "constructor".\nRun "yourcanvas help" to see the available commands.');
  assert.equal(error("--bogus"), 'Unknown option "--bogus".\nRun "yourcanvas help" to see the available options.');
  assert.equal(error("--json", "status"), 'Unknown option "--json".\nRun "yourcanvas help" to see the available options.');
  assert.equal(error("status", "--bogus"), 'Unknown option "--bogus" for "status".\nRun "yourcanvas help status" to see its options.');
  assert.equal(error("status", "--remove"), 'Unknown option "--remove" for "status".\nRun "yourcanvas help status" to see its options.');
  assert.equal(error("logs", "--phrase"), 'Unknown option "--phrase" for "logs".\nRun "yourcanvas help logs" to see its options.');
  assert.equal(error("status", "-f"), 'Unknown option "-f" for "status".\nRun "yourcanvas help status" to see its options.');
  assert.equal(error("status", "-undefined"), 'Unknown option "-undefined" for "status".\nRun "yourcanvas help status" to see its options.');
  assert.equal(error("status", "--json=yes"), 'Unknown option "--json=yes" for "status".\nRun "yourcanvas help status" to see its options.');
  assert.equal(error("status", "--constructor"), 'Unknown option "--constructor" for "status".\nRun "yourcanvas help status" to see its options.');
  assert.equal(error("--home"), 'Option "--home" needs a value.\nRun "yourcanvas help" to see the available options.');
  assert.equal(error("save-login", "--account"), 'Option "--account" needs a value.\nRun "yourcanvas help save-login" to see its options.');
  assert.equal(error("save-login", "--account", "--home", "/x"), 'Option "--account" needs a value.\nRun "yourcanvas help save-login" to see its options.');
  assert.equal(error("status", "--home="), 'Option "--home" needs a value.\nRun "yourcanvas help status" to see its options.');
  assert.equal(error("status", "extra"), 'Unexpected argument "extra" for "status".\nRun "yourcanvas help status" for usage.');
  assert.equal(error("help", "status", "logs"), 'Unexpected argument "logs" for "help".\nRun "yourcanvas help help" for usage.');
  assert.equal(error("encrypt"), '"encrypt" needs a subcommand (on, off, or status).\nRun "yourcanvas help encrypt" for details.');
  assert.equal(error("encrypt", "maybe"), 'Unknown subcommand "maybe" for "encrypt" (use on, off, or status).\nRun "yourcanvas help encrypt" for details.');
  assert.equal(error("encrypt", "on", "now"), 'Unexpected argument "now" for "encrypt".\nRun "yourcanvas help encrypt" for usage.');
  assert.equal(error("save-login"), '"save-login" requires --account <id>.\nRun "yourcanvas help save-login" for usage.');
});

test("a right command line gives the command, its own options and its arguments as typed", () => {
  assert.deepEqual(parseCommandLine(["logs", "-f", "--home", "/x"]), { command: "logs", values: { follow: true, home: "/x" }, positionals: [], args: ["-f", "--home", "/x"] });
  assert.deepEqual(parseCommandLine(["--home", "/x", "encrypt", "status"]), { command: "encrypt", values: { home: "/x" }, positionals: ["status"], args: ["--home", "/x", "status"] });
  assert.deepEqual(parseCommandLine(["update", "--fetch-only", "--version=0.0.38", "--from", "./releases"]).valueOf(), {
    command: "update", values: { "fetch-only": true, version: "0.0.38", from: "./releases" }, positionals: [], args: ["--fetch-only", "--version=0.0.38", "--from", "./releases"],
  });
  assert.deepEqual(parseCommandLine(["save-login", "--account", "gmail-work"]), { command: "save-login", values: { account: "gmail-work" }, positionals: [], args: ["--account", "gmail-work"] });
});
