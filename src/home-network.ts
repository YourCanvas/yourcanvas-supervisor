import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import os from "node:os";

export interface HostNetwork {
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]>;
  defaultRoute: string[];
  localName: string | undefined;
}

export function homeNetworkNames(n: HostNetwork): string[] {
  const lan = n.defaultRoute.filter((name) => !/^(?:utun|tun|tap|tailscale|netbird|wt|wg)\d*$/i.test(name));
  if (!lan.length && n.defaultRoute.length) {
    lan.push(...Object.keys(n.interfaces).filter((name) => /^(?:en\w*|eth\d+|wl\w*|br\d+|bond\d+|team\d+|vlan\d+)(?:\.\d+)?$/.test(name)));
  }
  const addresses = lan.flatMap((i) => (n.interfaces[i] ?? []).filter((a) => a.family === "IPv4" && !a.internal).map((a) => a.address));
  const local = n.localName && /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i.test(n.localName) ? `${n.localName.toLowerCase()}.local` : undefined;
  return [...new Set([...addresses, ...(local ? [local] : [])])];
}

export function frontDoorNames(door: { network: boolean; names: string[] }, read: () => HostNetwork = readHostNetwork): string[] {
  if (door.names.length > 0 || !door.network) return door.names;
  return homeNetworkNames(read());
}

function out(command: string, args: string[]): string | undefined {
  try {
    return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5_000 }).trim();
  } catch {
    return undefined;
  }
}

export function readHostNetwork(): HostNetwork {
  const interfaces = os.networkInterfaces();
  if (process.platform === "darwin") {
    const route = /^\s*interface:\s*(\S+)/m.exec(out("/sbin/route", ["-n", "get", "default"]) ?? "")?.[1];
    return { interfaces, defaultRoute: route ? [route] : [], localName: out("/usr/sbin/scutil", ["--get", "LocalHostName"]) };
  }
  let defaultRoute: string[] = [];
  try {
    defaultRoute = [...new Set(readFileSync("/proc/net/route", "utf8").split("\n").map((l) => l.split(/\s+/)).filter((f) => f[1] === "00000000").map((f) => f[0]!))];
  } catch {
    defaultRoute = [];
  }
  return { interfaces, defaultRoute, localName: os.hostname() };
}
