import assert from "node:assert/strict";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { firstConfiguration, parseConfiguration, readConfiguration, writeFirstConfiguration } from "../src/configuration.ts";
import { homePaths, prepareHome } from "../src/home.ts";
import { hostLocale } from "../krun/machine.ts";
import { STAND_IN_ASSISTANT, testDir } from "./support/home.ts";

const minimal = { engineMachine: { kind: "krun" }, assistantEngine: { code: STAND_IN_ASSISTANT } };

test("a configuration with only the machine's kind and the assistant engine's code takes the defaults", () => {
  assert.deepEqual(parseConfiguration(minimal, "/h"), {
    engineMachine: { kind: "krun" },
    connectionEngine: { gallery: "https://gallery.yourcanvas.ai/" },
    account: { address: "https://account.yourcanvas.ai" },
    connect: { acme: "https://acme-v02.api.letsencrypt.org/directory" },
    assistantEngine: { code: STAND_IN_ASSISTANT, home: "/h/assistant-engine", agentVm: null },
    frontDoor: { port: 7443, network: false, names: [], client: null, cert: null, key: null },
  });
});

test("the engine machine's own settings are kept for its kind to read", () => {
  const parsed = parseConfiguration({ ...minimal, engineMachine: { kind: "krun", memoryMb: 2560 } }, "/h");
  assert.deepEqual(parsed.engineMachine, { kind: "krun", memoryMb: 2560 });
});

test("a wrong configuration is refused in a sentence that names the setting", () => {
  const refused = (file: unknown, words: RegExp) => assert.throws(() => parseConfiguration(file, "/h"), words);
  refused({ ...minimal, docker: {} }, /^Error: docker is not a setting the supervisor knows\.$/);
  refused({ assistantEngine: minimal.assistantEngine }, /engineMachine must be an object with its kind/);
  refused({ ...minimal, engineMachine: { kind: "" } }, /engineMachine\.kind must name the kind/);
  refused({ ...minimal, assistantEngine: { code: "relative/path" } }, /assistantEngine\.code must be an absolute path/);
  refused({ ...minimal, assistantEngine: { code: "/nowhere" } }, /assistantEngine\.code has no src\/main\.ts/);
  refused({ ...minimal, assistantEngine: { ...minimal.assistantEngine, port: 1 } }, /assistantEngine\.port is not a setting/);
  refused({ ...minimal, frontDoor: { port: 70000 } }, /frontDoor\.port must be a number from 1 to 65535/);
  refused({ ...minimal, frontDoor: { network: "yes" } }, /frontDoor\.network must be true or false/);
  refused({ ...minimal, frontDoor: { names: ["pi4.local:7443"] } }, /frontDoor\.names must be a list of host names/);
  refused({ ...minimal, frontDoor: { client: "dist" } }, /frontDoor\.client must be an absolute path/);
  refused({ ...minimal, frontDoor: { names: ["home.example.com"], cert: "/c.pem" } }, /frontDoor\.cert and frontDoor\.key go together/);
  refused({ ...minimal, frontDoor: { cert: "/c.pem", key: "/k.pem" } }, /frontDoor\.cert needs frontDoor\.names to start with the host name/);
  refused({ ...minimal, frontDoor: { names: ["192.168.1.20"], cert: "/c.pem", key: "/k.pem" } }, /frontDoor\.cert needs frontDoor\.names to start with the host name/);
  refused({ ...minimal, frontDoor: { names: ["home.example.com"], cert: "c.pem", key: "/k.pem" } }, /frontDoor\.cert must be an absolute path/);
  refused({ ...minimal, connectionEngine: { catalogue: "packages" } }, /^Error: connectionEngine\.catalogue is not a setting the supervisor knows\.$/);
});

test("a home gets a first configuration once, with the host's language and time zone written in, readable by its owner only, and a broken one is named with its file", (t) => {
  const home = path.join(testDir(t), "home");
  prepareHome(home);
  assert.throws(() => readConfiguration(home), /There is no configuration at .*supervisor\.json\. Run: install/);
  assert.equal(writeFirstConfiguration(home, STAND_IN_ASSISTANT), true);
  assert.equal(writeFirstConfiguration(home, "/elsewhere"), false);
  const file = homePaths(home).configuration;
  assert.equal(statSync(file).mode & 0o077, 0);
  assert.deepEqual(readConfiguration(home).engineMachine, { kind: "krun", ...hostLocale() }, "the host's language and zone, fixed from now on");
  assert.equal(JSON.parse(readFileSync(file, "utf8")).assistantEngine.code, STAND_IN_ASSISTANT);
  writeFileSync(file, "{");
  assert.throws(() => readConfiguration(home), /is not valid JSON/);
  writeFileSync(file, JSON.stringify({ ...minimal, frontDoor: { port: 0 } }));
  assert.throws(() => readConfiguration(home), /^Error: In .*supervisor\.json: frontDoor\.port must be/);
});

test("a first configuration keeps the build folders prepare used (YCE_MACHINE, YCE_AGENTVM), since the job runs without them", (t) => {
  const home = path.join(testDir(t), "home");
  prepareHome(home);
  assert.equal(writeFirstConfiguration(home, STAND_IN_ASSISTANT, { YCE_MACHINE: "/try/machine", YCE_AGENTVM: "/try/agentvm" }), true);
  const first = JSON.parse(readFileSync(homePaths(home).configuration, "utf8"));
  assert.equal(first.engineMachine.built, "/try/machine");
  assert.equal(first.assistantEngine.agentVm, "/try/agentvm");
  const other = path.join(testDir(t), "other");
  prepareHome(other);
  writeFirstConfiguration(other, STAND_IN_ASSISTANT, {});
  const plain = JSON.parse(readFileSync(homePaths(other).configuration, "utf8"));
  assert.equal(plain.engineMachine.built, undefined);
  assert.equal(plain.assistantEngine.agentVm, null);
});

test("a first configuration takes other ports when given, for a second home on one host", () => {
  const first = firstConfiguration(STAND_IN_ASSISTANT, {}, null, { port: 7543, enginePort: 7210 });
  const parsed = parseConfiguration(first, "/h");
  assert.equal(parsed.frontDoor.port, 7543);
  assert.equal(parsed.engineMachine.port, 7210);
  const plain = firstConfiguration(STAND_IN_ASSISTANT, {}, null);
  assert.equal(plain.frontDoor.port, 7443);
  assert.equal(plain.frontDoor.network, true, "a home on this Mac is also the home server of a phone: open to the home network");
  assert.deepEqual(plain.frontDoor.names, [], "names worked out at each start (src/home-network.ts)");
  assert.equal(plain.engineMachine.port, undefined, "the engine machine's own default");
});

test("a first configuration lists no sources: the connection engine's catalogue is the gallery's, and a person adds sources there", () => {
  const first = firstConfiguration(STAND_IN_ASSISTANT, {}, null);
  assert.equal(first.connectionEngine, undefined);
  assert.deepEqual(parseConfiguration(first, "/h").connectionEngine, { gallery: "https://gallery.yourcanvas.ai/" });
});

test("a configuration that still lists sources is refused like any unknown setting", () => {
  const old = { ...minimal, connectionEngine: { packages: ["packages/reddit", "packages/x", "packages/gmail"] } };
  assert.throws(() => parseConfiguration(old, "/h"), /^Error: connectionEngine\.packages is not a setting the supervisor knows\.$/);
});
