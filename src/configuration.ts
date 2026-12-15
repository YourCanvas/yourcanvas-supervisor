import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import path from "node:path";
import { hostLocale } from "../krun/machine.ts";
import { LETS_ENCRYPT } from "./acme.ts";
import { homePaths } from "./home.ts";
import { buildFolders, lasting, serverPackage, type ServerPackage } from "./server-package.ts";

export interface Configuration {
  engineMachine: { kind: string; [setting: string]: unknown };
  connectionEngine: {
    gallery: string;
  };
  assistantEngine: {
    code: string;
    home: string;
    agentVm: string | null;
  };
  account: {
    address: string;
  };
  connect: {
    acme: string;
  };
  frontDoor: {
    port: number;
    network: boolean;
    names: string[];
    client: string | null;
    cert: string | null;
    key: string | null;
  };
}

export class ConfigurationError extends Error {}

export const DEFAULT_PORT = 7443;
const PRODUCT_DOMAIN = "yourcanvas.ai";
const DEFAULT_GALLERY = `https://gallery.${PRODUCT_DOMAIN}/`;
const DEFAULT_ACCOUNT = `https://account.${PRODUCT_DOMAIN}`;

type Json = Record<string, unknown>;

function section(file: Json, name: string, known: string[]): Json {
  const value = file[name] ?? {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new ConfigurationError(`${name} must be an object.`);
  for (const key of Object.keys(value)) {
    if (!known.includes(key)) throw new ConfigurationError(`${name}.${key} is not a setting the supervisor knows.`);
  }
  return value as Json;
}

function absolute(value: unknown, name: string): string {
  if (typeof value !== "string" || !path.isAbsolute(value)) throw new ConfigurationError(`${name} must be an absolute path.`);
  return path.normalize(value);
}

const isName = (name: string) => isIP(name) !== 0 || /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i.test(name);

export function parseConfiguration(file: unknown, home: string): Configuration {
  if (typeof file !== "object" || file === null || Array.isArray(file)) throw new ConfigurationError("The configuration must be a JSON object.");
  const top = file as Json;
  for (const key of Object.keys(top)) {
    if (!["engineMachine", "connectionEngine", "assistantEngine", "account", "connect", "frontDoor"].includes(key)) {
      throw new ConfigurationError(`${key} is not a setting the supervisor knows.`);
    }
  }
  const machine = top.engineMachine;
  if (typeof machine !== "object" || machine === null || Array.isArray(machine)) throw new ConfigurationError("engineMachine must be an object with its kind.");
  const kind = (machine as Json).kind;
  if (typeof kind !== "string" || !kind) throw new ConfigurationError("engineMachine.kind must name the kind of engine machine.");

  const ce = section(top, "connectionEngine", ["gallery"]);
  const gallery = ce.gallery ?? DEFAULT_GALLERY;
  const galleryUrl = typeof gallery === "string" && URL.canParse(gallery) ? new URL(gallery) : undefined;
  if (!galleryUrl || galleryUrl.protocol !== "https:" || galleryUrl.username || galleryUrl.password || galleryUrl.search || galleryUrl.hash
    || !galleryUrl.pathname.endsWith("/") || (gallery as string).includes("?") || (gallery as string).includes("#")) {
    throw new ConfigurationError(`connectionEngine.gallery must be an https address of a folder, such as ${DEFAULT_GALLERY}`);
  }

  const account = section(top, "account", ["address"]);
  const accountAddress = account.address ?? DEFAULT_ACCOUNT;
  const accountUrl = typeof accountAddress === "string" && URL.canParse(accountAddress) ? new URL(accountAddress) : undefined;
  if (!accountUrl || accountUrl.protocol !== "https:" || accountUrl.username || accountUrl.password || accountUrl.pathname !== "/"
    || (accountAddress as string).includes("?") || (accountAddress as string).includes("#")) {
    throw new ConfigurationError(`account.address must be an https address of a site, without a path, such as ${DEFAULT_ACCOUNT}`);
  }

  const cn = section(top, "connect", ["acme"]);
  const acme = cn.acme ?? LETS_ENCRYPT;
  const acmeUrl = typeof acme === "string" && URL.canParse(acme) ? new URL(acme) : undefined;
  if (!acmeUrl || acmeUrl.protocol !== "https:" || acmeUrl.username || acmeUrl.password || acmeUrl.hash || acmeUrl.search) {
    throw new ConfigurationError(`connect.acme must be the https address of an ACME directory, such as ${LETS_ENCRYPT}`);
  }

  const ae = section(top, "assistantEngine", ["code", "home", "agentVm"]);
  const code = absolute(ae.code, "assistantEngine.code");
  if (!existsSync(path.join(code, "src", "main.ts"))) throw new ConfigurationError(`assistantEngine.code has no src/main.ts: ${code}`);

  const fd = section(top, "frontDoor", ["port", "network", "names", "client", "cert", "key"]);
  const port = fd.port ?? DEFAULT_PORT;
  if (!Number.isInteger(port) || (port as number) < 1 || (port as number) > 65535) throw new ConfigurationError("frontDoor.port must be a number from 1 to 65535.");
  const network = fd.network ?? false;
  if (typeof network !== "boolean") throw new ConfigurationError("frontDoor.network must be true or false.");
  const names = fd.names ?? [];
  if (!Array.isArray(names) || !names.every((n) => typeof n === "string" && isName(n))) {
    throw new ConfigurationError("frontDoor.names must be a list of host names or addresses, without a port.");
  }
  const own = fd.cert ?? null;
  const ownKey = fd.key ?? null;
  if ((own === null) !== (ownKey === null)) throw new ConfigurationError("frontDoor.cert and frontDoor.key go together: give both, or neither.");
  if (own !== null && (typeof names[0] !== "string" || isIP(names[0]) !== 0)) {
    throw new ConfigurationError("frontDoor.cert needs frontDoor.names to start with the host name the certificate is for, such as home.example.com.");
  }

  return {
    engineMachine: { ...(machine as Json), kind },
    connectionEngine: { gallery: galleryUrl.href },
    account: { address: accountUrl.origin },
    connect: { acme: acmeUrl.href },
    assistantEngine: {
      code,
      home: ae.home === undefined ? homePaths(home).assistantEngineHome : absolute(ae.home, "assistantEngine.home"),
      agentVm: ae.agentVm === undefined || ae.agentVm === null ? null : absolute(ae.agentVm, "assistantEngine.agentVm"),
    },
    frontDoor: {
      port: port as number,
      network,
      names: (names as string[]).map((n) => n.toLowerCase()),
      client: fd.client === undefined || fd.client === null ? null : absolute(fd.client, "frontDoor.client"),
      cert: own === null ? null : absolute(own, "frontDoor.cert"),
      key: ownKey === null ? null : absolute(ownKey, "frontDoor.key"),
    },
  };
}

export function readConfiguration(home: string): Configuration {
  const file = homePaths(home).configuration;
  if (!existsSync(file)) throw new ConfigurationError(`There is no configuration at ${file}. Run: install`);
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new ConfigurationError(`The configuration at ${file} is not valid JSON.`);
  }
  try {
    return parseConfiguration(json, home);
  } catch (error) {
    if (error instanceof ConfigurationError) throw new ConfigurationError(`In ${file}: ${error.message}`);
    throw error;
  }
}

export function writeFirstConfiguration(home: string, assistantEngineCode: string, env: NodeJS.ProcessEnv = process.env, pkg: ServerPackage | null = serverPackage(), ports: Ports = {}): boolean {
  const file = homePaths(home).configuration;
  if (existsSync(file)) return false;
  writeFileSync(file, `${JSON.stringify(firstConfiguration(assistantEngineCode, env, pkg, ports), null, 2)}\n`, { mode: 0o600, flag: "wx" });
  return true;
}

export interface Ports {
  port?: number;
  enginePort?: number;
}

export function firstConfiguration(assistantEngineCode: string, env: NodeJS.ProcessEnv = process.env, pkg: ServerPackage | null = serverPackage(), ports: Ports = {}): Record<string, any> {
  const at = (file: string) => (pkg ? lasting(pkg, file) : file);
  const { machine, agentVm } = buildFolders(env, pkg);
  return {
    engineMachine: { kind: "krun", ...hostLocale(), ...(machine ? { built: at(machine) } : {}), ...(ports.enginePort ? { port: ports.enginePort } : {}) },
    assistantEngine: { code: at(assistantEngineCode), agentVm: agentVm ? at(agentVm) : null },
    frontDoor: { port: ports.port ?? DEFAULT_PORT, network: true, names: [], client: pkg ? at(pkg.client) : null },
  };
}
