import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import dns from "node:dns/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { asIPv4, notInternet } from "@yourcanvas/protocol/not-internet";
import { readSealed, sealedPath, writeSealed, writeWhole } from "@yourcanvas/protocol/sealed";
import type { LoginsForm } from "./logins.ts";
import { bearerAbort, bearerMech, bearerResponse, oauthConfig, pinnedFetch, type KeptOAuth, type MailOAuthConfig } from "./mail-oauth.ts";
import { errorCode, newState, parseReturned, pkce, RETURN_ADDRESS, SIGN_IN_MS, tokenRequest, TokenRefused, type Fetch } from "./mcp-oauth.ts";
import { Refused } from "./signing.ts";

export const mailFile = (home: string) => path.join(home, "mail.json");

export interface MailEndpoint {
  host: string;
  port: number;
}

export interface KeptMail {
  imap: { host: string; port: 993 };
  smtp: { host: string; port: 465 | 587 };
  address: string;
  username: string;
  password?: string;
  oauth?: KeptOAuth;
  savedAt: string;
}

type Login = Omit<KeptMail, "savedAt" | "password" | "oauth"> & ({ password: string; bearer?: undefined } | { bearer: string; password?: undefined });

interface MailFile {
  format: 1;
  accounts: Record<string, KeptMail>;
}

export interface ShownMail {
  account: string;
  address: string;
  username: string;
  imap: { host: string; port: 993 };
  smtp: { host: string; port: 465 | 587 };
  auth: "password" | "oauth";
  clientId?: string;
  savedAt: string;
}

export interface MailOptions {
  home: string;
  form: () => LoginsForm;
  log: (line: string) => void;
  now?: () => number;
  lookup?: (host: string) => Promise<string[]>;
  connectTo?: (ip: string, port: number) => { host: string; port: number };
  ca?: string;
  kindOf?: (ip: string) => "this-machine" | "elsewhere" | undefined;
  fetch?: Fetch;
  limits?: { handshakeMs?: number; readWallMs?: number; writeWallMs?: number; idleMs?: number; writeIdleMs?: number; maxInBytes?: number; maxOutBytes?: number; maxWriteOutBytes?: number };
}

export interface MailStore {
  list(): ShownMail[];
  check(input: Record<string, unknown>): Promise<{ ok: true; imap: { capabilities: string[] }; smtp: { ehlo: string[] } }>;
  save(how: "save" | "replace" | "either", account: string, input: Record<string, unknown>): ShownMail & { replaced: boolean };
  remove(account: string): void;
  forget(account: string): boolean;
  keepOnly(accounts: string[], before: number): string[];
  bridge(conn: net.Socket, request: Record<string, unknown>): void;
  oauthStart(device: string, account: string, input: Record<string, unknown>): { account: string; authorize: string; until: string };
  oauthFinish(device: string, input: Record<string, unknown>): Promise<ShownMail & { replaced: boolean }>;
}

const HOST_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const MAX_CREDENTIAL = 1000;
const MAX_LINE = 8192;
const HANDSHAKE_MS = 15_000;
const READ_WALL_MS = 60_000;
const WRITE_WALL_MS = 180_000;
const IDLE_MS = 20_000;
const WRITE_IDLE_MS = 75_000;
const MAX_IN_BYTES = 16 * 1024 * 1024;
const MAX_OUT_BYTES = 2 * 1024 * 1024;
const MAX_WRITE_OUT_BYTES = 16 * 1024 * 1024;
const MAX_PER_ACCOUNT = 2;
const MAX_TOTAL = 8;
const MAX_PENDING = 20;
const REFRESH_BEFORE_END_MS = 2 * 60_000;

const oneLine = (what: string, v: unknown, max = MAX_CREDENTIAL): string => {
  if (typeof v !== "string" || !v.trim()) throw new Refused(422, `The ${what} cannot be empty.`, { code: "mail config invalid" });
  if (v.length > max || /[\p{Cc}\u2028\u2029]/u.test(v)) {
    throw new Refused(422, `The ${what} must be one line without control characters.`, { code: "mail config invalid" });
  }
  return v;
};

function parseHost(what: string, v: unknown): string {
  const s = oneLine(what, v, 253).trim().toLowerCase();
  if (!HOST_RE.test(s) || net.isIP(s)) {
    throw new Refused(422, `${what} must be a valid hostname.`, { code: "mail config invalid" });
  }
  return s;
}

function parseEndpoints(input: Record<string, unknown>): Omit<KeptMail, "savedAt" | "password" | "oauth"> {
  const imapObj = (input.imap ?? { host: input.imapHost, port: input.imapPort }) as Record<string, unknown>;
  const smtpObj = (input.smtp ?? { host: input.smtpHost, port: input.smtpPort }) as Record<string, unknown>;
  const imapHost = parseHost("imapHost", imapObj?.host);
  const imapPort = imapObj?.port ?? 993;
  if (imapPort !== 993) throw new Refused(422, "IMAP uses port 993 over TLS only.", { code: "mail config invalid" });
  const smtpHost = parseHost("smtpHost", smtpObj?.host);
  const smtpPort = smtpObj?.port ?? 465;
  if (smtpPort !== 465 && smtpPort !== 587) {
    throw new Refused(422, "SMTP uses port 465 (TLS) or 587 (STARTTLS) only.", { code: "mail config invalid" });
  }
  const address = oneLine("address", input.address, 320).trim();
  if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(address)) {
    throw new Refused(422, "Give a valid mail address.", { code: "mail config invalid" });
  }
  const username = input.username === undefined || input.username === "" ? address : oneLine("username", input.username, 320).trim();
  return { imap: { host: imapHost, port: 993 }, smtp: { host: smtpHost, port: smtpPort }, address, username };
}

function parseInput(input: Record<string, unknown>): Login {
  return { ...parseEndpoints(input), password: oneLine("password", input.password, MAX_CREDENTIAL) };
}

class MailError extends Error {
  readonly code: "mail auth failed" | "mail needs sign-in" | "mail unreachable" | "mail tls refused" | "mail refused address" | "mail config invalid";
  constructor(code: MailError["code"], message: string) {
    super(message);
    this.code = code;
  }
}

function addressKind(ip: string): "this-machine" | "elsewhere" | undefined {
  const plain = (a: string) => {
    const bare = a.replace(/%.*$/, "");
    return asIPv4(bare) ?? bare.toLowerCase();
  };
  const own = Object.values(os.networkInterfaces()).flatMap((list) => (list ?? []).map((a) => plain(a.address)));
  return own.includes(plain(ip)) ? "this-machine" : notInternet(ip);
}

class LineReader {
  readonly #socket: net.Socket;
  #buf: Buffer = Buffer.alloc(0);
  #ended = false;
  #error?: Error;
  #waiter?: { resolve: (line: string) => void; reject: (err: Error) => void };
  readonly #onData: (chunk: Buffer) => void;
  readonly #onClose: () => void;
  readonly #onError: (err: Error) => void;

  constructor(socket: net.Socket) {
    this.#socket = socket;
    this.#onData = (chunk: Buffer) => {
      this.#buf = this.#buf.length ? Buffer.concat([this.#buf, chunk]) : chunk;
      this.#drain();
    };
    this.#onClose = () => {
      this.#ended = true;
      this.#drain();
    };
    this.#onError = (err: Error) => {
      this.#error = err;
      this.#ended = true;
      this.#drain();
    };
    socket.on("data", this.#onData);
    socket.on("close", this.#onClose);
    socket.on("error", this.#onError);
  }

  #drain(): void {
    if (!this.#waiter) return;
    const idx = this.#buf.indexOf(0x0a);
    if (idx >= 0) {
      if (idx > MAX_LINE) {
        const w = this.#waiter;
        this.#waiter = undefined;
        w.reject(new MailError("mail unreachable", "The mail server sent an oversized handshake line."));
        return;
      }
      const raw = this.#buf.subarray(0, idx > 0 && this.#buf[idx - 1] === 0x0d ? idx - 1 : idx);
      this.#buf = this.#buf.subarray(idx + 1);
      const w = this.#waiter;
      this.#waiter = undefined;
      w.resolve(raw.toString("latin1"));
      return;
    }
    if (this.#buf.length > MAX_LINE) {
      const w = this.#waiter;
      this.#waiter = undefined;
      w.reject(new MailError("mail unreachable", "The mail server sent an oversized handshake line."));
      return;
    }
    if (this.#ended) {
      const w = this.#waiter;
      this.#waiter = undefined;
      w.reject(this.#error ?? new MailError("mail unreachable", "The mail server closed the connection during handshake."));
    }
  }

  nextLine(deadline: number): Promise<string> {
    const left = deadline - Date.now();
    if (left <= 0) return Promise.reject(new MailError("mail unreachable", "The mail server did not answer in time."));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.#waiter) {
          this.#waiter = undefined;
          reject(new MailError("mail unreachable", "The mail server did not answer in time."));
        }
      }, left);
      timer.unref();
      this.#waiter = {
        resolve: (line) => { clearTimeout(timer); resolve(line); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      };
      this.#drain();
    });
  }

  detach(): Buffer {
    this.#socket.off("data", this.#onData);
    this.#socket.off("close", this.#onClose);
    this.#socket.off("error", this.#onError);
    const tail = this.#buf;
    this.#buf = Buffer.alloc(0);
    return tail;
  }
}

function parseCapabilities(line: string): string[] {
  const bracket = /\[CAPABILITY\s+([^\]]+)\]/i.exec(line);
  if (bracket) return bracket[1]!.trim().split(/\s+/).filter(Boolean);
  const untagged = /^\*\s+CAPABILITY\s+(.+)$/i.exec(line);
  if (untagged) return untagged[1]!.trim().split(/\s+/).filter(Boolean);
  return [];
}

function imapString(value: string): string {
  const escaped = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `"${escaped}"`;
}

function asciiPrintable(value: string): boolean {
  return /^[\x20-\x7e]*$/.test(value);
}

async function readSmtpReply(reader: LineReader, deadline: number): Promise<{ code: number; lines: string[] }> {
  const lines: string[] = [];
  for (let i = 0; i < 64; i++) {
    const line = await reader.nextLine(deadline);
    const m = /^(\d{3})([ -])(.*)$/.exec(line);
    if (!m) throw new MailError("mail unreachable", "The SMTP server sent an unexpected reply.");
    lines.push(m[3]!);
    if (m[2] === " ") return { code: Number(m[1]), lines };
  }
  throw new MailError("mail unreachable", "The SMTP server sent too many greeting lines.");
}

export function mailStore({ home, form, log, now = Date.now, lookup, connectTo, ca, kindOf = addressKind, fetch, limits = {} }: MailOptions): MailStore {
  const handshakeMs = limits.handshakeMs ?? HANDSHAKE_MS;
  const readWallMs = limits.readWallMs ?? READ_WALL_MS;
  const writeWallMs = limits.writeWallMs ?? WRITE_WALL_MS;
  const idleMs = limits.idleMs ?? IDLE_MS;
  const writeIdleMs = limits.writeIdleMs ?? WRITE_IDLE_MS;
  const maxInBytes = limits.maxInBytes ?? MAX_IN_BYTES;
  const maxOutBytes = limits.maxOutBytes ?? MAX_OUT_BYTES;
  const maxWriteOutBytes = limits.maxWriteOutBytes ?? MAX_WRITE_OUT_BYTES;
  const file = mailFile(home);
  let activeTotal = 0;
  const activeByAccount = new Map<string, number>();
  const pending = new Map<string, { account: string; device: string; login: Omit<KeptMail, "savedAt" | "password" | "oauth">; config: MailOAuthConfig; verifier: string; until: number; generation: number }>();
  const signInGenerations = new Map<string, number>();
  const changed = (account: string) => {
    signInGenerations.set(account, (signInGenerations.get(account) ?? 0) + 1);
    for (const [state, p] of pending) if (p.account === account) pending.delete(state);
  };
  /** One refresh at a time per account, so a rotated refresh token is used once. */
  const refreshing = new Map<string, Promise<string>>();

  function read(): MailFile {
    const f = form();
    if (f === "locked") throw new Refused(423, "Your home is locked. Unlock it with your password.", { code: "home locked" });
    const text = f.sealed && existsSync(sealedPath(file)) ? readSealed(file, f.key) : existsSync(file) ? readFileSync(file, "utf8") : undefined;
    if (text === undefined) return { format: 1, accounts: {} };
    try {
      const parsed = JSON.parse(text);
      if (!parsed || parsed.format !== 1 || typeof parsed.accounts !== "object" || parsed.accounts === null) throw new Error();
      return parsed as MailFile;
    } catch {
      throw new Error(`${path.basename(file)} is not as the supervisor writes it.`);
    }
  }

  function write(all: MailFile): void {
    const f = form();
    if (f === "locked") throw new Refused(423, "Your home is locked. Unlock it with your password.", { code: "home locked" });
    const text = `${JSON.stringify({ format: 1, accounts: all.accounts })}\n`;
    if (f.sealed) {
      writeSealed(file, f.key, text);
      rmSync(file, { force: true });
    } else {
      writeWhole(file, text);
      rmSync(sealedPath(file), { force: true });
    }
  }

  const shown = (account: string, k: KeptMail): ShownMail => ({
    account, address: k.address, username: k.username, imap: k.imap, smtp: k.smtp, auth: k.oauth ? "oauth" : "password", ...(k.oauth ? { clientId: k.oauth.clientId } : {}), savedAt: k.savedAt,
  });

  async function resolveChecked(host: string): Promise<string> {
    let addrs: string[];
    try {
      addrs = lookup ? await lookup(host) : (await dns.lookup(host, { all: true, verbatim: true })).map((a) => a.address);
    } catch {
      throw new MailError("mail unreachable", `The mail server ${host} could not be found.`);
    }
    if (!addrs.length) throw new MailError("mail unreachable", `The mail server ${host} could not be found.`);
    for (const ip of addrs) {
      if (kindOf(ip) !== undefined) {
        throw new MailError("mail refused address", `The mail server ${host} resolves to a private or local address, which is refused.`);
      }
    }
    return addrs.find((a) => net.isIPv4(a)) ?? addrs[0]!;
  }

  function connectTls(ip: string, port: number, host: string, deadline: number, signal?: AbortSignal): Promise<tls.TLSSocket> {
    if (signal?.aborted) return Promise.reject(new MailError("mail unreachable", "The connection was cancelled."));
    const to = connectTo ? connectTo(ip, port) : { host: ip, port };
    const left = Math.max(1, deadline - Date.now());
    return new Promise((resolve, reject) => {
      const socket = tls.connect({
        host: to.host,
        port: to.port,
        servername: host,
        minVersion: "TLSv1.2",
        ...(ca ? { ca } : {}),
        checkServerIdentity: (_, cert) => tls.checkServerIdentity(host, cert),
      });
      const onAbort = () => {
        clearTimeout(timer);
        socket.destroy();
        reject(new MailError("mail unreachable", "The connection was cancelled."));
      };
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => {
        done();
        socket.destroy();
        reject(new MailError("mail unreachable", `The mail server ${host}:${port} did not answer in time.`));
      }, left);
      timer.unref();
      socket.once("secureConnect", () => {
        done();
        if (!socket.authorized) {
          socket.destroy();
          return reject(new MailError("mail tls refused", `TLS verification failed for ${host}:${port}.`));
        }
        resolve(socket);
      });
      socket.once("error", (err: NodeJS.ErrnoException) => {
        done();
        const tlsErr = /CERT|TLS|SSL|ERR_TLS|DEPTH_ZERO|HOSTNAME|UNABLE_TO_VERIFY/i.test(String(err.code ?? err.message));
        reject(new MailError(tlsErr ? "mail tls refused" : "mail unreachable", tlsErr ? `TLS verification failed for ${host}:${port}.` : `Could not connect to ${host}:${port}.`));
      });
    });
  }

  function connectTcp(ip: string, port: number, host: string, deadline: number, signal?: AbortSignal): Promise<net.Socket> {
    if (signal?.aborted) return Promise.reject(new MailError("mail unreachable", "The connection was cancelled."));
    const to = connectTo ? connectTo(ip, port) : { host: ip, port };
    const left = Math.max(1, deadline - Date.now());
    return new Promise((resolve, reject) => {
      const socket = net.connect({ host: to.host, port: to.port });
      const onAbort = () => {
        clearTimeout(timer);
        socket.destroy();
        reject(new MailError("mail unreachable", "The connection was cancelled."));
      };
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => {
        done();
        socket.destroy();
        reject(new MailError("mail unreachable", `The mail server ${host}:${port} did not answer in time.`));
      }, left);
      timer.unref();
      socket.once("connect", () => { done(); resolve(socket); });
      socket.once("error", () => { done(); reject(new MailError("mail unreachable", `Could not connect to ${host}:${port}.`)); });
    });
  }

  function upgradeStartTls(plain: net.Socket, host: string, deadline: number, signal?: AbortSignal): Promise<tls.TLSSocket> {
    if (signal?.aborted) {
      plain.destroy();
      return Promise.reject(new MailError("mail unreachable", "The connection was cancelled."));
    }
    const left = Math.max(1, deadline - Date.now());
    return new Promise((resolve, reject) => {
      const socket = tls.connect({
        socket: plain,
        servername: host,
        minVersion: "TLSv1.2",
        ...(ca ? { ca } : {}),
        checkServerIdentity: (_, cert) => tls.checkServerIdentity(host, cert),
      });
      const onAbort = () => {
        clearTimeout(timer);
        socket.destroy();
        reject(new MailError("mail unreachable", "The connection was cancelled."));
      };
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => {
        done();
        socket.destroy();
        reject(new MailError("mail tls refused", `STARTTLS did not complete for ${host}.`));
      }, left);
      timer.unref();
      socket.once("secureConnect", () => {
        done();
        if (!socket.authorized) {
          socket.destroy();
          return reject(new MailError("mail tls refused", `TLS verification failed for ${host}.`));
        }
        resolve(socket);
      });
      socket.once("error", () => {
        done();
        reject(new MailError("mail tls refused", `STARTTLS failed for ${host}.`));
      });
    });
  }

  async function openImap(cred: Login, signal?: AbortSignal): Promise<{ socket: tls.TLSSocket; capabilities: string[]; tail: Buffer }> {
    const deadline = Date.now() + handshakeMs;
    const ip = await resolveChecked(cred.imap.host);
    if (signal?.aborted) throw new MailError("mail unreachable", "The connection was cancelled.");
    const socket = await connectTls(ip, cred.imap.port, cred.imap.host, deadline, signal);
    const onAbort = () => socket.destroy();
    signal?.addEventListener("abort", onAbort, { once: true });
    const reader = new LineReader(socket);
    try {
      const greeting = await reader.nextLine(deadline);
      if (!/^\*\s+(OK|PREAUTH)\b/i.test(greeting)) throw new MailError("mail unreachable", "The IMAP server refused the connection.");
      let caps = parseCapabilities(greeting);
      if (!caps.length) {
        socket.write("H1 CAPABILITY\r\n");
        for (;;) {
          const line = await reader.nextLine(deadline);
          const found = parseCapabilities(line);
          if (found.length) caps = found;
          if (/^H1\s+OK\b/i.test(line)) break;
          if (/^H1\s+(NO|BAD)\b/i.test(line)) throw new MailError("mail unreachable", "The IMAP server refused CAPABILITY.");
        }
      }
      const upper = new Set(caps.map((c) => c.toUpperCase()));
      let postCaps: string[] = [];
      let abort: string | undefined;
      if (cred.bearer !== undefined) {
        const offered = new Set([...upper].filter((c) => c.startsWith("AUTH=")).map((c) => c.slice(5)));
        const mech = bearerMech(offered);
        if (!mech) throw new MailError("mail auth failed", "The IMAP server offers no OAuth sign-in (OAUTHBEARER or XOAUTH2).");
        const b64 = bearerResponse(mech, { user: cred.username, token: cred.bearer, host: cred.imap.host, port: cred.imap.port });
        abort = bearerAbort(mech);
        if (upper.has("SASL-IR")) {
          socket.write(`H2 AUTHENTICATE ${mech} ${b64}\r\n`);
        } else {
          socket.write(`H2 AUTHENTICATE ${mech}\r\n`);
          const cont = await reader.nextLine(deadline);
          if (!cont.startsWith("+")) throw new MailError("mail auth failed", `The IMAP server refused AUTHENTICATE ${mech}.`);
          socket.write(`${b64}\r\n`);
        }
      } else if (upper.has("AUTH=PLAIN")) {
        const b64 = Buffer.from(`\0${cred.username}\0${cred.password}`, "utf8").toString("base64");
        if (upper.has("SASL-IR")) {
          socket.write(`H2 AUTHENTICATE PLAIN ${b64}\r\n`);
        } else {
          socket.write("H2 AUTHENTICATE PLAIN\r\n");
          const cont = await reader.nextLine(deadline);
          if (!cont.startsWith("+")) throw new MailError("mail auth failed", "The IMAP server refused AUTHENTICATE PLAIN.");
          socket.write(`${b64}\r\n`);
        }
      } else if (asciiPrintable(cred.username) && asciiPrintable(cred.password)) {
        socket.write(`H2 LOGIN ${imapString(cred.username)} ${imapString(cred.password)}\r\n`);
      } else {
        // Synchronizing literal LOGIN (RFC 3501) for non-ASCII credentials when AUTH=PLAIN is absent.
        const uBytes = Buffer.from(cred.username, "utf8");
        const pBytes = Buffer.from(cred.password, "utf8");
        socket.write(`H2 LOGIN {${uBytes.length}}\r\n`);
        if (!(await reader.nextLine(deadline)).startsWith("+")) throw new MailError("mail auth failed", "The IMAP server refused LOGIN.");
        socket.write(Buffer.concat([uBytes, Buffer.from(` {${pBytes.length}}\r\n`)]));
        if (!(await reader.nextLine(deadline)).startsWith("+")) throw new MailError("mail auth failed", "The IMAP server refused LOGIN.");
        socket.write(Buffer.concat([pBytes, Buffer.from("\r\n")]));
      }
      for (;;) {
        const line = await reader.nextLine(deadline);
        // A refused OAuth sign-in comes as a challenge with the error first (RFC 7628 §3.2.2).
        if (abort !== undefined && line.startsWith("+")) {
          socket.write(`${abort}\r\n`);
          abort = undefined;
          continue;
        }
        const found = parseCapabilities(line);
        if (found.length) postCaps = found;
        if (/^H2\s+OK\b/i.test(line)) break;
        if (/^H2\s+(NO|BAD)\b/i.test(line)) throw new MailError("mail auth failed", cred.bearer !== undefined ? "The IMAP server did not take the sign-in." : "The IMAP server rejected the username or password.");
      }
      const tail = reader.detach();
      signal?.removeEventListener("abort", onAbort);
      return { socket, capabilities: postCaps, tail };
    } catch (error) {
      signal?.removeEventListener("abort", onAbort);
      reader.detach();
      socket.destroy();
      throw error;
    }
  }

  async function openSmtp(cred: Login, signal?: AbortSignal): Promise<{ socket: tls.TLSSocket; ehlo: string[]; tail: Buffer }> {
    const deadline = Date.now() + handshakeMs;
    const ip = await resolveChecked(cred.smtp.host);
    if (signal?.aborted) throw new MailError("mail unreachable", "The connection was cancelled.");
    let socket: tls.TLSSocket;
    let reader: LineReader;
    if (cred.smtp.port === 465) {
      socket = await connectTls(ip, 465, cred.smtp.host, deadline, signal);
      const onAbort = () => socket.destroy();
      signal?.addEventListener("abort", onAbort, { once: true });
      reader = new LineReader(socket);
      try {
        const greet = await readSmtpReply(reader, deadline);
        if (greet.code !== 220) throw new MailError("mail unreachable", "The SMTP server refused the connection.");
        signal?.removeEventListener("abort", onAbort);
      } catch (error) {
        signal?.removeEventListener("abort", onAbort);
        reader.detach();
        socket.destroy();
        throw error;
      }
    } else {
      const plain = await connectTcp(ip, 587, cred.smtp.host, deadline, signal);
      const onAbort = () => plain.destroy();
      signal?.addEventListener("abort", onAbort, { once: true });
      const plainReader = new LineReader(plain);
      try {
        const greet = await readSmtpReply(plainReader, deadline);
        if (greet.code !== 220) throw new MailError("mail unreachable", "The SMTP server refused the connection.");
        plain.write("EHLO yourcanvas.local\r\n");
        const ehlo1 = await readSmtpReply(plainReader, deadline);
        if (ehlo1.code !== 250 || !ehlo1.lines.some((l) => /^STARTTLS\b/i.test(l.trim()))) {
          throw new MailError("mail tls refused", "The SMTP server on port 587 does not offer STARTTLS.");
        }
        plain.write("STARTTLS\r\n");
        const start = await readSmtpReply(plainReader, deadline);
        if (start.code !== 220) throw new MailError("mail tls refused", "The SMTP server refused STARTTLS.");
        const leftover = plainReader.detach();
        if (leftover.length > 0) throw new MailError("mail tls refused", "Unexpected bytes before STARTTLS upgrade.");
        signal?.removeEventListener("abort", onAbort);
        socket = await upgradeStartTls(plain, cred.smtp.host, deadline, signal);
        reader = new LineReader(socket);
      } catch (error) {
        signal?.removeEventListener("abort", onAbort);
        plainReader.detach();
        plain.destroy();
        throw error;
      }
    }
    const onAbort = () => socket.destroy();
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      socket.write("EHLO yourcanvas.local\r\n");
      const ehloReply = await readSmtpReply(reader, deadline);
      if (ehloReply.code !== 250) throw new MailError("mail unreachable", "The SMTP server refused EHLO.");
      const ehlo = ehloReply.lines.slice(1).map((l) => l.trim()).filter(Boolean);
      const authLine = ehlo.find((l) => /^AUTH[\s=]/i.test(l)) ?? "";
      const mechs = new Set(authLine.replace(/^AUTH[\s=]/i, "").toUpperCase().split(/\s+/).filter(Boolean));
      if (cred.bearer !== undefined) {
        const mech = bearerMech(mechs);
        if (!mech) throw new MailError("mail auth failed", "The SMTP server offers no OAuth sign-in (OAUTHBEARER or XOAUTH2).");
        socket.write(`AUTH ${mech} ${bearerResponse(mech, { user: cred.username, token: cred.bearer, host: cred.smtp.host, port: cred.smtp.port })}\r\n`);
        let res = await readSmtpReply(reader, deadline);
        if (res.code === 334) {
          socket.write(`${bearerAbort(mech)}\r\n`);
          res = await readSmtpReply(reader, deadline);
        }
        if (res.code !== 235) throw new MailError("mail auth failed", "The SMTP server did not take the sign-in.");
      } else if (mechs.has("PLAIN")) {
        const b64 = Buffer.from(`\0${cred.username}\0${cred.password}`, "utf8").toString("base64");
        socket.write(`AUTH PLAIN ${b64}\r\n`);
        const res = await readSmtpReply(reader, deadline);
        if (res.code !== 235) throw new MailError("mail auth failed", "The SMTP server rejected the username or password.");
      } else if (mechs.has("LOGIN")) {
        socket.write("AUTH LOGIN\r\n");
        if ((await readSmtpReply(reader, deadline)).code !== 334) throw new MailError("mail auth failed", "The SMTP server refused AUTH LOGIN.");
        socket.write(`${Buffer.from(cred.username, "utf8").toString("base64")}\r\n`);
        if ((await readSmtpReply(reader, deadline)).code !== 334) throw new MailError("mail auth failed", "The SMTP server refused AUTH LOGIN.");
        socket.write(`${Buffer.from(cred.password, "utf8").toString("base64")}\r\n`);
        if ((await readSmtpReply(reader, deadline)).code !== 235) throw new MailError("mail auth failed", "The SMTP server rejected the username or password.");
      } else {
        throw new MailError("mail auth failed", "The SMTP server offers neither AUTH PLAIN nor AUTH LOGIN.");
      }
      const tail = reader.detach();
      signal?.removeEventListener("abort", onAbort);
      return { socket, ehlo, tail };
    } catch (error) {
      signal?.removeEventListener("abort", onAbort);
      reader.detach();
      socket.destroy();
      throw error;
    }
  }

  const tokenFetch = fetch ?? pinnedFetch(resolveChecked, ca);

  const sameSignIn = (now: KeptOAuth | undefined, was: KeptOAuth): now is KeptOAuth => now !== undefined && now.id === was.id && now.refresh === was.refresh;

  function keepTokens(account: string, was: KeptOAuth, tokens: { access: string; refresh?: string; expiresAt?: number }): void {
    const all = read();
    const kept = all.accounts[account];
    if (!sameSignIn(kept?.oauth, was)) return;
    const { expiresAt: _e, ...rest } = kept.oauth;
    kept.oauth = { ...rest, access: tokens.access, refresh: tokens.refresh ?? was.refresh, ...(tokens.expiresAt !== undefined ? { expiresAt: tokens.expiresAt } : {}) };
    write(all);
  }

  function endSignIn(account: string, was: KeptOAuth): void {
    const all = read();
    const kept = all.accounts[account];
    if (!sameSignIn(kept?.oauth, was)) return;
    const { access: _a, refresh: _r, expiresAt: _e, ...rest } = kept.oauth;
    kept.oauth = rest;
    write(all);
    log(`The mail sign-in of account ${account} ended: its provider no longer takes it.`);
  }

  async function bearerFor(account: string, refused?: string): Promise<string> {
    for (;;) {
      const busy = refreshing.get(account);
      if (busy) {
        await busy.catch(() => {});
        continue;
      }
      const o = read().accounts[account]?.oauth;
      if (!o?.access) throw new MailError("mail needs sign-in", "Sign in to this mail account again.");
      const fresh = refused === undefined ? o.expiresAt === undefined || o.expiresAt - now() > REFRESH_BEFORE_END_MS : o.access !== refused;
      if (fresh) return o.access;
      if (o.refresh === undefined) {
        if (refused === undefined && o.expiresAt! > now()) return o.access;
        endSignIn(account, o);
        throw new MailError("mail needs sign-in", "Sign in to this mail account again.");
      }
      const run = (async () => {
        try {
          const tokens = await tokenRequest(tokenFetch, {
            token: o.token, secretBy: "post", client: { id: o.clientId }, now: now(),
            form: { grant_type: "refresh_token", refresh_token: o.refresh!, scope: o.scopes.join(" ") },
          });
          keepTokens(account, o, tokens);
          return tokens.access;
        } catch (error) {
          if (error instanceof TokenRefused && ["invalid_grant", "invalid_client", "unauthorized_client"].includes(error.error ?? "")) {
            endSignIn(account, o);
            throw new MailError("mail needs sign-in", "Sign in to this mail account again.");
          }
          if (error instanceof MailError) throw error;
          throw new MailError("mail unreachable", "Your home could not refresh the sign-in with the mail provider.");
        }
      })().finally(() => refreshing.delete(account));
      refreshing.set(account, run);
      return run;
    }
  }

  async function openFor(account: string, kept: KeptMail, service: "imap" | "smtp", signal: AbortSignal): Promise<{ socket: tls.TLSSocket; capabilities?: string[]; ehlo?: string[]; tail: Buffer }> {
    const { password: _p, oauth: _o, savedAt: _s, ...where } = kept;
    const open = (login: Login) => (service === "imap" ? openImap(login, signal) : openSmtp(login, signal));
    if (!kept.oauth) {
      if (kept.password === undefined) throw new MailError("mail needs sign-in", "Your home has no saved mail credentials for this account.");
      return open({ ...where, password: kept.password });
    }
    const bearer = await bearerFor(account);
    try {
      return await open({ ...where, bearer });
    } catch (error) {
      if (!(error instanceof MailError) || error.code !== "mail auth failed") throw error;
      const again = await bearerFor(account, bearer);
      try {
        return await open({ ...where, bearer: again });
      } catch (second) {
        if (second instanceof MailError && second.code === "mail auth failed") throw new MailError("mail needs sign-in", "The mail server did not take the sign-in. Sign in again.");
        throw second;
      }
    }
  }

  const asRefused = (error: unknown): unknown => {
    if (!(error instanceof MailError)) return error;
    const status = error.code === "mail auth failed" ? 401 : error.code === "mail refused address" || error.code === "mail config invalid" ? 422 : 502;
    return new Refused(status, error.message, { code: error.code === "mail needs sign-in" ? "mail auth failed" : error.code });
  };

  function tidyPending(): void {
    for (const [state, p] of pending) if (p.until <= now()) pending.delete(state);
    while (pending.size >= MAX_PENDING) pending.delete(pending.keys().next().value!);
  }

  return {
    list: () => Object.entries(read().accounts).map(([id, k]) => shown(id, k)).sort((a, b) => a.account.localeCompare(b.account)),

    async check(input) {
      const cred = parseInput(input);
      try {
        const imap = await openImap(cred);
        try {
          imap.socket.write("H3 LOGOUT\r\n");
        } finally {
          imap.socket.end();
        }
        const smtp = await openSmtp(cred);
        try {
          smtp.socket.write("QUIT\r\n");
        } finally {
          smtp.socket.end();
        }
        return { ok: true, imap: { capabilities: imap.capabilities }, smtp: { ehlo: smtp.ehlo } };
      } catch (error) {
        throw asRefused(error);
      }
    },

    save(how, account, input) {
      const cred = parseInput(input);
      const all = read();
      const replaced = Object.hasOwn(all.accounts, account);
      if (how === "save" && replaced) throw new Refused(409, "Mail credentials are saved for this account already. Replace them instead.", { code: "mail config invalid" });
      if (how === "replace" && !replaced) throw new Refused(404, "No mail credentials are saved for this account.", { code: "no mail saved" });
      const kept: KeptMail = { ...cred, savedAt: new Date(now()).toISOString() };
      write({ format: 1, accounts: { ...all.accounts, [account]: kept } });
      changed(account);
      return { ...shown(account, kept), replaced };
    },

    oauthStart(device, account, input) {
      const given = parseEndpoints(input);
      // The sign-in proves the address: the servers take the token as exactly that address, never another login name.
      if (given.username.toLowerCase() !== given.address.toLowerCase()) throw new Refused(422, "An OAuth sign-in signs in as the email address itself.", { code: "mail config invalid" });
      const login = { ...given, username: given.address };
      const config = oauthConfig(input);
      const { verifier, challenge } = pkce();
      const state = newState(input.app === true);
      tidyPending();
      changed(account);
      const until = now() + SIGN_IN_MS;
      pending.set(state, { account, device, login, config, verifier, until, generation: signInGenerations.get(account) ?? 0 });
      const url = new URL(config.authorize);
      for (const [k, v] of Object.entries({
        response_type: "code", client_id: config.clientId, redirect_uri: RETURN_ADDRESS, scope: config.scopes.join(" "), state,
        code_challenge: challenge, code_challenge_method: "S256", login_hint: login.address,
      })) url.searchParams.set(k, v);
      return { account, authorize: url.href, until: new Date(until).toISOString() };
    },

    async oauthFinish(device, input) {
      const returned = parseReturned(input.text);
      if (!returned) throw new Refused(422, "This is not a code from Your Canvas's sign-in page.", { code: "mail sign-in code invalid" });
      tidyPending();
      const p = pending.get(returned.state);
      if (!p || p.device !== device) throw new Refused(409, "This code belongs to no mail sign-in this device started that is still open. Start the sign-in again.", { code: "mail sign-in unknown" });
      pending.delete(returned.state);
      if (returned.error !== undefined || returned.code === undefined) {
        const error = errorCode(returned.error);
        throw new Refused(422, "The mail provider did not sign you in.", { code: "mail sign-in refused", ...(error ? { error } : {}) });
      }
      let tokens;
      try {
        tokens = await tokenRequest(tokenFetch, {
          token: p.config.token, secretBy: "post", client: { id: p.config.clientId }, now: now(),
          form: { grant_type: "authorization_code", code: returned.code, redirect_uri: RETURN_ADDRESS, code_verifier: p.verifier },
        });
      } catch (error) {
        const refused = error instanceof TokenRefused ? errorCode(error.error) : undefined;
        throw new Refused(error instanceof TokenRefused ? 422 : 502, error instanceof TokenRefused ? "The mail provider did not take the code." : "Your home could not reach the mail provider.", error instanceof TokenRefused ? { code: "mail sign-in refused", ...(refused ? { error: refused } : {}) } : { code: "mail unreachable" });
      }
      try {
        const imap = await openImap({ ...p.login, bearer: tokens.access });
        try {
          imap.socket.write("H3 LOGOUT\r\n");
        } finally {
          imap.socket.end();
        }
        const smtp = await openSmtp({ ...p.login, bearer: tokens.access });
        try {
          smtp.socket.write("QUIT\r\n");
        } finally {
          smtp.socket.end();
        }
      } catch (error) {
        throw asRefused(error);
      }
      if ((signInGenerations.get(p.account) ?? 0) !== p.generation) {
        throw new Refused(409, "The account changed or was removed during the sign-in. Start it again.", { code: "mail sign-in unknown" });
      }
      const all = read();
      const replaced = Object.hasOwn(all.accounts, p.account);
      const kept: KeptMail = {
        ...p.login, savedAt: new Date(now()).toISOString(),
        oauth: {
          id: randomUUID(), token: p.config.token, clientId: p.config.clientId, scopes: p.config.scopes, access: tokens.access,
          ...(tokens.refresh !== undefined ? { refresh: tokens.refresh } : {}), ...(tokens.expiresAt !== undefined ? { expiresAt: tokens.expiresAt } : {}),
        },
      };
      write({ format: 1, accounts: { ...all.accounts, [p.account]: kept } });
      changed(p.account);
      log(`Mail account ${p.account} was signed in to with its provider from the device ${device}, checked on its IMAP and SMTP servers.`);
      return { ...shown(p.account, kept), replaced };
    },

    remove(account) {
      const all = read();
      if (!Object.hasOwn(all.accounts, account)) throw new Refused(404, "No mail credentials are saved for this account.", { code: "no mail saved" });
      delete all.accounts[account];
      write(all);
      changed(account);
    },

    forget(account) {
      changed(account);
      const all = read();
      if (!Object.hasOwn(all.accounts, account)) return false;
      delete all.accounts[account];
      write(all);
      log(`The mail credentials of account ${account} were forgotten.`);
      return true;
    },

    keepOnly(accounts, before) {
      const all = read();
      const gone = Object.keys(all.accounts).filter((id) => !accounts.includes(id) && Date.parse(all.accounts[id]!.savedAt) < before);
      if (!gone.length) return [];
      for (const id of gone) delete all.accounts[id];
      write(all);
      for (const id of gone) changed(id);
      return gone;
    },

    bridge(conn, request) {
      const fail = (code: string, error: string) => {
        if (!conn.destroyed) conn.end(Buffer.from(`${JSON.stringify({ ok: false, code, error })}\n`, "utf8"));
      };
      const account = typeof request.account === "string" && /^[A-Za-z0-9._-]{1,100}$/.test(request.account) ? request.account : undefined;
      const service = request.service === "imap" || request.service === "smtp" ? request.service : undefined;
      if (!account || !service) return fail("mail config invalid", "Name the account and service (imap or smtp).");
      if (form() === "locked") return fail("home locked", "Your home is locked. Unlock it with your password.");

      let kept: KeptMail | undefined;
      try {
        kept = read().accounts[account];
      } catch (error) {
        return fail("mail unreachable", error instanceof Refused ? error.message : "Could not read mail credentials.");
      }
      if (!kept) return fail("mail needs sign-in", "Your home has no saved mail credentials for this account.");
      const held = kept;

      const target = service === "imap" ? kept.imap : kept.smtp;
      const wantHost = typeof request.expectedHost === "string" ? request.expectedHost.trim().toLowerCase() : "";
      if (wantHost !== target.host || request.expectedPort !== target.port) {
        return fail("mail config invalid", "The requested mail server does not match the saved account settings.");
      }

      const perAcc = activeByAccount.get(account) ?? 0;
      if (perAcc >= MAX_PER_ACCOUNT || activeTotal >= MAX_TOTAL) {
        return fail("mail unreachable", "Too many mail connections are open right now.");
      }
      activeTotal++;
      activeByAccount.set(account, perAcc + 1);
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        activeTotal = Math.max(0, activeTotal - 1);
        const cur = (activeByAccount.get(account) ?? 1) - 1;
        if (cur <= 0) activeByAccount.delete(account);
        else activeByAccount.set(account, cur);
      };

      const ac = new AbortController();
      let preAuthBad = false;
      const onEarlyData = () => {
        preAuthBad = true;
        ac.abort();
        conn.destroy();
      };
      const onEarlyClose = () => {
        ac.abort();
      };
      conn.on("data", onEarlyData);
      conn.once("close", onEarlyClose);

      const mode = request.mode === "write" ? "write" : "read";
      const wallMs = mode === "write" ? writeWallMs : readWallMs;
      const outCap = mode === "write" ? maxWriteOutBytes : maxOutBytes;
      const quietMs = mode === "write" ? writeIdleMs : idleMs;

      void (async () => {
        try {
          const opened = await openFor(account, held, service, ac.signal);
          conn.off("data", onEarlyData);
          conn.off("close", onEarlyClose);
          if (preAuthBad || conn.destroyed || ac.signal.aborted) {
            opened.socket.destroy();
            release();
            return;
          }
          const header = service === "imap" ? { ok: true, service: "imap", capabilities: opened.capabilities } : { ok: true, service: "smtp", ehlo: opened.ehlo };
          conn.write(Buffer.from(`${JSON.stringify(header)}\n`, "utf8"));
          if (opened.tail.length > 0) conn.write(opened.tail);

          let inBytes = opened.tail.length;
          let outBytes = 0;
          const stop = () => {
            clearTimeout(wall);
            clearTimeout(idle);
            conn.destroy();
            opened.socket.destroy();
            release();
          };
          const wall = setTimeout(stop, wallMs);
          wall.unref();
          let idle = setTimeout(stop, quietMs);
          idle.unref();
          const bumpIdle = () => {
            clearTimeout(idle);
            idle = setTimeout(stop, quietMs);
            idle.unref();
          };

          opened.socket.on("data", (chunk: Buffer) => {
            bumpIdle();
            inBytes += chunk.length;
            if (inBytes > maxInBytes) stop();
          });
          conn.on("data", (chunk: Buffer) => {
            bumpIdle();
            outBytes += chunk.length;
            if (outBytes > outCap) stop();
          });

          opened.socket.pipe(conn);
          conn.pipe(opened.socket);
          for (const side of [conn, opened.socket]) {
            side.once("error", stop);
            side.once("close", stop);
          }
        } catch (error) {
          conn.off("data", onEarlyData);
          conn.off("close", onEarlyClose);
          release();
          if (error instanceof MailError) fail(error.code, error.message);
          else fail("mail unreachable", "The mail server could not be reached.");
        }
      })();
    },
  };
}
