import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ask } from "../../src/control.ts";
import { homePaths } from "../../src/home.ts";
import { sealedPath } from "@yourcanvas/protocol/sealed";
import { assistantSocket } from "@yourcanvas/protocol/socket-folder";
import { startSupervisor, type Supervisor } from "../../src/supervisor.ts";
import { assistantCode } from "../../krun/test/support.ts";
import { testConfiguration, until } from "../support/home.ts";
import { standInMachine } from "../support/stand-in-machine.ts";

const TOKEN = `sk-proj-${randomBytes(24).toString("hex")}`;
const PASSWORD = `heavy ${randomBytes(4).toString("hex")}`;

const engine = (home: string, command: string, input: unknown = {}) =>
  new Promise<any>((resolve, reject) => {
    let text = "";
    const c = net.connect(assistantSocket(home), () => c.write(`${JSON.stringify({ command, input })}\n`));
    c.on("data", (d) => {
      text += d;
      if (text.includes("\n")) (c.destroy(), resolve(JSON.parse(text.slice(0, text.indexOf("\n")))));
    });
    c.on("error", reject);
  });

const holding = (dir: string, text: string) =>
  readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name)).filter((f) => readFileSync(f).includes(text));

test("the real assistant engine reads its sign-in and device key sealed with the key over the pipe, after a restart and an unlock too, and plain again once it is off", { timeout: 300_000 }, async (t) => {
  // Short: a Unix socket's path has at most 104 bytes on macOS.
  const dir = mkdtempSync(path.join(os.homedir(), ".cache", "yct-e-"));
  let supervisor: Supervisor | undefined;
  t.after(async () => {
    await supervisor?.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  const code = assistantCode(dir);
  const home = path.join(dir, "home");
  const configuration = testConfiguration(dir);
  configuration.assistantEngine.code = code;
  const ae = configuration.assistantEngine.home;
  const socket = homePaths(home).socket;
  const start = async () => (supervisor = await startSupervisor({ home, configuration, machine: standInMachine(dir) }));
  const log = () => readFileSync(homePaths(home).log, "utf8");
  const running = async () => {
    const s = await supervisor!.state();
    return s.connectionEngine.state === "running" && s.assistantEngine.state === "running";
  };
  const signedIn = async () => (await engine(ae, "sign-in.status")).data.signIns.find((s: { harness: string }) => s.harness === "codex").state;

  await start();
  await until(running);
  await until(() => log().includes("The assistant engine's key is on the connection engine's key list."));
  const key = (await engine(ae, "key.get")).data.publicKey;
  const taken = await engine(ae, "sign-in.take", { harness: "codex", signIn: { auth_mode: "apikey", OPENAI_API_KEY: TOKEN } });
  assert.equal(taken.ok, true, JSON.stringify(taken));
  assert.ok(existsSync(path.join(ae, "sign-in-codex.json")));

  const on = await ask(socket, "encrypt-on", 30_000, { password: PASSWORD });
  assert.equal(on?.ok, true, on?.error ?? "");
  const { phrase, ask: two } = on!.answer as { phrase: string[]; ask: [number, number] };
  const confirmed = await ask(socket, "encrypt-on-confirm", 120_000, { words: two.map((n) => phrase[n - 1]) });
  assert.equal(confirmed?.ok, true, confirmed?.error ?? "");
  for (const file of ["sign-in-codex.json", "device-key.json"]) {
    assert.equal(existsSync(path.join(ae, file)), false);
    assert.ok(existsSync(sealedPath(path.join(ae, file))));
  }
  assert.deepEqual(holding(dir, TOKEN), []);
  await until(running);
  assert.equal(await signedIn(), "present");
  assert.equal((await engine(ae, "key.get")).data.publicKey, key, "its key, read sealed");

  await supervisor!.stop();
  await start();
  assert.equal((await supervisor!.state()).assistantEngine.state, "stopped");
  const unlocked = await ask(socket, "unlock", 120_000, { password: PASSWORD });
  assert.equal(unlocked?.ok, true, unlocked?.error ?? "");
  await until(running);
  assert.equal(await signedIn(), "present");
  assert.equal((await engine(ae, "key.get")).data.publicKey, key, "the same key after the restart");

  const off = await ask(socket, "encrypt-off", 120_000, { password: PASSWORD });
  assert.equal(off?.ok, true, off?.error ?? "");
  await until(running);
  assert.equal(await signedIn(), "present");
  assert.equal(JSON.parse(readFileSync(path.join(ae, "sign-in-codex.json"), "utf8")).OPENAI_API_KEY, TOKEN);
  assert.deepEqual(holding(dir, PASSWORD), []);
  assert.deepEqual(holding(dir, phrase.join(" ")), []);
});
