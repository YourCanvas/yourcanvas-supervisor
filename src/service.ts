import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defaultHome } from "./home.ts";
import type { HomeApp } from "./server-package.ts";

const LABEL = "ai.yourcanvas.supervisor";
const UNIT = "yourcanvas-supervisor.service";
export const LSREGISTER = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";

export function jobNames(home: string, platform: NodeJS.Platform = process.platform): { label: string; unit: string } {
  const full = path.resolve(home);
  if (full === path.resolve(defaultHome(platform))) return { label: LABEL, unit: UNIT };
  const hash = createHash("sha256").update(full).digest("hex").slice(0, 16);
  return { label: `${LABEL}.${hash}`, unit: `yourcanvas-supervisor-${hash}.service` };
}
export const STOP_TIMEOUT_S = 150;
export const RESTART_EXIT = 75;

export type Runner = (command: string, args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;

export const runCommand: Runner = (command, args) =>
  new Promise((resolve) => {
    execFile(command, args, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
      resolve({ code, stdout, stderr: stderr || (error && typeof error.code !== "number" ? error.message : "") });
    });
  });

export interface ServiceManager {
  readonly kind: "launchd" | "systemd";
  readonly name: string;
  readonly file: string;
  readonly content: string;
  install(options?: { keepAppOnError?: boolean }): Promise<string>;
  uninstall(): Promise<string>;
  start(): Promise<string>;
  stop(): Promise<string>;
  restart(options?: { keepAppOnError?: boolean }): Promise<void>;
}

interface JobParts {
  home: string;
  run?: Runner;
  dir?: string;
  uid?: number;
  pathVariable?: string;
  node?: string;
  main?: string;
  app?: HomeApp;
  goneWithinMs?: number;
  rename?: (from: string, to: string) => void;
  lingerDir?: string;
  user?: string;
}

const MAIN = fileURLToPath(new URL("./main.ts", import.meta.url));

/** `/usr/bin/env node`, so an update of Node that removes a versioned folder on the saved PATH does not break it. */
function jobNode(pathVariable: string): string[] {
  for (const dir of pathVariable.split(":")) {
    if (!path.isAbsolute(dir)) continue;
    const node = path.join(dir, "node");
    try {
      accessSync(node, constants.X_OK);
      if (statSync(node).isFile()) return ["/usr/bin/env", "node"];
    } catch {}
  }
  return [process.execPath];
}

type Job = { home: string; pathVariable: string; node: string[]; main: string; label: string; app?: HomeApp };

const xml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const quoted = (text: string) => `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%").replace(/\$/g, "$$$$")}"`;

async function must(run: Runner, command: string, args: string[]): Promise<void> {
  const { code, stderr } = await run(command, args);
  if (code !== 0) throw new Error(`${command} ${args.join(" ")} failed: ${stderr.trim() || `exit code ${code}`}`);
}

function launchdPlist({ home, pathVariable, node, main, label, app }: Job): string {
  const program = app ? [app.executable, ...node] : node;
  const args = [...program, main, "run", "--home", home].map((a) => `    <string>${xml(a)}</string>`).join("\n");
  const associated = app ? `\n  <key>AssociatedBundleIdentifiers</key>\n  <array>\n    <string>${xml(app.id)}</string>\n  </array>` : "";
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xml(label)}</string>${associated}
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${xml(pathVariable)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ExitTimeOut</key>
  <integer>${STOP_TIMEOUT_S}</integer>
  <key>StandardOutPath</key>
  <string>${xml(path.join(home, "supervisor.out"))}</string>
  <key>StandardErrorPath</key>
  <string>${xml(path.join(home, "supervisor.out"))}</string>
</dict>
</plist>
`;
}

function systemdUnit({ home, pathVariable, node, main }: Job): string {
  return `[Unit]
Description=Your Canvas supervisor: both engines and the front door

[Service]
ExecStart=${[...node, main, "run", "--home", home].map(quoted).join(" ")}
Environment=${quoted(`PATH=${pathVariable}`)}
Restart=on-failure
RestartSec=5
KillMode=mixed
TimeoutStopSec=${STOP_TIMEOUT_S}

[Install]
WantedBy=default.target
`;
}

export async function withBundleLock<T>(bundle: string, work: () => Promise<T>): Promise<T> {
  const lock = path.join(path.dirname(bundle), `.${path.basename(bundle)}.lock`);
  mkdirSync(path.dirname(bundle), { recursive: true });
  const hold = "printf ok; read _";
  const [command, args] = process.platform === "darwin"
    ? ["/usr/bin/lockf", ["-k", "-t", "30", lock, "/bin/sh", "-c", hold]]
    : ["flock", ["-w", "30", lock, "/bin/sh", "-c", hold]];
  const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
  child.stdin!.on("error", () => {});
  let stderr = "";
  child.stderr!.setEncoding("utf8").on("data", (d) => (stderr += d));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  await new Promise<void>((resolve, reject) => {
    let stdout = "";
    const onError = (error: Error) => reject(new Error(`${command} failed: ${error.message}`));
    const onExit = (code: number | null, signal: NodeJS.Signals | null) =>
      reject(new Error(`Could not lock ${lock}: ${stderr.trim() || (signal ? `ended by ${signal}` : `exit code ${code}`)}`));
    child.once("error", onError);
    child.once("exit", onExit);
    child.stdout!.setEncoding("utf8").on("data", (d) => {
      stdout += d;
      if (stdout.includes("ok")) {
        child.off("error", onError);
        child.off("exit", onExit);
        resolve();
      }
    });
  });
  try {
    return await work();
  } finally {
    child.stdin!.end();
    await exited;
  }
}

export function serviceManager(platform: NodeJS.Platform, parts: JobParts): ServiceManager {
  const run = parts.run ?? runCommand;
  const pathVariable = parts.pathVariable ?? process.env.PATH ?? "/usr/bin:/bin";
  const { label, unit } = jobNames(parts.home, platform);
  const job: Job = { home: parts.home, pathVariable, node: parts.node ? [parts.node] : jobNode(pathVariable), main: parts.main ?? MAIN, label, ...(parts.app ? { app: parts.app } : {}) };
  if (platform === "darwin") {
    const file = path.join(parts.dir ?? path.join(homedir(), "Library", "LaunchAgents"), `${label}.plist`);
    const domain = `gui/${parts.uid ?? userInfo().uid}`;
    const service = `${domain}/${label}`;
    const loaded = async () => (await run("launchctl", ["print", service])).code === 0;
    // `launchctl bootout` can return while the job still stops (and a `bootstrap` then fails with "5: Input/output
    // error"), so it is gone only once `launchctl print` no longer finds it.
    const goneWithinMs = parts.goneWithinMs ?? (STOP_TIMEOUT_S + 30) * 1000;
    const bootout = async () => {
      await must(run, "launchctl", ["bootout", service]);
      const until = Date.now() + goneWithinMs;
      while (await loaded()) {
        if (Date.now() >= until) throw new Error(`launchctl bootout ${service} returned, but the job was still there after ${Math.round(goneWithinMs / 1000)} s`);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    };
    const rename = parts.rename ?? renameSync;
    let swapSeq = 0;
    const syncApp = async (keepOnError = false) => {
      if (!parts.app) return;
      const { source, bundle } = parts.app;
      if (source && path.resolve(source) !== path.resolve(bundle) && existsSync(source)) {
        const parent = path.dirname(bundle);
        const base = path.basename(bundle);
        const stamp = `${process.pid}-${Date.now()}-${++swapSeq}`;
        const staging = path.join(parent, `.${base}.staging-${stamp}`);
        const old = path.join(parent, `.${base}.old-${stamp}`);
        mkdirSync(parent, { recursive: true });
        rmSync(staging, { recursive: true, force: true });
        try {
          await must(run, "/bin/cp", ["-R", "-p", source, staging]);
          let had = false;
          if (existsSync(bundle)) {
            rename(bundle, old);
            had = true;
          }
          try {
            rename(staging, bundle);
          } catch (error) {
            if (had && existsSync(old) && !existsSync(bundle)) rename(old, bundle);
            throw error;
          }
          rmSync(old, { recursive: true, force: true });
        } catch (error) {
          rmSync(staging, { recursive: true, force: true });
          if (!keepOnError || !existsSync(bundle)) throw error;
        }
      }
      await run(LSREGISTER, ["-f", bundle]);
    };
    const withAppLock = <T>(work: () => Promise<T>): Promise<T> =>
      parts.app ? withBundleLock(parts.app.bundle, work) : work();
    const plist = launchdPlist(job);
    return {
      kind: "launchd",
      name: label,
      file,
      content: plist,
      async install(options) {
        mkdirSync(path.dirname(file), { recursive: true });
        if (await loaded()) await bootout();
        await withAppLock(async () => {
          await syncApp(options?.keepAppOnError === true);
          writeFileSync(file, plist);
          await must(run, "launchctl", ["bootstrap", domain, file]);
        });
        return `Installed the launchd user agent ${label}: it runs now and at every login.`;
      },
      async uninstall() {
        if (await loaded()) await bootout();
        rmSync(file, { force: true });
        return `Removed the launchd user agent ${label}. The home ${parts.home} stays.`;
      },
      async start() {
        if (!existsSync(file)) throw new Error("The supervisor is not installed. Run: install");
        if (await loaded()) await must(run, "launchctl", ["kickstart", service]);
        else {
          await withAppLock(async () => {
            if (parts.app && !existsSync(parts.app.bundle)) await syncApp();
            else if (parts.app) await run(LSREGISTER, ["-f", parts.app.bundle]);
            await must(run, "launchctl", ["bootstrap", domain, file]);
          });
        }
        return "Started.";
      },
      async stop() {
        if (await loaded()) await bootout();
        return "Stopped. It starts again with: start, or at the next login.";
      },
      async restart(options) {
        // Not kickstart -k: it would not wait for the engines.
        if (await loaded()) await bootout();
        await withAppLock(async () => {
          await syncApp(options?.keepAppOnError === true);
          await must(run, "launchctl", ["bootstrap", domain, file]);
        });
      },
    };
  }
  // The user manager's own folder: it reads ~/.config/systemd/user whatever XDG_CONFIG_HOME the installing shell has.
  const file = path.join(parts.dir ?? path.join(homedir(), ".config", "systemd", "user"), unit);
  const systemctl = (...args: string[]) => must(run, "systemctl", ["--user", ...args]);
  const content = systemdUnit(job);
  return {
    kind: "systemd",
    name: unit,
    file,
    content,
    async install() {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, content);
      await systemctl("daemon-reload");
      await systemctl("enable", "--now", unit);
      const user = parts.user ?? userInfo().username;
      const lingers = existsSync(path.join(parts.lingerDir ?? "/var/lib/systemd/linger", user));
      return `Installed the systemd user service ${unit}: it runs now and at every login.${lingers ? "" : " To keep it running while nobody is logged in: loginctl enable-linger"}`;
    },
    async uninstall() {
      if (existsSync(file)) await systemctl("disable", "--now", unit);
      rmSync(file, { force: true });
      await systemctl("daemon-reload");
      return `Removed the systemd user service ${unit}. The home ${parts.home} stays.`;
    },
    async start() {
      if (!existsSync(file)) throw new Error("The supervisor is not installed. Run: install");
      await systemctl("start", unit);
      return "Started.";
    },
    async stop() {
      await systemctl("stop", unit);
      return "Stopped. It starts again with: start, or at the next login.";
    },
    async restart() {
      await systemctl("restart", unit);
    },
  };
}
