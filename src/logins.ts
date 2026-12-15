import { existsSync, readFileSync, rmSync, chmodSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { FETCH_TIMEOUT_MS, GalleryError, type GalleryFetcher } from "./gallery.ts";
import type { MailStore } from "./mail.ts";
import { MAX_MCP_BODY, type McpServers } from "./mcp-servers.ts";
import { readSealed, sealedPath, writeSealed, writeWhole } from "@yourcanvas/protocol/sealed";
import { Refused } from "./signing.ts";

export type Field = "username" | "password";

interface SavedLogin {
  username: string;
  password: string;
  savedAt: string;
}

export type LoginsForm = { sealed: false } | { sealed: true; key: Buffer } | "locked";

export const FILL_WINDOW_MS = 10_000;
const MAX_VALUE = 1000;
const MAX_REQUEST = 2 * MAX_MCP_BODY;

export const loginsFile = (home: string) => path.join(home, "logins.json");

function value(what: string, typed: unknown): string {
  if (typeof typed !== "string" || !typed.trim()) throw new Refused(422, `The ${what} cannot be empty.`, { code: "login empty", field: what as "username" | "password" });
  if (typed.length > MAX_VALUE) throw new Refused(422, `The ${what} is longer than ${MAX_VALUE} characters.`, { code: "login too long", field: what as "username" | "password", max: MAX_VALUE });
  if (/[\p{Cc}\u2028\u2029]/u.test(typed)) throw new Refused(422, `The ${what} must be one line, without control characters.`, { code: "login not one line", field: what as "username" | "password" });
  return typed;
}

export function accountId(typed: unknown): string {
  if (typeof typed !== "string" || !/^[A-Za-z0-9._-]{1,100}$/.test(typed)) throw new Refused(400, "Name the account by its id.");
  return typed;
}

interface SavedLogins {
  list(): { account: string; savedAt: string }[];
  save(how: "save" | "replace" | "either", account: string, username: unknown, password: unknown): { account: string; savedAt: string; replaced: boolean };
  remove(account: string): void;
  keepOnly(accounts: string[], before: number): string[];
  allow(device: string, account: string, field: Field): void;
  forgetDevice(device: string): void;
  serve(socket: string): Promise<{ close(): Promise<void> }>;
}

export function savedLogins({ home, form, log, now = Date.now, windowMs = FILL_WINDOW_MS, gallery, mcp, mail }: {
  home: string;
  form: () => LoginsForm;
  log: (line: string) => void;
  now?: () => number;
  windowMs?: number;
  gallery?: GalleryFetcher;
  mcp?: McpServers;
  mail?: MailStore;
}): SavedLogins {
  const file = loginsFile(home);
  const windows = new Map<string, { until: number; device: string }[]>();

  function read(): Record<string, SavedLogin> {
    const f = form();
    if (f === "locked") throw new Refused(423, "Your home is locked. Unlock it with your password.", { code: "home locked" });
    const text = f.sealed && existsSync(sealedPath(file)) ? readSealed(file, f.key) : existsSync(file) ? readFileSync(file, "utf8") : "{}";
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`${path.basename(file)} is not as the supervisor writes it.`);
    }
  }

  function write(all: Record<string, SavedLogin>): void {
    const f = form();
    if (f === "locked") throw new Refused(423, "Your home is locked. Unlock it with your password.", { code: "home locked" });
    const text = `${JSON.stringify(all)}\n`;
    if (f.sealed) {
      writeSealed(file, f.key, text);
      rmSync(file, { force: true });
    } else {
      writeWhole(file, text);
      rmSync(sealedPath(file), { force: true });
    }
  }

  function take(account: string, field: Field): { value?: string; error?: string } {
    const key = `${account}\n${field}`;
    const open = (windows.get(key) ?? []).filter((w) => w.until > now());
    const used = open.shift();
    if (open.length) windows.set(key, open);
    else windows.delete(key);
    if (!used) {
      log(`The connection engine asked for the saved ${field} of the account ${account} without a fill a device asked for just now: nothing was given.`);
      return { error: "Your home gave no saved login: no device asked to fill it in just now." };
    }
    const saved = read()[account]?.[field];
    if (!saved) return { error: `Your home has no saved ${field} for this account.` };
    log(`The connection engine was given the saved ${field} of the account ${account}, for a fill the device ${used.device} asked for.`);
    return { value: saved };
  }

  async function bundle(): Promise<Record<string, unknown>> {
    if (!gallery) return { error: "Your home fetches no catalogue." };
    try {
      const got = await gallery.bundle();
      return { bundle: got.bundle.toString("base64"), signature: got.signature.toString("base64") };
    } catch (error) {
      return { error: error instanceof GalleryError ? error.message : "The gallery could not be reached." };
    }
  }

  function answer(request: Record<string, unknown>): Record<string, unknown> {
    if (form() === "locked") throw new Refused(423, "Your home is locked. Unlock it with your password.", { code: "home locked" });
    const account = accountId(request.account);
    if (request.ask === "saved") {
      const saved = read()[account];
      return { saved: saved ? { username: !!saved.username, password: !!saved.password, savedAt: saved.savedAt } : null };
    }
    if (request.ask === "login" && (request.field === "username" || request.field === "password")) return take(account, request.field);
    if (request.ask === "forget") {
      const server = mcp?.forget(account) ?? false;
      const mailGone = mail?.forget(account) ?? false;
      const all = read();
      if (!Object.hasOwn(all, account)) return { forgotten: server || mailGone };
      delete all[account];
      write(all);
      for (const field of ["username", "password"]) windows.delete(`${account}\n${field}`);
      log(`The saved login of the account ${account} was forgotten: the connection engine removed the account.`);
      return { forgotten: true };
    }
    return { error: "Your home does not know this question." };
  }

  return {
    list: () => Object.entries(read()).map(([account, { savedAt }]) => ({ account, savedAt })).sort((a, b) => a.account.localeCompare(b.account)),

    save(how, account, username, password) {
      const login = { username: value("username", username), password: value("password", password), savedAt: new Date(now()).toISOString() };
      const all = read();
      const replaced = Object.hasOwn(all, account);
      if (how === "save" && replaced) throw new Refused(409, "A password is saved for this account already. Replace it, or remove it first.", { code: "login saved already" });
      if (how === "replace" && !replaced) throw new Refused(404, "No password is saved for this account. Save one.", { code: "no login saved" });
      write({ ...all, [account]: login });
      return { account, savedAt: login.savedAt, replaced };
    },

    remove(account) {
      const all = read();
      if (!Object.hasOwn(all, account)) throw new Refused(404, "No password is saved for this account.", { code: "no login saved" });
      delete all[account];
      write(all);
      for (const field of ["username", "password"]) windows.delete(`${account}\n${field}`);
    },

    keepOnly(accounts, before) {
      const all = read();
      const gone = Object.keys(all).filter((account) => !accounts.includes(account) && Date.parse(all[account]!.savedAt) < before);
      if (!gone.length) return [];
      for (const account of gone) {
        delete all[account];
        for (const field of ["username", "password"]) windows.delete(`${account}\n${field}`);
      }
      write(all);
      return gone;
    },

    allow(device, account, field) {
      const key = `${account}\n${field}`;
      windows.set(key, [...(windows.get(key) ?? []).filter((w) => w.until > now()), { until: now() + windowMs, device }]);
    },

    forgetDevice(device) {
      for (const [key, open] of windows) {
        const kept = open.filter((w) => w.device !== device);
        if (kept.length) windows.set(key, kept);
        else windows.delete(key);
      }
    },

    async serve(socket) {
      rmSync(socket, { force: true });
      const open = new Set<net.Socket>();
      const server = net.createServer((conn) => {
        open.add(conn);
        conn.on("close", () => open.delete(conn));
        conn.on("error", () => {});
        conn.setTimeout(5_000, () => conn.destroy());
        let buf: Buffer = Buffer.alloc(0);
        const onHeader = (chunk: Buffer) => {
          buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
          if (buf.length > MAX_REQUEST) return conn.destroy();
          const end = buf.indexOf(0x0a);
          if (end < 0) return;
          conn.off("data", onHeader);
          const tail = buf.subarray(end + 1);
          const headerText = buf.subarray(0, end).toString("utf8");
          let reply: Record<string, unknown> | Promise<Record<string, unknown>>;
          try {
            const request = JSON.parse(headerText);
            if (typeof request !== "object" || request === null) throw new Refused(400, "One JSON object per line.");
            if (request.ask === "mail") {
              if (end > 16 * 1024 || tail.length > 0) return conn.destroy();
              if (!mail) throw new Refused(404, "Your home has no mail bridge.");
              conn.setTimeout(0);
              mail.bridge(conn, request);
              return;
            }
            if (request.ask === "bundle") {
              conn.setTimeout(FETCH_TIMEOUT_MS + 5_000, () => conn.destroy());
              reply = bundle();
            } else if (request.ask === "mcp" || request.ask === "mcp more") {
              if (form() === "locked") throw new Refused(423, "Your home is locked. Unlock it with your password.");
              if (!mcp) throw new Refused(404, "Your home sends nothing on to MCP servers.");
              conn.setTimeout((request.ask === "mcp" ? mcp.answerMs : mcp.moreMs) + 5_000, () => conn.destroy());
              reply = request.ask === "mcp" ? mcp.ask(accountId(request.account), request) : mcp.more(accountId(request.account), request);
            } else reply = answer(request);
          } catch (error) {
            reply = { error: error instanceof Refused ? error.message : "Your home could not read its saved logins." };
            if (!(error instanceof Refused)) log(`The saved logins could not be read: ${error instanceof Error ? error.name : "an error"}.`);
          }
          void Promise.resolve(reply).then((r) => conn.end(Buffer.from(`${JSON.stringify(r)}\n`, "utf8")));
        };
        conn.on("data", onHeader);
      });
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(socket, resolve);
      });
      chmodSync(socket, 0o600);
      return {
        close: () =>
          new Promise<void>((resolve) => {
            for (const c of open) c.destroy();
            server.close(() => resolve());
          }),
      };
    },
  };
}
