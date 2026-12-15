// Claude Code is not among the pieces: its licence keeps it out of the image.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, linkSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { networkHelper, VMNET_HELPER } from "../krun/machine.ts";
import type { SyncProgress } from "@yourcanvas/protocol/sync";
import type { Configuration } from "./configuration.ts";
import { CONNECTION_ENGINE, krunSettings } from "./krun-machine.ts";
import { buildFolders, fetchImage, fetchImageSmall, heldImage, isAddress, listedImage, runningImage, serverPackage, sizeSays, type ImageName, type ListedFile, type ReleaseList, type ServerPackage } from "./server-package.ts";

const SUPERVISOR = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const LIBKRUN = "/opt/homebrew/opt/libkrun/lib/libkrun.dylib";

type Sources = readonly string[] | { listedIn: string };

interface Piece {
  what: string;
  file: string;
  build?: { command: string[]; cwd: string; env?: Record<string, string>; takes: string; docker?: boolean };
  sources?: Sources;
  install?: string;
  fetch?: { listed: ListedFile; version: string; list?: ReleaseList; held?: () => string | undefined; running?: () => { file: string; version: string } | undefined };
}

export function pieces(home: string, configuration: Configuration | null, assistantEngineCode: string, env = process.env, platform = process.platform, pkg: ServerPackage | null = serverPackage()): Piece[] {
  const own = pkg ? buildFolders(env, pkg) : undefined;
  const built = own?.machine ?? (configuration ? krunSettings(configuration.engineMachine, home).built : buildFolders(env, pkg).machine ?? krunSettings({ kind: "krun" }, home).built);
  const code = pkg ? path.join(pkg.root, "yourcanvas-assistant-engine") : configuration?.assistantEngine.code ?? assistantEngineCode;
  const agentVm = own?.agentVm ?? configuration?.assistantEngine.agentVm ?? buildFolders(env, pkg).agentVm ?? path.join(homedir(), ".cache", "yce-agentvm");
  const libkrun = env.YCE_LIBKRUN ?? path.join(agentVm, "libkrun");
  const launcher = path.join(built, "bin", "yce-machine-launch");
  if (pkg) return packagePieces(pkg, platform, { built, code, agentVm, libkrun, launcher, env });
  const engineCode = configuration ? krunSettings(configuration.engineMachine, home).code : CONNECTION_ENGINE;
  const host: Piece[] = platform === "darwin"
    ? [
      { what: "Homebrew's libkrun", file: LIBKRUN, install: "brew install libkrun (about a minute)" },
      { what: "Homebrew's vmnet-helper", file: VMNET_HELPER, install: "brew install vmnet-helper (about a minute)" },
    ]
    : [
      {
        what: "libkrun 1.19.8 with block devices and networking", file: path.join(libkrun, "lib64", "libkrun.so.1"),
        install: `build it from source into ${libkrun}, with libkrunfw beside it, as docs/running-on-a-pi.md says (a few minutes)`,
      },
      { what: "passt", file: networkHelper(platform, env, launcher).path, install: "build it from source onto the PATH, as docs/running-on-a-pi.md says (a minute)" },
    ];
  return [
    ...host,
    {
      what: "the engine machine's launcher", file: launcher,
      build: { command: ["sh", "krun/build.sh", built], cwd: SUPERVISOR, takes: "a few seconds", ...(platform === "darwin" ? {} : { env: { YCE_LIBKRUN: libkrun } }) },
      sources: ["krun/launcher.c", "krun/launcher.entitlements", "krun/build.sh"],
    },
    {
      what: "the engine machine's root disk", file: path.join(built, "engine-root.img"),
      build: { command: ["sh", "vm/build.sh", built], cwd: engineCode, takes: "about ten minutes the first time, with Docker; a minute or two after that", docker: true },
      sources: { listedIn: "vm/disk-inputs" },
    },
    {
      what: "the connection engine's packages", file: path.join(engineCode, "node_modules"),
      build: { command: ["pnpm", "install", "--frozen-lockfile"], cwd: engineCode, takes: "about a minute" },
    },
    {
      what: "the assistant engine's packages", file: path.join(code, "node_modules"),
      build: { command: ["pnpm", "install", "--frozen-lockfile"], cwd: code, takes: "about a minute" },
    },
    {
      what: "the agent VM's starter", file: path.join(agentVm, "bin", "yce-starter"),
      build: { command: ["sh", "agentvm/build.sh", "starter"], cwd: code, env: { YCE_AGENTVM: agentVm }, takes: "a few seconds" },
      sources: ["agentvm/starter.c", "agentvm/starter.entitlements", "agentvm/build.sh"],
    },
    {
      what: "the agent VM's guest image", file: path.join(agentVm, "agent-root.img"),
      build: { command: ["sh", "agentvm/build.sh", "image"], cwd: code, env: { YCE_AGENTVM: agentVm }, takes: "about ten minutes, with Docker; it fetches Codex and OpenCode", docker: true },
      sources: ["agentvm/image"],
    },
  ];
}

function packagePieces(pkg: ServerPackage, platform: NodeJS.Platform, f: { built: string; code: string; agentVm: string; libkrun: string; launcher: string; env: NodeJS.ProcessEnv }): Piece[] {
  const again = platform === "darwin" ? `copy the runtime out of Your Canvas.app again (${pkg.root})` : `unpack the server package again (${pkg.root})`;
  const inIt = (what: string, file: string): Piece => ({ what, file, install: `${again}: it comes with it` });
  const image = (what: string, file: string, name: ImageName): Piece => {
    return {
      what, file,
      fetch: {
        listed: listedImage(pkg.list, name), version: pkg.list.version, list: pkg.list,
        held: () => heldImage(pkg.place, pkg.list, name, pkg.keys), running: () => runningImage(pkg.place, pkg.list.version, name),
      },
    };
  };
  return [
    inIt("libkrun 1.19.8 with block devices and networking", path.join(f.libkrun, ...(platform === "darwin" ? ["lib", "libkrun.1.dylib"] : ["lib64", "libkrun.so.1"]))),
    inIt(platform === "darwin" ? "vmnet-helper" : "passt", networkHelper(platform, f.env, f.launcher).path),
    inIt("the engine machine's launcher", f.launcher),
    image("the engine machine's root disk", path.join(f.built, "engine-root.img"), "engine-root"),
    inIt("the connection engine's code", path.join(pkg.root, "yourcanvas-connection-engine", "node_modules")),
    inIt("the assistant engine's packages", path.join(f.code, "node_modules")),
    inIt("the agent VM's starter", path.join(f.agentVm, "bin", "yce-starter")),
    image("the agent VM's guest image", path.join(f.agentVm, "agent-root.img"), "agent-root"),
  ];
}

function builtFrom(cwd: string, sources: Sources): string {
  const names = "listedIn" in sources ? readFileSync(path.join(cwd, sources.listedIn), "utf8").split("\n").filter(Boolean) : sources;
  const lines: string[] = [];
  const add = (source: string): void => {
    const at = path.join(cwd, source);
    const stat = statSync(at, { throwIfNoEntry: false });
    if (stat?.isDirectory()) for (const name of readdirSync(at).sort()) add(path.join(source, name));
    else if (stat) lines.push(`${createHash("sha256").update(readFileSync(at)).digest("hex")}  ${source}\n`);
  };
  for (const source of names) add(source);
  return lines.join("");
}

const stamp = (file: string) => `${file}.built-from`;

export function markBuilt(piece: Piece): void {
  writeFileSync(stamp(piece.file), builtFrom(piece.build!.cwd, piece.sources!));
}

function changedSince(file: string, cwd: string, sources: Sources): string | undefined {
  let was: string;
  try {
    was = readFileSync(stamp(file), "utf8");
  } catch {
    return "prepare has no record of what it was built from";
  }
  const parse = (text: string) => new Map(text.split("\n").filter(Boolean).map((line) => [line.slice(66), line.slice(0, 64)]));
  const before = parse(was);
  const now = parse(builtFrom(cwd, sources));
  for (const source of [...new Set([...before.keys(), ...now.keys()])].sort()) {
    if (!now.has(source)) return `${source} was removed after it was built`;
    if (!before.has(source)) return `${source} was added after it was built`;
    if (before.get(source) !== now.get(source)) return `${source} changed after it was built`;
  }
  return undefined;
}

const dockerRuns = () => spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;

export async function prepare(list: Piece[], { check, say, from = [], next = " Next: install", progress }: { check: boolean; say: (line: string) => void; from?: readonly string[]; next?: string; progress?: (piece: string) => SyncProgress }): Promise<boolean> {
  let ready = true;
  for (const piece of list) {
    const changed = existsSync(piece.file) && piece.build && piece.sources ? changedSince(piece.file, piece.build.cwd, piece.sources) : undefined;
    if (existsSync(piece.file) && !changed) {
      say(`Ready: ${piece.what}.`);
      continue;
    }
    const held = piece.fetch?.held?.();
    if (piece.fetch && held) {
      const { version } = piece.fetch;
      const from = path.basename(path.dirname(path.dirname(held)));
      if (check) {
        say(`Missing: ${piece.what} (${piece.file}). It is the same as release ${from}'s: prepare takes it from there, with nothing to fetch.`);
        ready = false;
        continue;
      }
      try {
        linkSync(held, piece.file);
        say(`Ready: ${piece.what}, the same as release ${from}'s: nothing to fetch for release ${version}.`);
        continue;
      } catch (error) {
        say(`Could not take ${piece.what} from release ${from} (${(error as Error).message}): it is fetched instead.`);
      }
    }
    if (piece.fetch) {
      const { listed, version } = piece.fetch;
      if (check || !from.length) {
        say(`Missing: ${piece.what} (${piece.file}). Fetch it: prepare (${sizeSays(listed.size)} from ${from[0] ?? "the release"}).`);
        ready = false;
        continue;
      }
      let fetched = false;
      const running = piece.fetch.running?.();
      for (const address of from) {
        if (running && piece.fetch.list && isAddress(address)) {
          say(`Fetching what changed in ${piece.what} since release ${running.version} from ${address}.`);
          const began = Date.now();
          try {
            const small = await fetchImageSmall(piece.fetch.list, listed, running.file, address, piece.file, progress?.(listed.name));
            if ("fetched" in small) {
              say(`Fetched ${sizeSays(small.fetched)} of ${piece.what} and checked it in ${Math.round((Date.now() - began) / 1000)} s. The rest was here already.`);
              fetched = true;
              break;
            }
            say(`${piece.what[0]!.toUpperCase()}${piece.what.slice(1)} comes whole: ${small.whole}.`);
          } catch (error) {
            say(`Could not fetch what changed in ${piece.what}: ${(error as Error).message}`);
          }
        }
        say(`Fetching ${piece.what}: ${sizeSays(listed.size)} from ${address}.`);
        const began = Date.now();
        try {
          await fetchImage(address, listed, piece.file, version, progress?.(listed.name));
          say(`Fetched and checked ${piece.what} in ${Math.round((Date.now() - began) / 1000)} s.`);
          fetched = true;
          break;
        } catch (error) {
          say(`Could not fetch ${piece.what}: ${(error as Error).message}`);
        }
      }
      if (!fetched) ready = false;
      continue;
    }
    const { build } = piece;
    if (!build) {
      say(`Missing: ${piece.what}. Install it: ${piece.install}`);
      ready = false;
      continue;
    }
    const missing = changed ? `Out of date: ${piece.what} (${piece.file}): ${changed}` : `Missing: ${piece.what} (${piece.file})`;
    const how = `${build.env ? `${Object.entries(build.env).map(([k, v]) => `${k}=${v}`).join(" ")} ` : ""}${build.command.join(" ")}`;
    if (check) {
      say(piece.sources ? `${missing}. Run prepare to build it (${build.takes}).` : `${missing}. Build it in ${build.cwd} with: ${how} (${build.takes}).`);
      ready = false;
      continue;
    }
    if (!existsSync(build.cwd)) {
      say(`Missing: ${piece.what}, and its repo is not at ${build.cwd}. Put it there, then run prepare again.`);
      ready = false;
      continue;
    }
    if (build.docker && !dockerRuns()) {
      say(`${missing}. Building it needs Docker, which does not run: start it, then run prepare again.`);
      ready = false;
      continue;
    }
    if (changed) say(`${missing}.`);
    say(`Building ${piece.what}: ${build.takes}.`);
    const read = piece.sources && builtFrom(build.cwd, piece.sources);
    const began = Date.now();
    const done = spawnSync(build.command[0]!, build.command.slice(1), { cwd: build.cwd, env: { ...process.env, ...build.env }, stdio: ["ignore", "inherit", "inherit"] });
    if (done.status !== 0 || !existsSync(piece.file)) {
      say(`Could not build ${piece.what}: ${how} in ${build.cwd} ${done.error ? `could not start (${done.error.message})` : `ended with code ${done.status}`}.`);
      ready = false;
      continue;
    }
    if (read !== undefined) writeFileSync(stamp(piece.file), read);
    say(`Built ${piece.what} in ${Math.round((Date.now() - began) / 1000)} s.`);
  }
  say(ready ? `Everything is ready.${next}` : "Not everything is ready; see above.");
  return ready;
}
