import type { Coded } from "@yourcanvas/protocol/codes";
import { existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { LOCKED } from "./front-door.ts";
import { httpsRequest, NotTaken } from "./https.ts";
import type { LoginsForm } from "./logins.ts";
import { readSealed, sealedPath, writeSealed, writeWhole } from "@yourcanvas/protocol/sealed";
import { Refused } from "./signing.ts";

export const ACCOUNT_FILE = "account.json";
const CLIENT_ID = "yourcanvas-app";
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
export const REQUEST_TIMEOUT_MS = 10_000;
const MAX_ANSWER_BYTES = 64 * 1024;
/** RFC 8628's default interval, and the least the supervisor waits between two polls whatever the service says. */
const LEAST_INTERVAL = 5;
const LONGEST_EXPIRY = 3600;
const JWT_MARGIN_MS = 60_000;

const GONE = "The account service no longer knows this sign-in: it was signed out elsewhere, it expired, or the account was deleted. Sign in again.";
const NOT_SIGNED_IN = "This host is not signed in to a Your Canvas account.";
const NOT_AS_SAID = "The account service's answer was not as the contract says.";

type AccountState = "signed out" | "waiting for you" | "signed in" | "declined" | "expired";

interface AccountView {
  state: AccountState;
  site: string;
  link: string | null;
  code: string | null;
  endsAt: string | null;
  name: string | null;
  email: string | null;
  reason: Coded | null;
}

export class AccountError extends Error {
  coded: Coded;
  constructor(message: string, coded: Coded = { code: "account service error" }) {
    super(message);
    this.coded = coded;
  }
}
export class NotSignedIn extends AccountError {
  gone: boolean;
  constructor(message: string, gone = false) {
    super(message, { code: gone ? "account gone" : "account not signed in" });
    this.gone = gone;
  }
}

export const UNREACHABLE: Coded = { code: "account service unreachable" };
const GONE_CODE: Coded = { code: "account gone" };

export interface Account {
  view(): Promise<AccountView>;
  start(where: string): Promise<AccountView>;
  signOut(where: string): Promise<AccountView>;
  galleryToken(refused?: string): Promise<string>;
  token(): string | undefined;
  feedback(body: Record<string, string>): Promise<"with the account" | "without an account">;
  stop(): void;
}

const accountFile = (home: string) => path.join(home, ACCOUNT_FILE);

export function yourcanvasAccount({ address, home, form, log, ca, timeoutMs = REQUEST_TIMEOUT_MS, maxBytes = MAX_ANSWER_BYTES, secondMs = 1000, now = Date.now }: {
  address: string;
  home: string;
  form: () => LoginsForm;
  log: (line: string) => void;
  ca?: string;
  timeoutMs?: number;
  maxBytes?: number;
  secondMs?: number;
  now?: () => number;
}): Account {
  const origin = new URL(address).origin;
  const file = accountFile(home);
  const nothing = { site: origin, link: null, code: null, endsAt: null, name: null, email: null, reason: null };

  async function call(method: "GET" | "POST", route: string, { bearer, body, under = "/api/auth" }: { bearer?: string; body?: Record<string, string>; under?: string } = {}): Promise<{ status: number; body: any }> {
    const url = new URL(`${under}${route}`, origin);
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const headers: Record<string, string> = { accept: "application/json", ...(payload ? { "content-type": "application/json" } : {}) };
    if (bearer) headers.authorization = `Bearer ${bearer}`;
    const signal = AbortSignal.timeout(timeoutMs);
    let answer;
    try {
      answer = await httpsRequest(url, { method, headers, body: payload, ca, max: maxBytes, signal });
    } catch (error) {
      if (error instanceof NotTaken) throw new AccountError(error.why === "redirect" ? "The account service sent the request to another address; it was not followed." : "The account service's answer was larger than allowed.", UNREACHABLE);
      throw new AccountError(signal.aborted ? "The account service did not answer in time." : "The account service could not be reached.", UNREACHABLE);
    }
    const text = answer.body.toString("utf8");
    try {
      return { status: answer.status, body: text ? JSON.parse(text) : undefined };
    } catch {
      if (answer.status >= 400) return { status: answer.status, body: undefined };
      throw new AccountError(NOT_AS_SAID);
    }
  }

  function readToken(): string | undefined {
    const f = form();
    if (f === "locked") throw new Refused(423, LOCKED, { code: "home locked" });
    const text = f.sealed && existsSync(sealedPath(file)) ? readSealed(file, f.key) : existsSync(file) ? readFileSync(file, "utf8") : undefined;
    if (text === undefined) return undefined;
    let token: unknown;
    try {
      token = JSON.parse(text).token;
    } catch {}
    if (typeof token !== "string" || !token) throw new Error(`${ACCOUNT_FILE} is not as the supervisor writes it.`);
    return token;
  }

  function keepToken(token: string): void {
    const f = form();
    if (f === "locked") throw new Refused(423, LOCKED, { code: "home locked" });
    const text = `${JSON.stringify({ token, signedInAt: new Date(now()).toISOString() })}\n`;
    if (f.sealed) {
      writeSealed(file, f.key, text);
      rmSync(file, { force: true });
    } else {
      writeWhole(file, text);
      rmSync(sealedPath(file), { force: true });
    }
  }

  let generation = 0;
  let jwt: { token: string; until: number } | undefined;
  let fetchingJwt: Promise<string> | undefined;

  function forgetToken(): void {
    rmSync(file, { force: true });
    rmSync(sealedPath(file), { force: true });
    generation++;
    jwt = undefined;
  }

  let ends = 0;
  let ended: { state: AccountState; reason: Coded | null } | undefined;

  function gone(seen: number): void {
    if (seen !== generation) return;
    forgetToken();
    ended = { state: "signed out", reason: GONE_CODE };
    log("The Your Canvas account is signed out on this host: the account service no longer knows this sign-in.");
  }

  interface Open {
    deviceCode: string;
    link: string;
    code: string;
    endsAt: number;
    interval: number;
    timer?: NodeJS.Timeout;
  }
  let open: Open | undefined;

  const waiting = (o: Open): AccountView => ({ ...nothing, state: "waiting for you", link: o.link, code: o.code, endsAt: new Date(o.endsAt).toISOString() });

  function end(o: Open, state: AccountState, reason: Coded | null): void {
    if (open !== o) return;
    clearTimeout(o.timer);
    open = undefined;
    ended = { state, reason };
    log(`The sign-in to the Your Canvas account ended: ${state}.`);
  }

  function schedule(o: Open): void {
    const wait = Math.max(0, Math.min(o.interval * secondMs, o.endsAt - now()));
    o.timer = setTimeout(() => void poll(o).catch(() => end(o, "signed out", { code: "internal", where: "supervisor" })), wait);
    o.timer.unref();
  }

  async function poll(o: Open): Promise<void> {
    if (open !== o) return;
    if (now() >= o.endsAt) return end(o, "expired", { code: "account sign-in timed out" });
    let answer: { status: number; body: any };
    try {
      answer = await call("POST", "/device/token", { body: { grant_type: DEVICE_GRANT, device_code: o.deviceCode, client_id: CLIENT_ID } });
    } catch {
      return void (open === o && schedule(o));
    }
    if (open !== o) return;
    const { status, body } = answer;
    if (status === 200) {
      const token = body?.access_token;
      if (typeof token !== "string" || !/^[\x21-\x7e]{1,4096}$/.test(token) || String(body?.token_type).toLowerCase() !== "bearer") {
        return end(o, "signed out", { code: "account sign-in refused" });
      }
      try {
        keepToken(token);
      } catch (error) {
        return end(o, "signed out", error instanceof Refused && error.coded ? error.coded : { code: "account sign-in not kept" });
      }
      clearTimeout(o.timer);
      open = undefined;
      ended = undefined;
      generation++;
      jwt = undefined;
      log("The host is signed in to a Your Canvas account.");
      return;
    }
    switch (body?.error) {
      case "authorization_pending":
        return schedule(o);
      case "slow_down":
        o.interval += 5; // RFC 8628, 3.5: for this and every later poll
        return schedule(o);
      case "access_denied":
        return end(o, "declined", { code: "account sign-in declined" });
      case "expired_token":
        return end(o, "expired", { code: "account sign-in timed out" });
    }
    if (status === 429 || status >= 500) return schedule(o);
    end(o, "signed out", { code: "account sign-in refused" });
  }

  function ownLink(value: unknown): string | undefined {
    if (typeof value !== "string" || !URL.canParse(value)) return undefined;
    const url = new URL(value);
    return url.origin === origin && url.pathname === "/device" && !url.username && !url.password && !url.hash ? url.href : undefined;
  }

  const self: Account = {
    async view() {
      if (open) return waiting(open);
      const seen = generation;
      const token = readToken();
      if (!token) return { ...nothing, state: ended?.state ?? "signed out", reason: ended?.reason ?? null };
      try {
        const { status, body } = await call("GET", "/get-session", { bearer: token });
        if (status === 401 || (status === 200 && body === null)) {
          gone(seen);
          return { ...nothing, state: "signed out", reason: GONE_CODE };
        }
        if (status !== 200) throw new AccountError(`The account service answered with an error (${status}).`, { code: "account service error", status });
        const user = body?.user;
        const text = (v: unknown) => (typeof v === "string" && v.length <= 320 ? v : null);
        if (typeof user !== "object" || user === null) throw new AccountError(NOT_AS_SAID);
        return { ...nothing, state: "signed in", name: text(user.name), email: text(user.email) };
      } catch (error) {
        if (!(error instanceof AccountError)) throw error;
        return { ...nothing, state: "signed in", reason: error.coded };
      }
    },

    async start(where) {
      if (readToken()) throw new Refused(409, "This host is signed in to a Your Canvas account already. Sign out first.", { code: "account signed in already" });
      const asked = ends;
      let answer: { status: number; body: any };
      try {
        answer = await call("POST", "/device/code", { body: { client_id: CLIENT_ID } });
      } catch (error) {
        throw new Refused(502, (error as Error).message, error instanceof AccountError ? error.coded : UNREACHABLE);
      }
      const { status, body } = answer;
      if (status !== 200) throw new Refused(502, `The account service did not start a sign-in (${status}).`, { code: "account service error", status });
      const link = ownLink(body?.verification_uri_complete) ?? ownLink(body?.verification_uri);
      const { device_code: deviceCode, user_code: code, expires_in: expiresIn, interval } = body ?? {};
      if (!link || typeof deviceCode !== "string" || !/^[\x21-\x7e]{1,1024}$/.test(deviceCode) || typeof code !== "string" || !/^[A-Za-z0-9-]{4,32}$/.test(code)
        || !Number.isInteger(expiresIn) || expiresIn < 1 || (interval !== undefined && (!Number.isInteger(interval) || interval < 0))) {
        throw new Refused(502, NOT_AS_SAID, { code: "account service error" });
      }
      if (asked !== ends) throw new Refused(409, "The sign-in was ended while it started. Start again.", { code: "account sign-in ended" });
      if (readToken()) throw new Refused(409, "This host is signed in to a Your Canvas account already. Sign out first.", { code: "account signed in already" });
      if (open) end(open, "signed out", null);
      const o: Open = { deviceCode, link, code, endsAt: now() + Math.min(expiresIn, LONGEST_EXPIRY) * secondMs, interval: Math.max(interval ?? LEAST_INTERVAL, LEAST_INTERVAL) };
      open = o;
      ended = undefined;
      schedule(o);
      log(`A sign-in to the Your Canvas account began ${where}.`);
      return waiting(o);
    },

    async signOut(where) {
      ends++;
      if (open) {
        end(open, "signed out", null);
        ended = undefined;
        log(`The sign-in to the Your Canvas account was ended ${where}.`);
        return { ...nothing, state: "signed out" };
      }
      const seen = generation;
      const token = readToken();
      if (!token) throw new Refused(409, "Nobody is signed in to a Your Canvas account on this host.", { code: "account not signed in" });
      let told = false;
      try {
        const { status } = await call("POST", "/sign-out", { bearer: token, body: {} });
        told = status === 200 || status === 401;
      } catch {}
      if (seen !== generation) return self.view();
      forgetToken();
      const reason: Coded | null = told ? null : { code: "account signed out here only" };
      ended = { state: "signed out", reason };
      log(`The Your Canvas account was signed out ${where}${told ? "" : "; the account service could not be told"}.`);
      return { ...nothing, state: "signed out", reason };
    },

    galleryToken(refused) {
      if (refused !== undefined && jwt?.token === refused) jwt = undefined;
      if (jwt && now() < jwt.until) return Promise.resolve(jwt.token);
      return (fetchingJwt ??= (async () => {
        const seen = generation;
        const token = readToken();
        if (!token) throw new NotSignedIn(NOT_SIGNED_IN);
        const { status, body } = await call("GET", "/token", { bearer: token });
        if (status === 401) {
          gone(seen);
          throw new NotSignedIn(GONE, true);
        }
        const got = body?.token;
        if (status !== 200 || typeof got !== "string" || got.length > 8192 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(got)) {
          throw new AccountError(status === 200 ? NOT_AS_SAID : `The account service answered with an error (${status}).`, status === 200 ? { code: "account service error" } : { code: "account service error", status });
        }
        let exp: unknown;
        try {
          exp = JSON.parse(Buffer.from(got.split(".")[1]!, "base64url").toString("utf8")).exp;
        } catch {}
        if (seen !== generation) throw new NotSignedIn("The host was signed out of its Your Canvas account meanwhile.");
        if (typeof exp === "number" && Number.isFinite(exp)) jwt = { token: got, until: exp * 1000 - JWT_MARGIN_MS };
        return got;
      })().finally(() => (fetchingJwt = undefined)));
    },

    token: () => readToken(),

    async feedback(body) {
      const seen = generation;
      const token = readToken();
      let status: number;
      try {
        ({ status } = await call("POST", "/feedback", { bearer: token, body, under: "/api" }));
      } catch (error) {
        throw new Refused(502, (error as Error).message, error instanceof AccountError ? error.coded : UNREACHABLE);
      }
      if (status === 204) return token ? "with the account" : "without an account";
      if (status === 401 && token) {
        gone(seen);
        throw new Refused(409, GONE, GONE_CODE);
      }
      throw new Refused(502, `The account service did not take the feedback (${status}).`, { code: "account service error", status });
    },

    stop() {
      ends++;
      if (open) clearTimeout(open.timer);
      open = undefined;
    },
  };
  return self;
}
