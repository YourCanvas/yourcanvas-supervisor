import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import path from "node:path";

export const FORBIDDEN = ["launchctl", "systemctl", "security", "docker"] as const;

export const calledFile = (root: string) => path.join(root, "called");

const ownAddress = (ip: string) => {
  const address = ip.replace(/^::ffff:/i, "");
  if (address.startsWith("127.") || address === "::1") return true;
  return Object.values(networkInterfaces()).some((list) => list?.some((item) => item.address === address));
};
export const outside = (host: string) => new Error(`a test reached ${host}, outside this computer; use a stand-in`);
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = typeof first === "object" && first !== null
    ? ("path" in first && first.path ? undefined : (first as net.TcpSocketConnectOpts).host ?? "localhost")
    : typeof first === "number" || (typeof first === "string" && /^\d+$/.test(first)) ? (typeof args[1] === "string" ? args[1] : "localhost") : undefined;
  if (host !== undefined && host !== "localhost") {
    if (net.isIP(host)) {
      if (!ownAddress(host)) return this.destroy(outside(host));
    } else {
      this.on("lookup", (error: Error | null, address: string) => {
        if (!error && !ownAddress(address)) this.destroy(outside(`${host} (${address})`));
      });
    }
  }
  return connect.apply(this, args as never);
} as typeof net.Socket.prototype.connect;

if (!process.env.YCS_SANDBOX) {
  const root = mkdtempSync(path.join(tmpdir(), "ycs-sandbox-"));
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  for (const dir of [home, bin, path.join(home, ".config"), path.join(home, ".local", "share"), path.join(home, ".cache")]) mkdirSync(dir, { recursive: true });
  for (const name of FORBIDDEN) {
    writeFileSync(path.join(bin, name), `#!/bin/sh\necho "${name} $*" >> '${calledFile(root)}'\necho "${name} is not for tests: give the code a stand-in" >&2\nexit 1\n`, { mode: 0o755 });
  }
  Object.assign(process.env, {
    YCS_SANDBOX: root,
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_DATA_HOME: path.join(home, ".local", "share"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    APPDATA: path.join(home, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(home, "AppData", "Local"),
    NODE_COMPILE_CACHE: path.join(root, "compile-cache"),
    PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
  });
  process.once("exit", () => {
    const called = existsSync(calledFile(root)) ? readFileSync(calledFile(root), "utf8") : "";
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    if (!called) return;
    process.stderr.write(`A test reached a command of the host it must never run:\n${called}`);
    process.exitCode = 1;
  });
}
