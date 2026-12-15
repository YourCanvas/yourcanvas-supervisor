import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { STOP_GRACE_MS, type ConnectionEngineStart, type EngineMachine, type RunningMachine } from "../../src/engine-machine.ts";

const ENGINE = fileURLToPath(new URL("../stand-ins/connection-engine.ts", import.meta.url));

export interface StandInMachine extends EngineMachine {
  starts: { request: ConnectionEngineStart; child: ChildProcess }[];
}

export function standInMachine(dir: string, { lateMs = 0, stopMs = 0, port: fixed, startWhen }: { lateMs?: number; stopMs?: number; port?: number; startWhen?: Promise<void> } = {}): StandInMachine {
  const events = path.join(dir, "events");
  const starts: StandInMachine["starts"] = [];
  return {
    kind: "stand-in",
    starts,
    ...(fixed === undefined ? {} : { fixedAddress: `http://127.0.0.1:${fixed}` }),
    async start(request, signal) {
      if (startWhen) {
        await startWhen;
        signal.throwIfAborted();
      }
      const portFile = path.join(dir, `port-${starts.length}`);
      rmSync(portFile, { force: true });
      const child = spawn(process.execPath, [ENGINE, `--host-key=${request.hostKey}`, "--port-file", portFile, "--events", events, "--late-ms", String(lateMs), "--stop-ms", String(stopMs), ...(fixed === undefined ? [] : ["--port", String(fixed)])], { stdio: "inherit" });
      starts.push({ request, child });
      const exited = new Promise<string>((resolve) => child.once("exit", (code, signal) => resolve(signal ? `It was ended by ${signal}.` : `It exited with code ${code}.`)));
      let gone = false;
      void exited.then(() => (gone = true));
      while (!existsSync(portFile) && !gone) {
        if (signal.aborted) {
          child.kill("SIGKILL");
          await exited;
          throw new Error("The stand-in machine gave up starting.");
        }
        await sleep(20);
      }
      const port = gone ? 1 : Number(readFileSync(portFile, "utf8"));
      const running: RunningMachine = {
        address: `http://127.0.0.1:${port}`,
        exited,
        async stop() {
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
          const late = setTimeout(() => child.kill("SIGKILL"), STOP_GRACE_MS);
          await exited;
          clearTimeout(late);
        },
      };
      return running;
    },
  };
}

export interface Reached { method: string; url: string; headers: Record<string, string>; body: string }

export const reached = (dir: string): Reached[] =>
  existsSync(path.join(dir, "requests")) ? readFileSync(path.join(dir, "requests"), "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
