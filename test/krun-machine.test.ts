import assert from "node:assert/strict";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ConfigurationError, firstConfiguration, parseConfiguration } from "../src/configuration.ts";
import { CONNECTION_ENGINE, exitSentence, krunMachine, krunSettings } from "../src/krun-machine.ts";
import { machinePaths } from "../krun/machine.ts";
import { freePort } from "../krun/test/support.ts";
import { STAND_IN_ASSISTANT, testDir } from "./support/home.ts";
import { newKey } from "../src/signing.ts";

const HOST_KEY = newKey().publicKey;

const LAUNCHER = fileURLToPath(new URL("../krun/test/stand-ins/launcher.ts", import.meta.url));
const VMNET = fileURLToPath(new URL("../krun/test/stand-ins/vmnet-helper.ts", import.meta.url));

function standInEngine(dir: string): string {
  const code = path.join(dir, "engine");
  mkdirSync(path.join(code, "src"), { recursive: true });
  writeFileSync(path.join(code, "src", "main.ts"), "");
  return code;
}

test("the krun kind's settings: defaults, the profiles' language and time zone, and a wrong or unknown one refused in a sentence", () => {
  const s = krunSettings({ kind: "krun" }, "/sv", 16 * 1024 ** 3);
  assert.deepEqual(s, {
    built: path.join(os.homedir(), ".cache/yce-machine"), code: CONNECTION_ENGINE, data: "/sv/engine-machine/data.img", port: 7110, cpus: 4, memoryMiB: 4096,
    language: undefined, timeZone: undefined,
  });
  assert.equal(krunSettings({ kind: "krun" }, "/sv", 3788 * 1024 ** 2).memoryMiB, 2048, "a home server of 4 GB, such as a Raspberry Pi 4");
  assert.equal(krunSettings({ kind: "krun", memoryMiB: 3072 }, "/sv", 3788 * 1024 ** 2).memoryMiB, 3072, "the configuration's own wins");
  const dutch = krunSettings({ kind: "krun", language: "nl-NL", timeZone: "Europe/Amsterdam" }, "/sv");
  assert.equal(dutch.language, "nl-NL");
  assert.equal(dutch.timeZone, "Europe/Amsterdam");
  assert.equal(krunSettings({ kind: "krun", language: "nl", timeZone: "UTC" }, "/sv").language, "nl");
  for (const language of ["Dutch", "nl_NL", "nl-nl", "en-US-u-hc-h23", "", 5]) {
    assert.throws(() => krunSettings({ kind: "krun", language }, "/sv"), /engineMachine\.language must be a language tag such as "nl-NL"/, String(language));
  }
  for (const timeZone of ["Mars/Olympus", "+01:00", "Europe Amsterdam", "", 1]) {
    assert.throws(() => krunSettings({ kind: "krun", timeZone }, "/sv"), /engineMachine\.timeZone must be a time zone such as "Europe\/Amsterdam"/, String(timeZone));
  }
  assert.throws(() => krunSettings({ kind: "krun", image: "x" }, "/sv"), (e: Error) => e instanceof ConfigurationError && /engineMachine\.image is not a setting/.test(e.message));
  assert.throws(() => krunSettings({ kind: "krun", testGalleryKeys: ["x"] }, "/sv"), /engineMachine\.testGalleryKeys is not a setting/, "no configuration gives the engine a test gallery key");
  assert.throws(() => krunSettings({ kind: "krun", data: "disk.img" }, "/sv"), /engineMachine\.data must be an absolute path/);
  assert.equal(CONNECTION_ENGINE, path.resolve(fileURLToPath(new URL("../..", import.meta.url)), "yourcanvas-connection-engine"), "beside this supervisor: in a package or a runtime, and beside a checkout");
  assert.equal(krunSettings({ kind: "krun", code: "/opt/engine" }, "/sv").code, "/opt/engine");
  assert.throws(() => krunSettings({ kind: "krun", port: 0 }, "/sv"), /engineMachine\.port must be a whole number from 1 to 65535/);
  assert.equal(exitSentence({ code: 3, signal: null }), "The engine machine's data disk is in use by another engine machine.");
  assert.equal(exitSentence({ code: null, signal: "SIGKILL" }), "The engine machine was ended by SIGKILL.");
});

test("the krun kind keeps the interface: its address, the host key and the configured language and time zone in the guest, a stop, and its exit as a sentence", async (t) => {
  const d = testDir(t);
  const built = path.join(d, "built");
  mkdirSync(path.join(built, "bin"), { recursive: true });
  symlinkSync(LAUNCHER, path.join(built, "bin", "yce-machine-launch"));
  writeFileSync(path.join(built, "engine-root.img"), "");
  const port = await freePort();
  const machine = krunMachine({ kind: "krun", built, code: standInEngine(d), port, language: "nl-NL", timeZone: "Europe/Amsterdam" }, path.join(d, "home"), { kvm: LAUNCHER, networkHelper: { kind: "vmnet-helper", path: VMNET } });
  assert.equal(machine.kind, "krun");
  const running = await machine.start({ hosts: ["localhost:7443"], logins: path.join(d, "logins.sock"), hostKey: HOST_KEY }, new AbortController().signal);
  t.after(() => running.stop());
  assert.equal(running.address, `http://127.0.0.1:${port}`);
  const env = await (await fetch(`${running.address}/env`)).json();
  assert.equal(env.LANG, "nl_NL.UTF-8", "the configured language, not the host's");
  assert.equal(env.TZ, "Europe/Amsterdam");
  assert.equal(env.YCE_HOST_KEY, HOST_KEY, "the guest's init makes it --host-key");
  await running.stop();
  assert.equal(await running.exited, "The engine machine stopped.");
});

test("from a default configuration the connection engine in the machine gets no test gallery key: it trusts the gallery's own", async (t) => {
  const d = testDir(t);
  const built = path.join(d, "built");
  mkdirSync(path.join(built, "bin"), { recursive: true });
  symlinkSync(LAUNCHER, path.join(built, "bin", "yce-machine-launch"));
  writeFileSync(path.join(built, "engine-root.img"), "");
  const home = path.join(d, "home");
  const first = firstConfiguration(STAND_IN_ASSISTANT, { YCE_MACHINE: built }, null);
  const configuration = parseConfiguration({ ...first, engineMachine: { ...first.engineMachine, port: await freePort(), code: standInEngine(d) } }, home);
  const machine = krunMachine(configuration.engineMachine, home, { kvm: LAUNCHER, networkHelper: { kind: "vmnet-helper", path: VMNET } });
  const running = await machine.start({ hosts: ["localhost:7443"], logins: path.join(d, "logins.sock"), hostKey: HOST_KEY }, new AbortController().signal);
  t.after(() => running.stop());
  const args: string[] = JSON.parse(readFileSync(`${machinePaths(path.join(home, "engine-machine")).consolePipe}.args`, "utf8"));
  const env = args.flatMap((a, i) => (a === "--env" ? [args[i + 1]!.slice(0, args[i + 1]!.indexOf("="))] : []));
  assert.deepEqual(env.sort(), ["LANG", "TZ", "YCE_ALLOW_HOSTS", "YCE_HOST_KEY", "YCE_MODE", "YCE_NET_GW", "YCE_NET_PREFIX", "YCE_PORT"]);
  assert.ok(!args.some((a) => /GALLERY|gallery-key/i.test(a)));
});
