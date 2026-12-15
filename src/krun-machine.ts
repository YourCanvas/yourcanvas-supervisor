import { existsSync } from "node:fs";
import { homedir, totalmem } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { machineUrl, startMachine, type Exit, type HostService, type NetworkHelper } from "../krun/machine.ts";
import { ConfigurationError, type Configuration } from "./configuration.ts";
import type { EngineMachine, RunningMachine } from "./engine-machine.ts";
import { CannotStart } from "./kept.ts";
import { isTimeZone } from "@yourcanvas/protocol/format/templates";

export const CONNECTION_ENGINE = path.resolve(fileURLToPath(new URL("../..", import.meta.url)), "yourcanvas-connection-engine");

interface KrunSettings {
  built: string;
  code: string;
  data: string;
  port: number;
  cpus: number;
  memoryMiB: number;
  language: string | undefined;
  timeZone: string | undefined;
}

const KNOWN = ["kind", "built", "code", "data", "port", "cpus", "memoryMiB", "language", "timeZone"];

const isLanguage = (value: unknown) => typeof value === "string" && /^[a-z]{2,3}(-([A-Z]{2}|[0-9]{3}))?$/.test(value)
  && Intl.getCanonicalLocales(value)[0] === value;

const isZone = (value: unknown) => typeof value === "string" && isTimeZone(value);

const SMALL_HOST_MIB = 2048;

export function krunSettings(settings: Configuration["engineMachine"], home: string, total = totalmem()): KrunSettings {
  for (const key of Object.keys(settings)) {
    if (!KNOWN.includes(key)) throw new ConfigurationError(`engineMachine.${key} is not a setting of the krun engine machine.`);
  }
  const file = (name: "built" | "code" | "data", fallback: string) => {
    const value = settings[name] ?? fallback;
    if (typeof value !== "string" || !path.isAbsolute(value)) throw new ConfigurationError(`engineMachine.${name} must be an absolute path.`);
    return path.normalize(value);
  };
  const number = (name: "port" | "cpus" | "memoryMiB", fallback: number, min: number, max: number) => {
    const value = settings[name] ?? fallback;
    if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) {
      throw new ConfigurationError(`engineMachine.${name} must be a whole number from ${min} to ${max}.`);
    }
    return value as number;
  };
  const optional = (name: "language" | "timeZone", valid: (value: unknown) => boolean, what: string) => {
    const value = settings[name];
    if (value !== undefined && !valid(value)) throw new ConfigurationError(`engineMachine.${name} must be ${what}.`);
    return value as string | undefined;
  };
  return {
    built: file("built", path.join(homedir(), ".cache", "yce-machine")),
    code: file("code", CONNECTION_ENGINE),
    data: file("data", path.join(home, "engine-machine", "data.img")),
    port: number("port", 7110, 1, 65535),
    cpus: number("cpus", 4, 1, 16),
    memoryMiB: number("memoryMiB", total < 8 * 1024 ** 3 ? SMALL_HOST_MIB : 4096, 1024, 65536),
    language: optional("language", isLanguage, 'a language tag such as "nl-NL"'),
    timeZone: optional("timeZone", isZone, 'a time zone such as "Europe/Amsterdam"'),
  };
}

export function exitSentence({ code, signal }: Exit): string {
  if (signal) return `The engine machine was ended by ${signal}.`;
  if (code === 0) return "The engine machine stopped.";
  if (code === 1) return "The connection engine in the engine machine ended by itself.";
  if (code === 3) return "The engine machine's data disk is in use by another engine machine.";
  if (code === 124) return "The engine machine did not stop in 90 seconds and was ended.";
  if (code === 125) return "The engine machine could not be set up; its console.log says why.";
  return `The engine machine ended with code ${code}.`;
}

export function machineFor(configuration: Configuration, home: string, test: KrunTest = {}): EngineMachine {
  const { kind } = configuration.engineMachine;
  if (kind !== "krun") throw new ConfigurationError(`There is no engine machine of the kind ${JSON.stringify(kind)}; the kind is krun.`);
  return krunMachine(configuration.engineMachine, home, test);
}

export interface KrunTest {
  kvm?: string;
  networkHelper?: NetworkHelper;
  hostServices?: HostService[];
  testGalleryKeys?: readonly string[];
}

export function krunMachine(settings: Configuration["engineMachine"], home: string, test: KrunTest = {}): EngineMachine {
  const s = krunSettings(settings, home);
  const dir = path.join(home, "engine-machine");
  return {
    kind: "krun",
    data: s.data,
    fixedAddress: machineUrl(s.port),
    async start({ hosts, logins, hostKey }, signal) {
      const kvm = test.kvm ?? (process.platform === "linux" ? "/dev/kvm" : undefined);
      if (kvm && !existsSync(kvm)) throw new CannotStart(`This computer no longer offers virtualisation (${kvm} is gone), so the engine machine cannot start. Turn it back on, then restart your home.`);
      const machine = await startMachine({
        launcher: path.join(s.built, "bin", "yce-machine-launch"), root: path.join(s.built, "engine-root.img"), engine: s.code,
        data: s.data, dir, port: s.port, cpus: s.cpus, memoryMiB: s.memoryMiB, language: s.language, timeZone: s.timeZone, allowHosts: hosts, logins, hostKey, signal, networkHelper: test.networkHelper, hostServices: test.hostServices, testGalleryKeys: test.testGalleryKeys,
      });
      let stopping = false;
      const exited = machine.exited.then((exit) => exit.code === 0 && !stopping ? "The engine machine ended by itself." : exitSentence(exit));
      const running: RunningMachine = {
        address: machine.url,
        exited,
        async stop() {
          stopping = true;
          await machine.stop();
        },
      };
      return running;
    },
  };
}
