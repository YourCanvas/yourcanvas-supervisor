import { readFileSync } from "node:fs";
import path from "node:path";
import type { test } from "node:test";
import { homePaths } from "../../src/home.ts";
import type { Wait } from "../../src/kept.ts";
import { startSupervisor } from "../../src/supervisor.ts";
import { testConfiguration, testDir } from "./home.ts";
import { standInMachine } from "./stand-in-machine.ts";

export async function supervised(t: test.TestContext, machineOptions: Parameters<typeof standInMachine>[1] = {}, frontDoor: Record<string, unknown> = {}, restartWait?: Wait, health?: { everyMs: number }) {
  const dir = testDir(t);
  const home = path.join(dir, "home");
  const machine = standInMachine(dir, machineOptions);
  const configuration = testConfiguration(dir, frontDoor);
  const supervisor = await startSupervisor({ home, configuration, machine, restartWait, health });
  t.after(() => supervisor.stop());
  const running = async () => {
    const s = await supervisor.state();
    return s.connectionEngine.state === "running" && s.assistantEngine.state === "running";
  };
  return { dir, home, port: configuration.frontDoor.port, machine, supervisor, running, log: () => readFileSync(homePaths(home).log, "utf8") };
}
