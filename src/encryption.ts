import type { Coded } from "@yourcanvas/protocol/codes";
import { spawn } from "node:child_process";
import { argon2Sync, hkdfSync, randomBytes, randomInt } from "node:crypto";
import { closeSync, existsSync, fsyncSync, openSync, readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { fromPhrase, PHRASE_BYTES, PhraseRefused, toPhrase } from "./recovery-phrase.ts";
import { DoesNotOpen, readSealed, seal, sealedPath, unseal, writeSealed, writeWhole } from "@yourcanvas/protocol/sealed";
import { Refused } from "./signing.ts";

/** RFC 9106's second recommendation, for little memory; timed on a Mac and a Pi in docs/lessons.md. */
const ARGON2 = { memory: 65_536, passes: 3, parallelism: 4 } as const;

export interface Encryption {
  state: "preparing" | "on" | "turning off";
  password: { argon2id: { memory: number; passes: number; parallelism: number; salt: string }; dataKey: string };
  recoveryPhrase: { dataKey: string };
  rememberers: { device: string; dataKey: string }[];
}

export interface Keys {
  files: Buffer;
  assistant: Buffer;
}

export class Refusal extends Refused {
  constructor(message: string, status = 403, coded?: Coded) {
    super(status, message, coded);
  }
}

export const encryptionPath = (home: string) => path.join(home, "encryption.json");

export function readEncryption(home: string): Encryption | undefined {
  const file = encryptionPath(home);
  if (!existsSync(file)) return undefined;
  const e = JSON.parse(readFileSync(file, "utf8"));
  const a = e?.password?.argon2id;
  const fits = ["preparing", "on", "turning off"].includes(e?.state) && typeof e.password.dataKey === "string" && typeof e.recoveryPhrase?.dataKey === "string"
    && Number.isInteger(a?.memory) && Number.isInteger(a.passes) && Number.isInteger(a.parallelism) && typeof a.salt === "string";
  e.rememberers ??= [];
  const remembers = Array.isArray(e.rememberers) && e.rememberers.every((r: any) => typeof r?.device === "string" && typeof r.dataKey === "string");
  if (!fits || !remembers) throw new Error(`${file} is not as the supervisor writes it.`);
  return e;
}

export const writeEncryption = (home: string, e: Encryption) => writeWhole(encryptionPath(home), `${JSON.stringify(e, null, 2)}\n`);

export function newPassword(password: unknown): string {
  if (typeof password !== "string" || !password.trim()) throw new Refusal("A password cannot be empty.", 422, { code: "password empty" });
  return password;
}

function passwordKey(password: string, { memory, passes, parallelism, salt }: Encryption["password"]["argon2id"]): Buffer {
  const message = Buffer.from(password.normalize("NFC"), "utf8");
  try {
    return argon2Sync("argon2id", { message, nonce: Buffer.from(salt, "base64url"), memory, passes, parallelism, tagLength: 32 });
  } finally {
    message.fill(0);
  }
}

function passwordEnvelope(dataKey: Buffer, password: string): Encryption["password"] {
  const argon2id = { ...ARGON2, salt: randomBytes(16).toString("base64url") };
  return { argon2id, dataKey: seal(passwordKey(password, argon2id), "password", dataKey) };
}

function phraseEnvelope(dataKey: Buffer): { recoveryPhrase: Encryption["recoveryPhrase"]; phrase: string[] } {
  const phraseBytes = randomBytes(PHRASE_BYTES);
  return { recoveryPhrase: { dataKey: seal(phraseBytes, "recovery phrase", dataKey) }, phrase: toPhrase(phraseBytes) };
}

export function newEncryption(password: string): { encryption: Encryption; dataKey: Buffer; phrase: string[] } {
  const dataKey = randomBytes(32);
  const { recoveryPhrase, phrase } = phraseEnvelope(dataKey);
  return { encryption: { state: "preparing", password: passwordEnvelope(dataKey, newPassword(password)), recoveryPhrase, rememberers: [] }, dataKey, phrase };
}

export function withNewPhrase(e: Encryption, dataKey: Buffer): { encryption: Encryption; phrase: string[] } {
  const { recoveryPhrase, phrase } = phraseEnvelope(dataKey);
  return { encryption: { ...e, recoveryPhrase }, phrase };
}

export const withNewPassword = (e: Encryption, dataKey: Buffer, password: string): Encryption => ({ ...e, password: passwordEnvelope(dataKey, newPassword(password)) });

const remembererKey = (secret: Buffer) => Buffer.from(hkdfSync("sha256", secret, Buffer.alloc(0), "rememberer", 32));
const remembererRole = (device: string) => `rememberer ${device}`;

export function withRememberer(e: Encryption, dataKey: Buffer, device: string): { encryption: Encryption; secret: string } {
  const secret = randomBytes(32);
  const rememberer = { device, dataKey: seal(remembererKey(secret), remembererRole(device), dataKey) };
  return { encryption: { ...e, rememberers: [...e.rememberers.filter((r) => r.device !== device), rememberer] }, secret: secret.toString("base64url") };
}

export const keepingRememberers = (e: Encryption, keep: (device: string) => boolean): Encryption => ({ ...e, rememberers: e.rememberers.filter((r) => keep(r.device)) });

export const remembers = (e: Encryption | undefined, device: string) => !!e?.rememberers.some((r) => r.device === device);

export function openWithRememberer(e: Encryption, device: string, secret: unknown): Buffer {
  const rememberer = e.rememberers.find((r) => r.device === device);
  if (!rememberer || typeof secret !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(secret)) throw new Refusal(NOT_REMEMBERED, 403, { code: "not remembered" });
  try {
    return unseal(remembererKey(Buffer.from(secret, "base64url")), remembererRole(device), rememberer.dataKey);
  } catch (error) {
    if (error instanceof DoesNotOpen) throw new Refusal(NOT_REMEMBERED, 403, { code: "not remembered" });
    throw error;
  }
}

export const NOT_REMEMBERED = "This device no longer remembers your home's password. Type your password.";

export function twoWords(): [number, number] {
  const first = randomInt(1, 13);
  const second = (first + randomInt(1, 12) - 1) % 12 + 1;
  return first < second ? [first, second] : [second, first];
}

export function openWithPassword(e: Encryption, password: unknown): Buffer {
  if (typeof password !== "string" || !password) throw new Refusal("That password is not right.", 403, { code: "password wrong" });
  try {
    return unseal(passwordKey(password, e.password.argon2id), "password", e.password.dataKey);
  } catch (error) {
    if (error instanceof DoesNotOpen) throw new Refusal("That password is not right.", 403, { code: "password wrong" });
    throw error;
  }
}

export function openWithPhrase(e: Encryption, phrase: unknown): Buffer {
  try {
    return unseal(fromPhrase(typeof phrase === "string" ? phrase : ""), "recovery phrase", e.recoveryPhrase.dataKey);
  } catch (error) {
    if (error instanceof PhraseRefused) throw new Refusal(error.message, 403, error.coded);
    if (error instanceof DoesNotOpen) throw new Refusal("That recovery phrase is not right.", 403, { code: "phrase wrong" });
    throw error;
  }
}

export function openWithEither(e: Encryption, typed: unknown): Buffer {
  try {
    return openWithPassword(e, typed);
  } catch (error) {
    if (!(error instanceof Refusal) || typeof typed !== "string" || typed.trim().split(/\s+/).length !== 12) throw error;
  }
  try {
    return openWithPhrase(e, typed);
  } catch (error) {
    if (error instanceof Refusal) throw new Refusal("That is neither the password nor the recovery phrase.");
    throw error;
  }
}

export const derivedKeys = (dataKey: Buffer): Keys => ({
  files: Buffer.from(hkdfSync("sha256", dataKey, Buffer.alloc(0), "files", 32)),
  assistant: Buffer.from(hkdfSync("sha256", dataKey, Buffer.alloc(0), "assistant", 32)),
});

interface SealedFile {
  file: string;
  key: keyof Keys;
}

export interface Converting {
  file: string;
  of: "supervisor" | "assistant engine";
  number: number;
  total: number;
}

export interface AssistantAt {
  home: string;
  code: string;
}

function toConvert(home: string, assistantHome: string, has: (file: string) => boolean): { files: (SealedFile & { converting: Converting })[]; conversations: Converting } {
  const files = sealedFiles(home, assistantHome).filter(({ file }) => has(file));
  const total = files.length + 1;
  return {
    files: files.map((f, i) => ({
      ...f,
      converting: { file: path.basename(f.file), of: f.key === "files" ? "supervisor" : "assistant engine", number: i + 1, total },
    })),
    conversations: { file: "conversations", of: "assistant engine", number: total, total },
  };
}

function convertConversations(engine: AssistantAt, key: Buffer, way: "--seal" | "--open"): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(engine.code, "src", "convert.ts"), "--home", engine.home, way], { cwd: engine.code, stdio: ["pipe", "ignore", "pipe"] });
    let said = "";
    child.stderr.setEncoding("utf8").on("data", (d: string) => (said = (said + d).slice(-2000)));
    child.stdin.on("error", () => {});
    child.stdin.end(`${key.toString("base64url")}\n`);
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`The assistant engine's conversations could not be ${way === "--seal" ? "sealed" : "opened"} (${signal ?? `exit ${code}`}): ${said.trim()}`));
    });
  });
}

const KEEPS = /^(host-key\.json|logins\.json|account\.json|mcp\.json|mail\.json)$/;
const ASSISTANT_KEEPS = /^(device-key\.json|sign-in-.+\.json|memory\.json)$/;
const LEFTOVER = /^(host-key\.json|device-key\.json|logins\.json|account\.json|mcp\.json|mail\.json|sign-in-.+\.json|memory\.json)(\.sealed)?(\.[0-9a-f]+)?\.new$/;

function sealedFiles(home: string, assistantHome: string): SealedFile[] {
  const named = (dir: string, keeps: RegExp) => (existsSync(dir) ? [...new Set(readdirSync(dir).map((n) => n.replace(/\.sealed$/, "")))].filter((n) => keeps.test(n)).sort() : []);
  return [
    ...named(home, KEEPS).map((n) => ({ file: path.join(home, n), key: "files" as const })),
    ...named(assistantHome, ASSISTANT_KEEPS).map((n) => ({ file: path.join(assistantHome, n), key: "assistant" as const })),
  ];
}

function onDisk(dir: string): void {
  if (!existsSync(dir)) return;
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function removeLeftovers(dirs: string[]): void {
  for (const dir of dirs.filter((d) => existsSync(d))) {
    for (const n of readdirSync(dir)) if (LEFTOVER.test(n)) rmSync(path.join(dir, n), { force: true });
    onDisk(dir);
  }
}

export async function sealAll(home: string, engine: AssistantAt, keys: Keys, progress: (c: Converting) => void = () => {}): Promise<void> {
  const assistantHome = engine.home;
  const { files, conversations } = toConvert(home, assistantHome, existsSync);
  for (const { file, key, converting } of files) {
    progress(converting);
    const text = readFileSync(file, "utf8");
    writeSealed(file, keys[key], text);
    if (readSealed(file, keys[key]) !== text) throw new Error(`${path.basename(file)} did not read back as it was sealed; it was kept as it was.`);
    rmSync(file);
  }
  progress(conversations);
  await convertConversations(engine, keys.assistant, "--seal");
  removeLeftovers([home, assistantHome]);
}

export async function openAll(home: string, engine: AssistantAt, keys: Keys, progress: (c: Converting) => void = () => {}): Promise<void> {
  const assistantHome = engine.home;
  const { files, conversations } = toConvert(home, assistantHome, (f) => existsSync(sealedPath(f)));
  for (const { file, key, converting } of files) {
    progress(converting);
    const text = readSealed(file, keys[key]);
    writeWhole(file, text);
    if (readFileSync(file, "utf8") !== text) throw new Error(`${path.basename(file)} did not read back as it was written; its sealed form was kept.`);
    rmSync(sealedPath(file));
  }
  progress(conversations);
  await convertConversations(engine, keys.assistant, "--open");
  removeLeftovers([home, assistantHome]);
}
