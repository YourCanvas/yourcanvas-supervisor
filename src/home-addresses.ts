import { X509Certificate } from "node:crypto";
import { lookup } from "node:dns/promises";
import { existsSync, readFileSync } from "node:fs";
import { isIP, isIPv4 } from "node:net";
import { connect } from "node:tls";
import { writeWhole } from "@yourcanvas/protocol/sealed";
import type { Configuration } from "./configuration.ts";
import { Refused } from "./signing.ts";

const MAX_EXTRA = 8;
const MAX_ORIGINS = 16;
const WINDOWS_LIFETIME = 180_000;
const CHECK_MS = 3_000;

export interface AddressList {
  network: boolean;
  canEdit: boolean;
  addresses: string[];
  port: number;
  extra: string[];
  suggestions: string[];
  unavailable: string[];
}

const reasons = {
  invalid: "Enter a private IPv4 address or a host name without a port.",
  unavailable: "This home could not verify the address. Check that the VPN is on and the address belongs to this computer.",
  certificate: "The address does not match this home's certificate.",
  limit: "Remove an address before adding another. A home can have eight extra addresses.",
  local: "Change addresses on the computer running this home.",
  network: "This home only accepts connections on this computer.",
};

function addressError(reason: keyof typeof reasons) {
  return new Refused(reason === "local" ? 403 : 400, reasons[reason], { code: "home address", reason });
}

function privateAddress(host: string): boolean {
  if (!isIPv4(host)) return false;
  const [a, b] = host.split(".").map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

function hostName(raw: unknown): string {
  if (typeof raw !== "string" || raw.length > 253) throw addressError("invalid");
  const name = raw.trim().toLowerCase();
  if (privateAddress(name)) return name;
  if (!/^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/.test(name)
    || /(^|\.)(localhost|connect\.yourcanvas\.ai|\d+|0x[a-f0-9]+)$/.test(name)) throw addressError("invalid");
  return name;
}

const origin = (host: string, port: number) => "https://" + (isIP(host) === 6 ? `[${host}]` : host) + (port === 443 ? "" : `:${port}`);

function stored(file: string): string[] | undefined {
  try {
    if (!existsSync(file)) return [];
    const data = JSON.parse(readFileSync(file, "utf8"));
    if (data?.format === 1 && Array.isArray(data.hosts) && data.hosts.length <= MAX_EXTRA) return [...new Set<string>(data.hosts.map(hostName))];
  } catch {}
}

type ListenerCheck = "ok" | "unavailable" | "certificate";
type AddressCheck = string[] | "unavailable" | "certificate" | "invalid";
export interface AddressChecks {
  lookup?: (host: string) => Promise<string[]>;
  probe?: (address: string, port: number, fingerprint: string) => Promise<ListenerCheck>;
  now?: () => number;
}

const resolveIPv4 = async (host: string) => {
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<string[]>((resolve) => (timer = setTimeout(() => resolve([]), CHECK_MS)));
    return await Promise.race([lookup(host, { family: 4, all: true }).then((answers) => answers.map((a) => a.address)), timeout]);
  } finally {
    clearTimeout(timer);
  }
};

export function checkListener(address: string, port: number, fingerprint: string): Promise<ListenerCheck> {
  return new Promise((resolve) => {
    // A home can have a self-signed certificate. Verify its exact fingerprint before sending any application data.
    const socket = connect({ host: address, port, rejectUnauthorized: false });
    const timer = setTimeout(() => finish("unavailable"), CHECK_MS);
    const finish = (result: ListenerCheck) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    socket.once("error", () => finish("unavailable"));
    socket.once("close", () => finish("unavailable"));
    socket.once("secureConnect", () => finish(socket.getPeerX509Certificate()?.fingerprint256 === fingerprint ? "ok" : "certificate"));
  });
}

export function homeAddresses({ file, frontDoor, base, local, cert, connectHost, log, checks = {} }: {
  file: string;
  frontDoor: Configuration["frontDoor"];
  base: () => string[];
  local: () => string[];
  cert: string;
  connectHost: () => string | undefined;
  log: (line: string) => void;
  checks?: AddressChecks;
}) {
  const { port } = frontDoor;
  const { probe = checkListener, lookup = resolveIPv4, now = Date.now } = checks;
  let certificate = new X509Certificate(cert);
  const saved = stored(file);
  if (!saved) log("Cannot read front-door-ways.json. Extra home addresses are disabled until the file is repaired.");
  let extra = saved ?? [];
  const known = new Set(extra);
  const status = new Map<string, AddressCheck>();
  let windows: string[] = [];
  let reported = 0;
  let revision = 0;
  let refreshing: Promise<void> | undefined;
  const supported = (name: string) => !frontDoor.cert || (!isIP(name) && certificate.checkHost(name) !== undefined);
  const collision = (name: string) => name === connectHost()?.toLowerCase();
  const localIPs = () => new Set([...local(), ...(now() - reported < WINDOWS_LIFETIME ? windows : [])].filter(privateAddress));
  const eligible = (name: string) => supported(name) && !collision(name);
  function accepted() {
    if (!frontDoor.network || !extra.length) return [];
    const here = localIPs();
    return extra.filter((name) => {
      const verified = status.get(name);
      if (!Array.isArray(verified) || !eligible(name)) return false;
      if (verified.every((ip) => here.has(ip))) return true;
      status.set(name, "unavailable");
      return false;
    });
  }
  function addresses(): string[] {
    if (!frontDoor.network) return [];
    const primary = base().filter((n, i) => eligible(n) && !/^(?:localhost$|127\.|::1$|0\.0\.0\.0$)/.test(n)
      && (i === 0 || !isIP(n) || privateAddress(n)));
    const approved = extra.filter((name) => eligible(name) && (Array.isArray(status.get(name)) || status.get(name) === "unavailable"));
    const ordered = [...primary.slice(0, 1), ...approved, ...primary.slice(1)];
    return [...new Set(ordered)].slice(0, MAX_ORIGINS).map((name) => origin(name, port));
  }
  async function check(host: string): Promise<AddressCheck> {
    if (!supported(host)) return "certificate";
    if (collision(host)) return "invalid";
    try {
      const ips = [...new Set(isIPv4(host) ? [host] : await lookup(host))];
      if (!ips.length) return "unavailable";
      if (ips.length > MAX_ORIGINS || ips.some((ip) => !privateAddress(ip))) return "invalid";
      const here = localIPs();
      if (ips.some((ip) => !here.has(ip))) return "unavailable";
      const all = await Promise.all(ips.map((ip) => probe(ip, port, certificate.fingerprint256)));
      if (all.includes("certificate")) return "certificate";
      if (all.includes("unavailable")) return "unavailable";
      const current = localIPs();
      return ips.every((ip) => current.has(ip)) ? ips : "unavailable";
    } catch {
      return "unavailable";
    }
  }
  async function recheck() {
    if (!frontDoor.network || !extra.length) return;
    const at = revision;
    await Promise.all(extra.map(async (host) => {
      const next = await check(host);
      if (at !== revision) return;
      const previous = status.get(host);
      if (next === "unavailable" && (previous === "certificate" || previous === "invalid")) return;
      status.set(host, next);
    }));
  }
  const refresh = () => refreshing ??= recheck().finally(() => (refreshing = undefined));
  function view(editable: boolean): AddressList {
    const canEdit = frontDoor.network && editable && saved !== undefined;
    const active = accepted();
    const unavailable = extra.filter((name) => !active.includes(name));
    const current = base();
    const suggestions = canEdit && !frontDoor.cert
      ? [...localIPs()].filter((ip) => !current.includes(ip) && !extra.includes(ip)).slice(0, MAX_ORIGINS) : [];
    return { port, network: frontDoor.network, canEdit, addresses: addresses(), extra: [...extra], suggestions, unavailable };
  }
  async function change(input: Record<string, unknown>, canEdit: () => boolean) {
    if (!canEdit()) throw addressError("local");
    if (!frontDoor.network) throw addressError("network");
    if (!saved) throw addressError("unavailable");
    const { action } = input;
    if ((action !== "add" && action !== "remove") || Object.keys(input).some((k) => k !== "action" && k !== "host")) throw addressError("invalid");
    const host = hostName(input.host);
    const at = revision;
    let verified: string[] | undefined;
    if (action === "add") {
      if (base().includes(host)) throw addressError("invalid");
      if (extra.length >= MAX_EXTRA && !extra.includes(host)) throw addressError("limit");
      const result = await check(host);
      if (!Array.isArray(result)) throw addressError(result);
      verified = result;
      if (!canEdit()) throw addressError("local");
      if (revision !== at || collision(host)) throw addressError("unavailable");
    }
    const next = action === "add" ? [...new Set([...extra, host])] : extra.filter((name) => name !== host);
    writeWhole(file, JSON.stringify({ format: 1, hosts: next }) + "\n");
    revision++;
    extra = next;
    if (verified) {
      status.set(host, verified);
      known.add(host);
    } else status.delete(host);
    return view(true);
  }
  return {
    addresses, accepted, change, view, refresh, known,
    renew(cert: string) {
      certificate = new X509Certificate(cert);
      revision++;
      status.clear();
      void recheck();
    },
    report(ips: unknown) {
      if (!Array.isArray(ips) || ips.length > 128 || !ips.every((ip) => typeof ip === "string" && isIPv4(ip))) throw addressError("invalid");
      const expired = now() - reported >= WINDOWS_LIFETIME;
      reported = now();
      const next = ips.filter(privateAddress).sort();
      if (!expired && next.join() === windows.join()) return;
      revision++;
      windows = next;
      for (const [host, value] of status) if (Array.isArray(value)) status.set(host, "unavailable");
      void recheck();
    },
    via(raw: unknown) {
      const name = hostName(raw);
      const address = origin(name, port);
      if (!addresses().includes(address) || (!base().includes(name) && !accepted().includes(name))) throw addressError("unavailable");
      return address;
    },
  };
}
