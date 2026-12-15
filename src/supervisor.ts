import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { hostname, networkInterfaces, userInfo } from "node:os";
import { isIP } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { yourcanvasAccount } from "./account.ts";
import { braked } from "./brake.ts";
import { homeCertificate, ownCertificate, watchOwnCertificate } from "./certificate.ts";
import { connect, type ConnectTiming } from "./connect.ts";
import { askAssistant, LOCKED, startFrontDoor, type Progress } from "./front-door.ts";
import { isPublicKey, OLDEST_PROTOCOL, PROTOCOL } from "@yourcanvas/protocol/signing";
import { deviceList, type Device, type ShownDevice } from "./devices.ts";
import { hostKey, publicHalf, Refused, signatureHeaders, type DeviceKey } from "./signing.ts";
import { answersHealth, answersHttp, startAssistantEngine, waitUntil } from "./children.ts";
import type { Configuration } from "./configuration.ts";
import { serveControl } from "./control.ts";
import {
  derivedKeys, encryptionPath, keepingRememberers, newEncryption, newPassword, NOT_REMEMBERED, openAll, openWithEither, openWithPassword, openWithPhrase,
  openWithRememberer, readEncryption, Refusal, remembers, sealAll, twoWords, withNewPassword, withNewPhrase, withRememberer, writeEncryption,
  type Encryption, type Keys,
} from "./encryption.ts";
import type { EngineMachine, RunningMachine } from "./engine-machine.ts";
import type { DevicesAnswer, LookOutcome } from "./front-door.ts";
import { homePaths, prepareHome, prepareSocketFolder, removeSocketFolder } from "./home.ts";
import { assistantSocket as assistantSocketOf } from "@yourcanvas/protocol/socket-folder";
import { galleryFetcher, galleryIndex } from "./gallery.ts";
import { galleryLikes } from "./gallery-likes.ts";
import { accountId, savedLogins, type Field, type LoginsForm } from "./logins.ts";
import { mailStore, type MailOptions } from "./mail.ts";
import { mcpServers, type McpOptions } from "./mcp-servers.ts";
import { Kept, type KeptState, type Started, type Wait } from "./kept.ts";
import { frontDoorNames, homeNetworkNames, readHostNetwork, type HostNetwork } from "./home-network.ts";
import { homeAddresses, type AddressChecks } from "./home-addresses.ts";
import { lastLines, operatorLog, trimInPlace, type Log } from "./operator-log.ts";
import { VERSION } from "./version.ts";
import { FEEDBACK, scrub, scrubLines } from "@yourcanvas/protocol/diagnosis";
import { serverPackage } from "./server-package.ts";
import { currentRelease, DRAIN_MS, newerRelease, newestFrom, UPDATE_STEADY_MS } from "./update.ts";
import { bootId, kept, markRuns, readCopy, removeAside, restoredFrom, restoreKept, runs, sweepKept, takeRestoreLock, updateLocked } from "./update-copy.ts";
import { clearRun, readRun, setRun, updateRuns, type RunSaid } from "./update-run.ts";
import { SYSTEM_PATH } from "./setup.ts";
import { RESTART_EXIT } from "./service.ts";

export interface EngineState extends KeptState {
  health: unknown;
}

export interface SupervisorState {
  supervisor: {
    version: string; startedAt: string; newer?: string; urgent?: boolean; update?: RunSaid;
    previous?: { version: string; madeAt: string; until: string }; checking: boolean; restoredFrom?: string;
    ready: boolean; waiting?: { for: Leaving; tasks: number };
  };
  protocol: { oldest: number; newest: number };
  frontDoor: { address: string; addresses?: string[]; certificate: string | null; connect: { address: string; keys: string[] } | null };
  engineMachine: { kind: string };
  connectionEngine: EngineState;
  assistantEngine: EngineState;
  lock: "off" | "locked" | "unlocked";
  remembered: string[];
  thisMachine?: boolean;
}


export const RESET_PAIRING_WORDS = "reset pairing";

export type Leaving = "restart" | "update" | "go back" | "encryption";
const LEAVES: Record<Leaving, string> = { restart: "restarts", update: "updates", "go back": "goes back", encryption: "changes its encryption" };
const DRAIN_POLL_MS = 2_000;

const TERMINAL = "on its terminal";
const fromDevice = (device: string) => `from the device ${device}`;

export function readOptionalLines(file: string): string[] {
  try {
    return readFileSync(file, "utf8").split("\n");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return [];
    throw error;
  }
}

export function fitted(diagnosis: string, body: Record<string, string>): string {
  let lines = diagnosis.slice(-FEEDBACK.diagnosisChars).split("\n");
  const size = () => Buffer.byteLength(JSON.stringify({ ...body, diagnosis: lines.join("\n") }));
  while (lines.length > 1 && size() > FEEDBACK.bodyBytes) lines = lines.slice(Math.max(1, Math.floor(lines.length / 10)));
  const fit = lines.join("\n");
  return size() > FEEDBACK.bodyBytes ? "" : fit;
}

const HEALTH_MS = 3_000;

const KEY_LIST_MS = 5_000;
const GALLERY_TAKE_MS = 30_000;

const ASSISTANT_ENGINE = "assistant-engine";

const LEFTOVER_LOGINS_MS = 10 * 60_000;

const PHRASE_WAITS_MS = 10 * 60_000;

export const NOT_ENCRYPTED = "Not encrypted: the sessions of your sites, as in any browser, and your canvases, tasks and log.";

export interface Supervisor {
  state(device?: string): Promise<SupervisorState>;
  pairingLink(via?: string): Promise<string>;
  galleryToken(refused?: string): Promise<string>;
  stop(): Promise<void>;
}

export function frontDoorHosts(port: number, names: string[]): string[] {
  const host = (name: string) => (isIP(name) === 6 ? `[${name}]` : name);
  return [...new Set(["localhost", "127.0.0.1", "::1", ...names])].flatMap((n) => port === 443 ? [host(n), `${host(n)}:443`] : [`${host(n)}:${port}`]);
}

const CLOCK_MS = 60_000;

/**
 * The connection engine answers its health, and its machine's clock is this computer's: a Linux engine machine keeps
 * its own time when the host's jumps (a Pi that set its clock after a cold boot), so a fresh start sets it anew.
 */
export async function machineHealth(address: string): Promise<string | undefined> {
  try {
    const res = await fetch(`${address}/health`, { signal: AbortSignal.timeout(2_000) });
    await res.arrayBuffer();
    if (!res.ok) return "did not answer its health check";
    const off = Date.parse(res.headers.get("date") ?? "") - Date.now();
    if (Number.isNaN(off) || Math.abs(off) <= CLOCK_MS) return undefined;
    return `had a clock ${Math.round(Math.abs(off) / 1000)} s ${off < 0 ? "behind" : "ahead of"} this computer's`;
  } catch {
    return "did not answer its health check";
  }
}

async function healthOf(address: string): Promise<unknown> {
  try {
    const res = await fetch(`${address}/health`, { signal: AbortSignal.timeout(2_000) });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

const OWN_CERTIFICATE_MS = 60_000;

const NAMES_MS = 5_000;

const CHECK_WAIT_MS = 10 * 60 * 1000;
const LAUNCH_MS = 2 * 60 * 1000;

const CHECK_EVERY_MS = 5_000;
const SWEEP_MS = 60 * 60 * 1000;

const ITSELF = "by itself";

const MAIN = fileURLToPath(new URL("./main.ts", import.meta.url));

/**
 * The update outside the job, so it goes on while its switch stops and starts the job: on Linux a unit of its own, on a
 * Mac a process in a session of its own, which launchd does not stop with the job.
 */
const outsideJob = (home: string, platform: NodeJS.Platform = process.platform) => () => new Promise<void>((resolve, reject) => {
  const args = [MAIN, "update", "--home", home];
  if (platform === "darwin") {
    const child = spawn(process.execPath, args, { detached: true, stdio: "ignore" });
    child.once("error", reject);
    child.once("spawn", () => (child.unref(), resolve()));
    return;
  }
  const child = spawn("systemd-run", [
    "--user", "--collect", "--quiet", `--unit=yourcanvas-update-${Date.now()}`, `--setenv=PATH=${process.env.PATH ?? SYSTEM_PATH}`,
    process.execPath, ...args,
  ], { stdio: "ignore" });
  child.once("error", reject);
  child.once("exit", (code) => (code === 0 ? resolve() : reject(new Error(`systemd-run ended with ${code}`))));
});

export const LOG_LINES = 200;
export const TOKEN_LINES = 100;
export const TOKEN_HEADING = "The assistant engine's token use";
const TOKEN_LINE = /^\S+ run \d+ took \d+ input and \d+ output tokens, /;

function ownPlace(): string | undefined {
  try {
    return serverPackage()?.place;
  } catch {
    return undefined;
  }
}

const RELEASES_MS = 60 * 60 * 1000;

function ownReleases(): { version: string; from: string[] } | null {
  try {
    const pkg = serverPackage();
    const from = pkg ? newestFrom(pkg) : [];
    return pkg && from.length ? { version: pkg.list.version, from } : null;
  } catch {
    return null;
  }
}

export async function startSupervisor({ home, configuration, machine, also, hostNetwork = readHostNetwork, gallery = {}, account: accountOptions = {}, connect: connectOptions = {}, leftoverLoginsMs = LEFTOVER_LOGINS_MS, releases = ownReleases(), ownCertificateMs = OWN_CERTIFICATE_MS, names: namesOptions = {}, restartWait, mcp: mcpOptions = {}, mail: mailOptions = {}, place = ownPlace(), updates: updateOptions = {}, health: healthOptions = {} }: {
  home: string;
  configuration: Configuration;
  machine: EngineMachine;
  also?: Log;
  hostNetwork?: () => HostNetwork;
  gallery?: {
    ca?: string;
    index?: { keys?: readonly string[]; timeoutMs?: number; maxBytes?: number; pollMs?: number; jitterMs?: number; now?: () => number; wait?: Wait };
    likes?: { timeoutMs?: number; maxBytes?: number; now?: () => number };
  };
  account?: { ca?: string; timeoutMs?: number; maxBytes?: number; secondMs?: number; now?: () => number };
  connect?: { timing?: Partial<ConnectTiming>; now?: () => number; wait?: Wait; firstRequestMs?: number; acmeCa?: string };
  leftoverLoginsMs?: number;
  mcp?: Pick<McpOptions, "lookup" | "kindOf" | "ca" | "now" | "limits">;
  mail?: Pick<MailOptions, "lookup" | "connectTo" | "kindOf" | "ca" | "now" | "limits">;
  ownCertificateMs?: number;
  names?: { everyMs?: number; now?: () => number; checks?: AddressChecks };
  restartWait?: Wait;
  health?: { everyMs?: number };
  releases?: { version: string; from: string[]; keys?: readonly string[]; everyMs?: number } | null;
  place?: string;
  updates?: {
    steadyMs?: number; waitMs?: number; everyMs?: number; sweepMs?: number; free?: (dir: string) => number;
    outside?: (() => Promise<void>) | null; again?: () => void; drainMs?: number; drainPollMs?: number;
  };
}): Promise<Supervisor> {
  prepareHome(home);
  prepareSocketFolder(home);
  const paths = homePaths(home);
  const log = operatorLog(paths.log, { also });
  const named = (d: Pick<Device, "id" | "name">) => `${d.name} (${d.id})`;
  const privateNames = (): string[] => {
    const own = [hostname(), hostname().replace(/\.local$/i, "")];
    try {
      own.push(userInfo().username);
    } catch {}
    return [...list.all().map((d) => d.name), ...doorNames(), ...priorNames, ...addresses.known, ...own];
  };
  const startedAt = new Date().toISOString();
  const { everyMs: namesMs = NAMES_MS, now: namesNow = Date.now } = namesOptions;
  let names = frontDoorNames(configuration.frontDoor, hostNetwork);
  const priorNames = new Set<string>();
  let namesRead = namesNow();
  const workedOut = configuration.frontDoor.network && configuration.frontDoor.names.length === 0;
  const doorNames = (fresh = false): string[] => {
    if (fresh && workedOut && namesNow() - namesRead >= namesMs) {
      namesRead = namesNow();
      const now = homeNetworkNames(hostNetwork());
      if (now.join(" ") !== names.join(" ")) {
        for (const old of names) priorNames.add(old);
        names = now;
        log(`The network changed: the front door is now reached as ${names.length ? names.join(" and ") : "loopback only"}.`);
      }
    }
    return names;
  };
  const hosts = frontDoorHosts(configuration.frontDoor.port, names);
  const name = names[0] ?? "127.0.0.1";
  const own = configuration.frontDoor.cert && configuration.frontDoor.key ? { cert: configuration.frontDoor.cert, key: configuration.frontDoor.key } : null;
  const { cert, key, fingerprint }: { cert: string; key: string; fingerprint: string | null } = own
    ? { ...ownCertificate(own, name), fingerprint: null }
    : homeCertificate(home, names);
  const doorAddress = (fresh = false) => {
    const first = own ? name : doorNames(fresh)[0] ?? "127.0.0.1";
    return `https://${isIP(first) === 6 ? `[${first}]` : first}:${configuration.frontDoor.port}`;
  };
  let lastAddress: string | undefined;

  let encryption = readEncryption(home);
  let keys: Keys | undefined;
  const lock = (): SupervisorState["lock"] => (!encryption ? "off" : keys ? "unlocked" : "locked");
  let changing = false;
  let converting: Promise<void> | undefined;
  let closing = false;
  const keepAssistant = () => {
    if (lastAddress !== undefined && !changing && !closing && lock() !== "locked") assistant.keep();
  };

  const assistant: Kept<Started & { connectionEngine: string }> = new Kept("assistant engine", async (signal) => {
    const started = await startAssistantEngine({
      ...configuration.assistantEngine, connectionEngine: lastAddress!, output: paths.assistantEngineOutput, key: keys?.assistant,
      frontDoor: `https://127.0.0.1:${configuration.frontDoor.port}`,
    }, signal);
    if (started.connectionEngine !== lastAddress) {
      await started.stop();
      throw new Error("The connection engine moved to a new address while the assistant engine started.");
    }
    return started;
  }, log, () => (void takeAssistantKey(), void handGallery()), restartWait, {
    check: async () => ((await answersHealth(assistantSocket)) ? undefined : "did not answer its health check"), ...healthOptions,
  });

  const connection = new Kept<RunningMachine>("connection engine", async (signal) => {
    const running = await machine.start({ hosts, logins: paths.logins, hostKey: publicHalf(ownKey!) }, signal);
    try {
      await waitUntil("connection engine", () => answersHttp(running.address), running.exited, signal);
    } catch (error) {
      await running.stop();
      throw error;
    }
    return running;
  }, log, (running) => {
    lastAddress = running.address;
    void sendKeyList().then(() => forgetLeftoverLogins());
    const given = assistant.current?.connectionEngine;
    if (given !== undefined && given !== running.address) {
      log("The connection engine answers at a new address: the assistant engine starts again with it.");
      void assistant.current?.stop();
    }
    keepAssistant();
  }, restartWait, { check: (running) => machineHealth(running.address), ...healthOptions });

  let ownKey: DeviceKey | undefined = encryption ? undefined : hostKey(paths.hostKey);
  const assistantSocket = assistantSocketOf(configuration.assistantEngine.home);
  const list = deviceList(home);

  async function askAssistantOnce(command: string, input: unknown, withinMs?: number): Promise<Record<string, any>> {
    const { first, conn } = await askAssistant(assistantSocket, command, input, withinMs);
    conn.destroy();
    return first;
  }

  let assistantKey: string | undefined;
  let listed: RunningMachine | undefined;
  const sent = new WeakMap<RunningMachine, number>();
  let keyLists: Promise<void> = Promise.resolve();
  let keysChanged: DevicesAnswer["keysChanged"] = null;

  function keysOutside(reason: string): void {
    keysChanged = { at: new Date().toISOString(), reason };
    log(`The keys of the devices may have changed outside Your Canvas: ${reason} Every paired device is told.`);
  }

  const keyList = () => [
    ...list.paired().map((d) => ({ id: d.id, publicKey: d.publicKey, role: "person" })),
    ...(assistantKey ? [{ id: ASSISTANT_ENGINE, publicKey: assistantKey, role: "engine" }] : []),
  ];

  const sendKeyList = () => (keyLists = keyLists.then(() => giveKeyList()));
  async function giveKeyList(): Promise<void> {
    const running = connection.current;
    if (closing || !running || !ownKey || connection.state().state !== "running") return;
    const withAssistant = assistantKey !== undefined;
    const body = JSON.stringify(keyList());
    try {
      const res = await fetch(`${running.address}/host/devices`, {
        method: "PUT", body, signal: AbortSignal.timeout(KEY_LIST_MS),
        headers: { ...(await signatureHeaders(ownKey, "PUT", "/host/devices", body)), "content-type": "application/json" },
      });
      const answer = await res.json().catch(() => null);
      if (answer?.code === "protocol differs") {
        log(`The connection engine speaks protocol ${answer.reads}, and this supervisor ${PROTOCOL}: it gets no key list, so it answers no device. Set up your home again with one release.`);
        return;
      }
      if (!res.ok || !Number.isInteger(answer?.received)) throw new Error(answer?.error ?? `It answered ${res.status}.`);
      const count = (sent.get(running) ?? 0) + 1;
      sent.set(running, answer.received);
      if (answer.received !== count) {
        keysOutside(`The connection engine took ${answer.received} key lists since its start; the supervisor gave it ${count}.`);
        return giveKeyList();
      }
      if (withAssistant && listed !== running) log("The assistant engine's key is on the connection engine's key list.");
      if (withAssistant) listed = running;
      if (serves()) arrived();
    } catch (error) {
      if (closing || connection.current !== running || connection.state().state !== "running") return;
      log(`The connection engine did not take the key list, so its machine stops and starts again empty: ${error instanceof Error ? error.message : String(error)}`);
      await running.stop();
    }
  }

  const ready = (): boolean => lock() !== "locked" && connection.current !== undefined && listed === connection.current
    && connection.state().state === "running" && assistant.state().state === "running";
  const serves = () => ready() && connection.state().restarts === 0 && assistant.state().restarts === 0;

  let hasArrived = false;
  function arrived(): void {
    if (hasArrived) return;
    hasArrived = true;
    if (readRun(home)?.version === VERSION) {
      clearRun(home);
      log(`The update to release ${VERSION} arrived.`);
    }
    removeAside(home, place).catch((error: Error) => log(`What the update set aside could not be removed yet: ${error.message}`));
  }

  async function takeAssistantKey(): Promise<void> {
    try {
      const said = await askAssistantOnce("key.get", {});
      const key = said.data?.publicKey;
      if (!said.ok || said.data?.id !== ASSISTANT_ENGINE || !isPublicKey(key)) {
        throw new Error(said.error?.message ?? "It gave no key.");
      }
      if (said.data.protocol !== PROTOCOL) throw new Error(`It speaks protocol ${said.data.protocol ?? "none"}, and this supervisor ${PROTOCOL}: set up your home again with one release.`);
      if (key === assistantKey) return;
      assistantKey = key;
      await sendKeyList();
    } catch (error) {
      log(`The assistant engine's key could not be had, so the connection engine refuses it: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async function handGallery(): Promise<void> {
    const index = widgets.kept();
    if (!index || assistant.state().state !== "running") return;
    try {
      const said = await askAssistantOnce("gallery.take", { index }, GALLERY_TAKE_MS);
      if (!said.ok) throw new Error(said.error?.message ?? said.error?.code ?? "It refused it.");
    } catch (error) {
      log(`The assistant engine did not take the list of widgets: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async function engineAccounts(): Promise<string[]> {
    const running = connection.current;
    if (!ownKey || !running) throw new Refused(503, "The connection engine is not running right now, so the account cannot be checked.", { code: "engine unreachable", engine: "connection engine" });
    let res: Response;
    try {
      res = await fetch(`${running.address}/accounts`, { headers: await signatureHeaders(ownKey, "GET", "/accounts"), signal: AbortSignal.timeout(5_000) });
    } catch {
      throw new Refused(503, "The connection engine cannot be reached right now.", { code: "engine unreachable", engine: "connection engine" });
    }
    const listed = await res.json().catch(() => null);
    if (!res.ok || !Array.isArray(listed) || !listed.every((a) => typeof a?.id === "string")) throw new Refused(503, "The connection engine did not give its accounts.", { code: "engine unreachable", engine: "connection engine" });
    return listed.map((a) => a.id);
  }

  async function knownAccount(typed: unknown): Promise<string> {
    const account = accountId(typed);
    if (!(await engineAccounts()).includes(account)) throw new Refused(404, "There is no account with this id.", { code: "no such account" });
    return account;
  }

  async function forgetLeftoverLogins(): Promise<void> {
    if (closing || changeUnderWay || lock() === "locked" || !connection.current) return;
    try {
      if (!logins.list().length && !servers.list().servers.length && !mail.list().length) return;
      const asked = Date.now();
      const accounts = await engineAccounts();
      for (const account of logins.keepOnly(accounts, asked)) {
        log(`The saved login of the account ${account} was forgotten: the connection engine no longer has the account.`);
      }
      for (const account of servers.keepOnly(accounts, asked)) {
        log(`What your home kept for the MCP server ${account} was forgotten: the connection engine no longer has it.`);
      }
      for (const account of mail.keepOnly(accounts, asked)) {
        log(`The mail credentials of the account ${account} were forgotten: the connection engine no longer has it.`);
      }
    } catch (error) {
      if (!(error instanceof Refused && error.status === 503)) log(`The saved logins of removed accounts could not be forgotten yet: ${error instanceof Error ? error.message : String(error)}`);
    }
  }


  const form = (): LoginsForm => (!encryption ? { sealed: false } : !keys ? "locked" : { sealed: true, key: keys.files });
  const servers = mcpServers({ home, log, form, ...mcpOptions });
  const mail = mailStore({ home, log, form, ...mailOptions });
  const logins = savedLogins({ home, log, form, gallery: galleryFetcher({ address: configuration.connectionEngine.gallery, log, ca: gallery.ca }), mcp: servers, mail });
  const account = yourcanvasAccount({ ...accountOptions, address: configuration.account.address, home, form, log });
  const connected = connect({
    home, account: { address: configuration.account.address, token: () => account.token() }, acme: { directory: configuration.connect.acme, ca: connectOptions.acmeCa },
    log, ca: accountOptions.ca, timing: connectOptions.timing, now: connectOptions.now, wait: connectOptions.wait,
  });
  const addresses = homeAddresses({
    file: path.join(home, "front-door-ways.json"), frontDoor: configuration.frontDoor, base: () => doorNames(true),
    local: () => Object.values(hostNetwork === readHostNetwork ? networkInterfaces() : hostNetwork().interfaces)
      .flatMap((all) => (all ?? []).filter((i) => !i.internal).map((i) => i.address)),
    cert, connectHost: () => connected.side()?.host.split(":")[0], log, checks: namesOptions.checks,
  });
  const onHost = new Set<string>();
  const manage = async (local: () => boolean, input?: Record<string, unknown>) => {
    if (!input) return addresses.view(local() && lock() !== "locked");
    const editable = () => {
      if (lock() === "locked") throw new Refused(423, LOCKED, { code: "home locked" });
      if (closing || leaving || draining || holdingUpdatePid !== undefined) throw new Refused(409, "This home is restarting or updating. Try again when it is ready.");
      return local();
    };
    return addresses.change(input, editable);
  };

  async function changeLogin(how: "save" | "replace" | "either" | "remove", input: Record<string, unknown>, from: string): Promise<{ account: string; savedAt?: string }> {
    const where = from === TERMINAL ? "on the host's terminal" : from;
    const account = await knownAccount(input.account);
    if (how === "remove") {
      logins.remove(account);
      log(`The saved login of the account ${account} was removed ${where}.`);
      return { account };
    }
    const { savedAt, replaced } = logins.save(how, account, input.username, input.password);
    log(`A login for the account ${account} was ${replaced ? "replaced" : "saved"} ${where}.`);
    return { account, savedAt };
  }

  async function changeMail(how: "save" | "replace" | "remove", input: Record<string, unknown>, from: string): Promise<unknown> {
    const account = await knownAccount(input.account);
    if (how === "remove") {
      mail.remove(account);
      log(`The saved mail credentials of account ${account} were removed ${from}.`);
      return { account };
    }
    const kept = mail.save(how, account, input);
    log(`Mail credentials for account ${account} were ${kept.replaced ? "replaced" : "saved"} ${from}.`);
    return kept;
  }

  async function changeServer(how: "set" | "remove", input: Record<string, unknown>, from: string): Promise<unknown> {
    const account = await knownAccount(input.account);
    if (how === "remove") {
      servers.remove(account);
      log(`What your home kept for the MCP server ${account} was removed ${from}.`);
      return { account };
    }
    const kept = servers.set(account, input);
    log(`What your home keeps for the MCP server ${account} was set ${from}: ${kept.key ? "with a key" : "no key"}, ${kept.home ? "its address allowed on the home network" : "on the internet only"}.`);
    return kept;
  }

  log(`The supervisor ${VERSION} starts, with an engine machine of the kind ${machine.kind}.`);
  if (!releases) log("This host does not look for a newer release: it has no address to look at (it runs from a checkout, or its release's list names none).");
  const atStart = list.paired();
  log(`The device list holds ${atStart.length} paired device${atStart.length === 1 ? "" : "s"}${atStart.length ? `: ${atStart.map(named).join(", ")}` : ""}.`);
  const control = await serveControl(paths.socket, {
    state: () => state(),
    "pairing-link": ({ via }) => pairingLink(via),
    "this-machine": ({ device, addresses }) => onThisMachine(device, addresses),
    "windows-addresses": async (input) => {
      addresses.report(input.addresses);
      return true;
    },
    addresses: (input) => manage(() => true, Object.keys(input).length ? input : undefined),
    "reset-pairing": ({ confirm, secret }) => oneChange(() => resetPairing(confirm, secret)),
    unlock: (fields) => oneChange(() => unlock(fields, TERMINAL)),
    "encrypt-on": ({ password }) => oneChange(async () => encryptOn(password, TERMINAL)),
    "encrypt-on-confirm": ({ words }) => oneChange(() => encryptOnConfirm(words, TERMINAL)),
    "encrypt-off": ({ password }) => oneChange(() => encryptOff(password, TERMINAL)),
    restore: async (_fields, answered) => {
      if (lock() === "locked") throw new Refusal("This host is locked. Unlock it first: unlock", 423);
      return goBack("asked", TERMINAL, undefined, answered);
    },
    drain: async ({ pid }) => {
      if (!Number.isSafeInteger(pid) || (pid as number) <= 0) {
        throw new Refused(400, "Name the process that holds the update: drain needs a positive pid.");
      }
      const by = pid as number;
      if (leaving || draining || lettingGo || changing || changeUnderWay || (holdingUpdatePid !== undefined && holdingUpdatePid !== by)) {
        throw new Refused(409, "Your home restarts, goes back, updates or changes its encryption now: update it after.", { code: "update busy" });
      }
      if (assistant.state().state !== "running") return { cutOff: 0 };
      holdingUpdatePid = by;
      return { cutOff: await drain("update") };
    },
    "save-login": async (fields) => {
      if (lock() === "locked") throw new Refusal("This host is locked. Unlock it first: unlock", 423);
      return changeLogin("either", fields, TERMINAL);
    },
  }, log);
  const loginsPort = await logins.serve(paths.logins).catch(async (error) => {
    await control.close();
    throw new Error(`The saved logins' socket could not listen: ${error.message}`);
  });
  const widgets = galleryIndex({ ...gallery.index, address: configuration.connectionEngine.gallery, home, log, ca: gallery.ca, taken: () => void handGallery() });
  const likes = galleryLikes({ ...gallery.likes, address: configuration.connectionEngine.gallery, galleryToken: (refused) => account.galleryToken(refused), log, ca: gallery.ca });
  const door = await startFrontDoor({
    cert, key, port: configuration.frontDoor.port, network: configuration.frontDoor.network,
    hosts: (fresh) => frontDoorHosts(configuration.frontDoor.port, [...doorNames(fresh), ...addresses.accepted()]),
    addresses: (device, local, input) => manage(() => local && onHost.has(device) && list.find(device)?.revokedAt === null, input),
    client: configuration.frontDoor.client, connectionEngine: () => connection.current?.address,
    assistantSocket,
    find: (id) => list.find(id), state: (device) => state(device), startedAt: Date.parse(startedAt), log,
    locked: () => lock() === "locked",
    updates: {
      update: (device) => startUpdate(fromDevice(device)),
      check: async () => ({ outcome: await lookForRelease() }),
      restore: (device, input, answered) => goBack("asked", fromDevice(device), input.version, answered),
      restart: (device, input, answered) => restartHome(fromDevice(device), answered, input.now === true),
      log: () => {
        const engineLog = path.join(configuration.assistantEngine.home, "engine.log");
        const tokens = [`${engineLog}.1`, engineLog].flatMap(readOptionalLines).filter((l) => TOKEN_LINE.test(l));
        const names = { names: privateNames() };
        return {
          lines: [...scrubLines(lastLines(paths.log, Number.MAX_SAFE_INTEGER).lines, names, LOG_LINES), ...(tokens.length ? [TOKEN_HEADING, ...scrubLines(tokens, names, TOKEN_LINES)] : [])],
          version: VERSION, platform: process.platform, arch: process.arch,
        };
      },
    },
    connect: {
      side: () => connected.side(),
      view: () => connected.view(),
      on: (device) => connected.on(`from the device ${named(list.find(device)!)}`),
      off: (device) => connected.off(`from the device ${named(list.find(device)!)}`),
    },
    devices: {
      pair: (input, way) => pair(input, way === "connect" ? " through Connect" : ""),
      list: () => ({ devices: list.all().map(list.show), resetAt: list.resetAt(), keysChanged }),
      code: (device) => {
        const made = list.newCode(device);
        log(`The device ${named(list.find(device)!)} asked for a pairing code for a new device (Add a device).`);
        return made;
      },
      revoke: (device, id) => revoke(id, device),
    },
    fillAsked: (device: string, account: string, field: Field) => logins.allow(device, account, field),
    feedback: async (device, input) => {
      const names = { names: privateNames() };
      const body: Record<string, string> = { text: input.text, home: VERSION, platform: `${input.platform ?? "unknown"} · home ${process.platform} ${process.arch}`.slice(0, 64) };
      if (input.app) body.app = input.app;
      const diagnosis = input.diagnosis ? fitted(scrub(input.diagnosis, names), body) : "";
      if (diagnosis) body.diagnosis = diagnosis;
      const how = await account.feedback(body);
      log(`Feedback was sent to Your Canvas ${fromDevice(named(list.find(device)!))}, ${how}${diagnosis ? " and with a diagnosis" : ""}.`);
    },
    galleryIndex: () => widgets.answer(),
    galleryIcon: (id, v) => widgets.icon(id, v),
    galleryLikes: {
      likes: () => likes.likes(),
      like: (device, input) => likes.like(input.widget, input.liked, fromDevice(device)),
      report: (device, input) => likes.report(input.widget, input.reason, fromDevice(device)),
    },
    account: { view: () => account.view(), start: (device) => account.start(fromDevice(device)), signOut: (device) => account.signOut(fromDevice(device)) },
    logins: {
      list: () => ({ logins: logins.list() }),
      save: (device, input) => changeLogin("save", input, fromDevice(device)),
      replace: (device, input) => changeLogin("replace", input, fromDevice(device)),
      remove: (device, input) => changeLogin("remove", input, fromDevice(device)),
    },
    mail: {
      list: () => ({ accounts: mail.list() }),
      check: (_device, input) => mail.check(input),
      save: (device, input) => changeMail("save", input, fromDevice(device)),
      replace: (device, input) => changeMail("replace", input, fromDevice(device)),
      remove: (device, input) => changeMail("remove", input, fromDevice(device)),
      "oauth/start": async (device, input) => {
        const account = await knownAccount(input.account);
        const started = mail.oauthStart(device, account, input);
        log(`A mail sign-in for account ${account} was started ${fromDevice(device)}.`);
        return started;
      },
      "oauth/finish": (device, input) => mail.oauthFinish(device, input),
    },
    mcp: {
      list: () => servers.list(),
      set: (device, input) => changeServer("set", input, fromDevice(device)),
      remove: (device, input) => changeServer("remove", input, fromDevice(device)),
      discover: async (_device, input) => {
        const account = input.account === undefined ? undefined : await knownAccount(input.account);
        return servers.discover(input, account, account === undefined ? undefined : servers.record(account));
      },
      "sign-in": async (device, input) => {
        const account = await knownAccount(input.account);
        const started = await servers.signIn(account, device, input);
        log(`A sign-in to the MCP server ${account} at ${started.issuer} was started ${fromDevice(device)}.`);
        return started;
      },
      "sign-in/finish": (device, input) => servers.finish(device, input),
      "sign-out": async (device, input) => {
        const account = await knownAccount(input.account);
        const out = await servers.signOut(account);
        log(`The MCP server ${account} was signed out of ${fromDevice(device)}${out.revoked ? "; its provider revoked the sign-in" : ""}.`);
        return out;
      },
      client: async (device, input) => {
        const kept = servers.setClient(await knownAccount(input.account), input);
        log(`A client of your own at ${kept.issuer} was kept for the MCP servers ${kept.servers.join(", ")} ${fromDevice(device)}: ${kept.secret ? "with a secret" : "no secret"}.`);
        return kept;
      },
      "client/remove": async (device, input) => {
        const gone = servers.removeClient(input);
        log(`Your client at ${gone.issuer} was removed ${fromDevice(device)}.`);
        return gone;
      },
    },
    encryption: {
      async unlock(device, input) {
        try {
          await oneChange(() => unlock(input, fromDevice(device), device));
        } catch (error) {
          log(`The device ${device} tried to unlock the host: ${error instanceof Error ? error.message : String(error)}`);
          throw error;
        }
        return { lock: lock() };
      },
      "encryption/on": async (device, { password }) => oneChange(async () => encryptOn(password, fromDevice(device))),
      "encryption/confirm": async (device, { words }, progress) => {
        await oneChange(() => encryptOnConfirm(words, fromDevice(device), progress));
        return { lock: lock() };
      },
      "encryption/off": async (device, { password }, progress) => {
        await oneChange(() => encryptOff(password, fromDevice(device), progress));
        return { lock: lock() };
      },
      "encryption/password": async (device, { password, newPassword: chosen }) => oneChange(async () => changePassword(password, chosen, fromDevice(device))),
      "encryption/phrase": async (device, { password }) => oneChange(async () => newPhrase(password, fromDevice(device))),
      "encryption/remember": async (device, { password }) => oneChange(async () => remember(device, password)),
      "encryption/forget": async (device, input) => oneChange(async () => forget(device, input)),
    },
  }, { firstRequestMs: connectOptions.firstRequestMs }).catch(async (error) => {
    connected.stop();
    widgets.stop();
    account.stop();
    await loginsPort.close();
    await control.close();
    throw new Error(`The front door could not listen on port ${configuration.frontDoor.port}: ${error.message}`);
  });
  log(`The front door listens on ${configuration.frontDoor.network ? "the home network and " : ""}loopback, port ${door.port}${configuration.frontDoor.names.length === 0 && names.length > 0 ? `, reached as ${names.join(" and ")}` : ""}${own ? `, with its own certificate for ${name}` : ""}.`);
  const stopWatching = own ? watchOwnCertificate(own, name, (pair) => {
    door.secure(pair);
    addresses.renew(pair.cert);
  }, log, ownCertificateMs) : () => {};
  void addresses.refresh();
  const routes = setInterval(() => void addresses.refresh(), 30_000);
  routes.unref();
  connected.start(door.handOver);
  void widgets.refresh();
  if (encryption) log("Encryption is on: the supervisor is locked, and neither engine starts until it is unlocked from a paired device or on the host (unlock).");
  else keepEngines();
  const leftovers = setInterval(() => void forgetLeftoverLogins(), leftoverLoginsMs);
  leftovers.unref();

  let newer: string | undefined;
  let urgent = false;
  let lookFailed = false;
  let looking: Promise<LookOutcome> | undefined;
  const lookForRelease = (): Promise<LookOutcome> => (looking ??= (async (): Promise<LookOutcome> => {
    if (!releases) return "unavailable";
    try {
      const found = await newerRelease(releases.version, releases.from, releases.keys);
      if (found && found.version !== newer) log(`Release ${found.version} is out${found.urgent ? ", marked urgent" : ""}; this host runs ${releases.version}.`);
      newer = found?.version;
      urgent = found?.urgent ?? false;
      lookFailed = false;
      void takeUrgent();
      return "ok";
    } catch (error) {
      if (!lookFailed) log(`Could not look for a newer release: ${(error as Error).message}`);
      lookFailed = true;
      return "failed";
    }
  })().finally(() => (looking = undefined)));

  const outside = updateOptions.outside !== undefined ? updateOptions.outside : place ? outsideJob(home) : null;
  let launched = 0;
  const updateBusy = () => updateRuns(home) || updateLocked(home) || goingBack || (Date.now() - launched < LAUNCH_MS && !readRun(home));
  async function startUpdate(by: string): Promise<{ version: string; how: "home" }> {
    if (!newer) throw new Refused(409, "There is no newer release to update to.", { code: "no newer release" });
    if (lock() === "locked") throw new Refused(423, LOCKED, { code: "home locked" });
    if (!outside) throw new Refused(409, "This home runs from a checkout, so it does not update itself.", { code: "no updates here" });
    if (updateBusy() || leaving) throw new Refused(409, leaving ? "Your home restarts or goes back now: update it after." : "An update runs already.", { code: "update busy" });
    if (changing) throw new Refusal("A change of encryption is under way on this host.", 409, { code: "encryption busy" });
    launched = Date.now();
    clearRun(home);
    log(`An update to release ${newer} starts ${by}.`);
    try {
      await outside();
    } catch (error) {
      launched = 0;
      log(`The update to release ${newer} could not start: ${(error as Error).message}`);
      throw new Refused(500, "The update could not start. See the log.", { code: "update did not start" });
    }
    return { version: newer, how: "home" };
  }

  let tookUrgent: string | undefined;
  async function takeUrgent(): Promise<void> {
    if (!newer || !urgent || lock() === "locked" || closing || goingBack || changing || tookUrgent === newer || readRun(home)?.version === newer || restoredFrom(home)?.from === newer) return;
    if (!outside) return;
    tookUrgent = newer;
    await startUpdate(`by itself, as release ${newer} is urgent`).catch(() => {});
  }

  const steadyMs = updateOptions.steadyMs ?? UPDATE_STEADY_MS;
  const checkWaitMs = updateOptions.waitMs ?? CHECK_WAIT_MS;
  const checking = (): boolean => {
    const made = readCopy(home);
    return made !== undefined && !made.runs && made.to === VERSION && (!place || currentRelease(place) === VERSION);
  };
  let unlockedSince: number | undefined;
  let goingBack = false;
  let lookingHealthy = false;
  function checkTick(): void {
    if (holdingUpdatePid !== undefined && !draining && !lettingGo && !runs(holdingUpdatePid, bootId())) {
      const letGo = () => ((holdingUpdatePid = undefined), log("The update did not take over, so the assistant engine starts new runs again."));
      if (assistant.state().state !== "running") letGo();
      else {
        lettingGo = true;
        void askAssistantOnce("runs.hold", { on: false }, HEALTH_MS).then((said) => void (said.ok && letGo()), () => {}).finally(() => (lettingGo = false));
      }
    }
    if (goingBack || closing || !checking()) return;
    if (lock() === "locked") return void (unlockedSince = undefined);
    const now = Date.now();
    unlockedSince ??= now;
    const engines = [connection.state(), assistant.state()];
    if (engines.every((e) => e.state === "running" && now - Date.parse(e.since) >= steadyMs)) {
      if (lookingHealthy) return;
      lookingHealthy = true;
      void Promise.all([connection.healthy(), assistant.healthy()]).then((healthy) => {
        lookingHealthy = false;
        if (!healthy.every(Boolean) || goingBack || closing || !checking()) return;
        markRuns(home);
        arrived();
        log(`Release ${VERSION} runs: both engines ran steadily after the update. The release before it and the copy of your data stay 7 days as the way back.`);
      });
      if (now - unlockedSince < checkWaitMs) return;
    }
    const failing = engines.find((e) => e.restarts >= 3 || (e.state === "stopped" && e.lastExit));
    if (!failing && now - unlockedSince < checkWaitMs) return;
    const why = failing ? `an engine does not start (${failing.lastExit ?? "it did not say why"})` : `both engines did not run steadily within ${Math.round(checkWaitMs / 60_000)} minutes`;
    void goBack(why, ITSELF).catch((error: Error) => log(`Your home could not go back by itself: ${error.message}`));
  }
  const checks = setInterval(checkTick, updateOptions.everyMs ?? CHECK_EVERY_MS);
  checks.unref();

  async function goBack(why: string, by: string, version?: unknown, answered: Promise<void> = Promise.resolve()): Promise<{ version: string }> {
    const itself = by === ITSELF;
    const pair = place ? kept(home, place) : undefined;
    if (!pair || !place) throw new Refused(409, "There is no release to go back to.", { code: "nothing to go back to" });
    if (version !== undefined && version !== pair.from) throw new Refused(409, `Your home goes back to release ${pair.from}, not ${String(version)}.`, { code: "nothing to go back to" });
    if (!itself && changing) throw new Refusal("A change of encryption is under way on this host.", 409, { code: "encryption busy" });
    if (!itself && (leaving || draining || holdingUpdatePid !== undefined)) throw new Refused(409, "Your home restarts or updates now.", { code: "update busy" });
    const release = goingBack ? undefined : takeRestoreLock(home);
    if (!release) throw new Refused(409, "Your home is going back already.", { code: "update busy" });
    goingBack = true;
    log(`Your home goes back to release ${pair.from} ${by}: ${why}. Everything stops, and your data goes back to how it was at ${pair.madeAt}.`);
    if (!itself) leaving = "go back";
    void (async () => {
      await answered;
      if (!itself) await drain("go back");
      await stopSupervisor();
      try {
        await restoreKept(home, place);
        log(`Your home went back to release ${pair.from}. It starts again as that release.`);
        if (itself && !updateRuns(home)) setRun(home, { version: VERSION, stage: "switch", failed: `Your home went back to release ${pair.from} by itself: ${why}.`, wentBack: true });
      } catch (error) {
        markRuns(home);
        log(`Your home could not go back: ${(error as Error).message}. It stays on release ${VERSION}.`);
      } finally {
        release();
      }
      (updateOptions.again ?? (() => process.exit(RESTART_EXIT)))();
    })();
    return { version: pair.from };
  }

  async function restartHome(by: string, answered: Promise<void> = Promise.resolve(), now = false): Promise<{ restarting: true }> {
    if (leaving === "restart") {
      if (now && draining) {
        log(`Your home restarts now, as asked ${by}, without waiting for the running tasks.`);
        draining.cut();
      }
      return { restarting: true };
    }
    if (updateBusy() || leaving || draining || holdingUpdatePid !== undefined) throw new Refused(409, "An update or a going back runs: your home restarts after it.", { code: "update busy" });
    if (changeUnderWay || changing) throw new Refusal("A change of encryption is under way on this host.", 409, { code: "encryption busy" });
    leaving = "restart";
    log(`Your home restarts, as asked ${by}.`);
    void (async () => {
      await answered;
      if (!now) await drain("restart");
      await stopSupervisor();
      (updateOptions.again ?? (() => process.exit(RESTART_EXIT)))();
    })();
    return { restarting: true };
  }

  let leaving: "restart" | "go back" | undefined;
  let draining: { for: Leaving; tasks: number; cut: () => void } | undefined;
  let holdingUpdatePid: number | undefined;
  let lettingGo = false;
  async function drain(why: Leaving): Promise<number> {
    if (assistant.state().state !== "running") return 0;
    let cut!: () => void;
    const cutShort = new Promise<"cut">((resolve) => (cut = () => resolve("cut")));
    const until = performance.now() + (updateOptions.drainMs ?? DRAIN_MS);
    const waits = (n: number) => `${n} running task${n === 1 ? "" : "s"}`;
    draining = { for: why, tasks: 0, cut };
    try {
      for (let first = true; ; first = false) {
        let running: number;
        try {
          const said = await askAssistantOnce("runs.hold", { on: true }, HEALTH_MS);
          if (!said.ok || !Number.isInteger(said.data?.running)) throw new Error(said.error?.message ?? "It did not say how many runs go on.");
          running = said.data.running;
        } catch (error) {
          log(`Your home ${LEAVES[why]} without waiting for running tasks: the assistant engine did not hold its runs (${error instanceof Error ? error.message : String(error)}).`);
          return 0;
        }
        draining.tasks = running;
        if (running === 0) return 0;
        if (first) log(`Your home waits for ${waits(running)} to finish before it ${LEAVES[why]}, at most ${Math.round((until - performance.now()) / 60_000)} minutes.`);
        const left = until - performance.now();
        if (left <= 0) {
          log(`${waits(running)[0]!.toUpperCase()}${waits(running).slice(1)} did not finish in time: they stop now.`);
          return running;
        }
        if (await Promise.race([sleep(Math.min(updateOptions.drainPollMs ?? DRAIN_POLL_MS, left)), cutShort]) === "cut") return running;
      }
    } finally {
      draining = undefined;
    }
  }

  const sweep = () => {
    trimInPlace(path.join(home, "supervisor.out"));
    try {
      const said = sweepKept(home, place, { free: updateOptions.free });
      if (said) log(said);
    } catch (error) {
      log(`The copy of your data from before the update could not be looked at: ${(error as Error).message}`);
    }
  };
  if (lock() === "locked") arrived();
  sweep();
  const sweeps = setInterval(sweep, updateOptions.sweepMs ?? SWEEP_MS);
  sweeps.unref();
  void lookForRelease();
  const releaseLooks = setInterval(() => void lookForRelease(), releases?.everyMs ?? RELEASES_MS);
  releaseLooks.unref();

  function keepEngines(): void {
    connection.keep();
    if (machine.fixedAddress === undefined) return;
    lastAddress ??= machine.fixedAddress;
    keepAssistant();
  }

  function startEngines(): void {
    ownKey = hostKey(paths.hostKey, keys?.files);
    keepEngines();
  }

  let changeUnderWay = false;
  async function oneChange<T>(work: () => Promise<T>): Promise<T> {
    if (changeUnderWay) throw new Refusal("Another change of encryption is under way on this host.", 409, { code: "encryption busy" });
    if (leaving || draining || holdingUpdatePid !== undefined) throw new Refusal("Your home restarts or updates now: change its encryption after.", 409, { code: "encryption busy" });
    changeUnderWay = true;
    try {
      return await work();
    } finally {
      changeUnderWay = false;
    }
  }

  function convert(work: () => Promise<void>, turning: "on" | "off"): Promise<void> {
    if (closing) return Promise.reject(new Refusal("The supervisor is stopping, so encryption does not change now.", 409, { code: "encryption busy" }));
    const what = `Turning encryption ${turning}`;
    changing = true;
    const whole = (async () => {
      await drain("encryption");
      await assistant.stop();
      try {
        await work();
      } catch (error) {
        log(`${what} stopped on the way: ${error instanceof Error ? error.message : String(error)}`);
        throw new Refused(500, `${what} stopped on the way. Nothing was lost: restart the supervisor and unlock it to go on.`, { code: "conversion stopped", turning });
      }
      changing = false;
      keepAssistant();
    })();
    converting = whole.catch(() => {});
    return whole;
  }

  async function finishOn(progress: Progress = () => {}): Promise<void> {
    await convert(() => sealAll(home, configuration.assistantEngine, keys!, (c) => progress("converting", { ...c })), "on");
    encryption = { ...encryption!, state: "on" };
    writeEncryption(home, encryption);
  }

  async function finishOff(progress: Progress = () => {}): Promise<void> {
    await convert(async () => {
      await openAll(home, configuration.assistantEngine, keys!, (c) => progress("converting", { ...c }));
      rmSync(encryptionPath(home));
      encryption = undefined;
      keys = undefined;
    }, "off");
  }

  async function unlock({ password, phrase, newPassword: chosen, secret }: Record<string, unknown>, where: string, device?: string): Promise<string> {
    if (!encryption) throw new Refusal("Encryption is off on this host, so there is nothing to unlock.", 409, { code: "encryption off" });
    if (keys) throw new Refusal("This host is unlocked already.", 409, { code: "already unlocked" });
    let dataKey: Buffer;
    if (secret !== undefined) {
      if (device === undefined || !remembers(encryption, device)) throw new Refusal(NOT_REMEMBERED, 403, { code: "not remembered" });
      dataKey = braked(home, () => openWithRememberer(encryption!, device, secret));
    } else if (phrase !== undefined) {
      newPassword(chosen);
      dataKey = braked(home, () => openWithPhrase(encryption!, phrase));
      encryption = withNewPassword(encryption, dataKey, chosen as string);
      writeEncryption(home, encryption);
    } else dataKey = braked(home, () => openWithPassword(encryption!, password));
    log(secret !== undefined ? `The host was unlocked ${where}, with the password it remembers.`
      : phrase !== undefined ? `The host was unlocked ${where} with the recovery phrase, and a new password was chosen.` : `The host was unlocked ${where}.`);
    await unlocked(dataKey);
    return "Unlocked. Both engines start now.";
  }

  async function unlocked(dataKey: Buffer): Promise<void> {
    keys = derivedKeys(dataKey);
    if (encryption!.state === "preparing") await finishOn();
    if (encryption?.state === "turning off") await finishOff();
    startEngines();
    void takeUrgent();
  }

  let pending: { encryption: Encryption; dataKey: Buffer; ask: [number, number]; words: [string, string]; until: number; where: string } | undefined;

  function encryptOn(password: unknown, where: string): { phrase: string[]; ask: [number, number] } {
    if (encryption) throw new Refusal("Encryption is on already.", 409, { code: "encryption on" });
    const made = newEncryption(newPassword(password));
    const ask = twoWords();
    pending = { encryption: made.encryption, dataKey: made.dataKey, ask, words: [made.phrase[ask[0] - 1], made.phrase[ask[1] - 1]], until: Date.now() + PHRASE_WAITS_MS, where };
    return { phrase: made.phrase, ask };
  }

  async function encryptOnConfirm(words: unknown, where: string, progress: Progress = () => {}): Promise<string> {
    if (!pending || Date.now() > pending.until) throw new Refusal("No recovery phrase is waiting to be confirmed. Start again: encrypt on", 409, { code: "phrase not waiting" });
    if (pending.where !== where) throw new Refusal("This recovery phrase waits for the device it was given to.", 409, { code: "phrase for another device" });
    const waiting = pending;
    pending = undefined;
    const typed = Array.isArray(words) ? words.map((w) => (typeof w === "string" ? w.trim().toLowerCase() : "")) : [];
    if (typed.length !== 2 || typed[0] !== waiting.words[0] || typed[1] !== waiting.words[1]) {
      throw new Refusal(`Those are not words ${waiting.ask[0]} and ${waiting.ask[1]} of the recovery phrase. Nothing was encrypted. Start again: encrypt on`, 422, { code: "phrase words wrong", first: waiting.ask[0], second: waiting.ask[1] });
    }
    encryption = waiting.encryption;
    writeEncryption(home, encryption);
    keys = derivedKeys(waiting.dataKey);
    log(`Encryption is being turned on ${where}: the assistant engine stops while the sign-ins and the keys are sealed.`);
    progress("preparing");
    await finishOn(progress);
    log("Encryption is on.");
    progress("on");
    return `Encryption is on. After a restart this host stays locked until you unlock it: unlock\n${NOT_ENCRYPTED}`;
  }

  async function encryptOff(password: unknown, where: string, progress: Progress = () => {}): Promise<string> {
    if (!encryption) throw new Refusal("Encryption is off already.", 409, { code: "encryption off" });
    const wasLocked = !keys;
    keys = derivedKeys(braked(home, () => openWithPassword(encryption!, password)));
    if (encryption.state === "preparing") await finishOn();
    encryption = { ...encryption, state: "turning off" };
    writeEncryption(home, encryption);
    log(`Encryption is being turned off ${where}: the assistant engine stops while the sign-ins and the keys are written unencrypted.`);
    progress("turning off");
    await finishOff(progress);
    log("Encryption is off.");
    progress("off");
    if (wasLocked) startEngines();
    return "Encryption is off. Sign-ins and keys are stored unencrypted on this host again.";
  }

  function changePassword(current: unknown, chosen: unknown, where: string): Record<string, never> {
    if (!encryption) throw new Refusal("Encryption is off on this host.", 409, { code: "encryption off" });
    newPassword(chosen);
    const dataKey = braked(home, () => openWithPassword(encryption!, current));
    encryption = withNewPassword(encryption, dataKey, chosen as string);
    writeEncryption(home, encryption);
    log(`The password was changed ${where}.`);
    return {};
  }

  function newPhrase(password: unknown, where: string): { phrase: string[] } {
    if (!encryption) throw new Refusal("Encryption is off on this host.", 409, { code: "encryption off" });
    const made = withNewPhrase(encryption, braked(home, () => openWithPassword(encryption!, password)));
    encryption = made.encryption;
    writeEncryption(home, encryption);
    log(`A new recovery phrase was made ${where}; the old one no longer opens anything.`);
    return { phrase: made.phrase };
  }

  function remember(device: string, password: unknown): { secret: string } {
    if (!encryption) throw new Refusal("Encryption is off on this host, so there is no password to remember.", 409, { code: "encryption off" });
    const made = withRememberer(encryption, braked(home, () => openWithPassword(encryption!, password)), device);
    encryption = made.encryption;
    writeEncryption(home, encryption);
    log(`The device ${device} remembers the password from now on.`);
    return { secret: made.secret };
  }

  function forget(device: string, input: Record<string, unknown>): Record<string, never> {
    if (Object.keys(input).length) throw new Refusal("Forgetting takes nothing: it is for the device that asks, its own rememberer only.", 422);
    if (!remembers(encryption, device)) throw new Refusal("This device does not remember the password.", 404, { code: "nothing remembered" });
    encryption = keepingRememberers(encryption!, (d) => d !== device);
    writeEncryption(home, encryption);
    log(`The device ${device} no longer remembers the password: it asked itself.`);
    return {};
  }

  async function onThisMachine(device: unknown, windows: unknown): Promise<string> {
    if (typeof device !== "string") throw new Error("Name the device by its id: this-machine needs a device.");
    if (list.find(device)?.revokedAt !== null) {
      throw new Error("There is no paired device with this id.");
    }
    if (windows !== undefined) addresses.report(windows);
    if (!onHost.has(device)) log(`The device ${device} runs on this host, as a program on it said over the supervisor's socket.`);
    onHost.add(device);
    return `The device ${device} runs on this host.`;
  }

  async function state(device?: string): Promise<SupervisorState> {
    const running = connection.current;
    const [connectionHealth, assistantSaid] = await Promise.all([running ? healthOf(running.address) : null, assistant.current ? assistantHealth() : null]);
    const pair = place ? kept(home, place) : undefined;
    const run = readRun(home);
    const restored = restoredFrom(home);
    return {
      supervisor: {
        version: VERSION, startedAt, ...(newer ? { newer, urgent } : {}), ...(run ? { update: run } : {}),
        ...(pair && !goingBack ? { previous: { version: pair.from, madeAt: pair.madeAt, until: pair.until } } : {}),
        checking: checking(), ...(restored ? { restoredFrom: restored.from } : {}), ready: ready(),
        ...(draining?.tasks ? { waiting: { for: draining.for, tasks: draining.tasks } } : {}),
      },
      protocol: { oldest: OLDEST_PROTOCOL, newest: PROTOCOL },
      frontDoor: { address: doorAddress(true), ...(configuration.frontDoor.network && { addresses: addresses.addresses() }), certificate: fingerprint, connect: connected.shown() },
      engineMachine: { kind: machine.kind },
      connectionEngine: { ...connection.state(), health: connectionHealth },
      assistantEngine: { ...assistant.state(), health: assistantSaid },
      lock: lock(),
      remembered: encryption?.rememberers.map((r) => r.device) ?? [],
      ...(device === undefined ? {} : { thisMachine: onHost.has(device) }),
    };
  }

  async function assistantHealth(): Promise<unknown> {
    try {
      const first = await askAssistantOnce("health", {}, HEALTH_MS);
      return first.ok ? first.data : null;
    } catch {
      return null;
    }
  }

  async function pairingLink(via?: unknown): Promise<string> {
    if (!list.hostMayPair()) throw new Refused(409, "A device is already paired with this host, so a new device pairs only with a code from a paired device (Add a device).", { code: "first device only" });
    if (via !== undefined) await addresses.refresh();
    const address = via === undefined ? doorAddress(true) : addresses.via(via);
    const { code } = list.newCode("host");
    log("A pairing link was made.");
    const other = connected.shown();
    const viaConnect = other ? `&connect=${new URL(other.address).host}&connectKey=${other.keys[0]}` : "";
    return `${address}/#code=${code}&${fingerprint ? `certificate=${fingerprint}` : "trust=ca"}${viaConnect}`;
  }

  async function pair(input: Record<string, unknown>, through = ""): Promise<ShownDevice> {
    const device = list.pair(input);
    log(`The device ${named(device)} was paired${through}, added ${device.addedBy === "host" ? "on the host" : `by the device ${named(list.find(device.addedBy) ?? { id: device.addedBy, name: "?" })}`}.`);
    await sendKeyList();
    return list.show(device);
  }

  async function revoke(id: string, by: string): Promise<ShownDevice> {
    const device = list.revoke(id, by);
    log(`The device ${named(device)} was revoked by ${by === id ? "itself" : `the device ${named(list.find(by)!)}`}.`);
    if (encryption && remembers(encryption, id)) {
      encryption = keepingRememberers(encryption, (d) => d !== id);
      writeEncryption(home, encryption);
      log(`The password is no longer remembered by the device ${id}: it was revoked.`);
    }
    onHost.delete(id);
    logins.forgetDevice(id);
    door.endStreamsOf(id);
    await sendKeyList();
    return list.show(device);
  }

  async function resetPairing(confirm: unknown, secret: unknown): Promise<string> {
    if (confirm !== RESET_PAIRING_WORDS) throw new Error("Pairing is reset only from the supervisor's command line on this host: reset-pairing.");
    if (encryption) {
      const dataKey = braked(home, () => openWithEither(encryption!, secret));
      if (!keys) {
        log("The host was unlocked on its terminal, to reset pairing.");
        await unlocked(dataKey);
      }
    }
    const revoked = list.reset();
    const said = `${revoked.length} device${revoked.length === 1 ? " was" : "s were"} revoked`;
    log(`Pairing was reset on the host: ${said}. The connection engine starts again, so that nothing a revoked device had open stays open.`);
    if (encryption) {
      encryption = keepingRememberers(encryption, () => false);
      writeEncryption(home, encryption);
    }
    onHost.clear();
    for (const d of revoked) logins.forgetDevice(d.id);
    log("No device remembers the password any more, and the devices on this host are forgotten.");
    await account.signOut("at a pairing reset on the host").catch(() => {});
    door.endStreams();
    await sendKeyList();
    const running = connection.current;
    if (running) void running.stop();
    return `Pairing was reset: ${said}. A first device pairs again with a new pairing link.`;
  }

  let stopping: Promise<void> | undefined;
  function stopSupervisor(): Promise<void> {
    return (stopping ??= (async () => {
        closing = true;
        clearInterval(leftovers);
        clearInterval(releaseLooks);
        clearInterval(checks);
        clearInterval(sweeps);
        clearInterval(routes);
        stopWatching();
        log("The supervisor stops: first the front door, then both engines at once.");
        connected.stop();
        await converting;
        await door.close();
        widgets.stop();
        account.stop();
        await Promise.all([assistant.stop(), connection.stop()]);
        await loginsPort.close();
        await control.close();
        removeSocketFolder(home);
        log("The supervisor has stopped.");
      })());
  }
  return {
    state,
    pairingLink,
    galleryToken: (refused) => account.galleryToken(refused),
    stop: stopSupervisor,
  };
}
