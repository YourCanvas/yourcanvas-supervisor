import {
  challengeClearedProofBytes, challengeSetProofBytes, CONNECT_CLOCK_WINDOW_MS, isChallengeValue, makeConnectName, NAME_RANDOM_BYTES, nameFreedProofBytes,
  nameGivenProofBytes, TEST_LIMITS, TICKET_AUDIENCE, ticketProofBytes,
} from "@yourcanvas/protocol/connect";
import { isPublicKey, verifyBytes } from "@yourcanvas/protocol/signing";
import { randomBytes } from "node:crypto";
import https from "node:https";
import type { IncomingHttpHeaders, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { TestContext } from "node:test";
import { makeCertificate } from "../../src/certificate.ts";

const APP_CLIENT = "yourcanvas-app";
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

export interface Seen {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: string;
  at: number;
}

interface DeviceCode {
  userCode: string;
  decided: "pending" | "approved" | "denied" | "expired";
  lastPoll: number;
  slowDownNext: boolean;
  who?: { name: string; email: string };
}

type Hostile = (req: { method: string; path: string }, res: ServerResponse) => boolean;

export async function standInAccountService(t: TestContext, { expiresIn = 900, interval = 5, secondMs = 1000 } = {}) {
  const { cert, key } = makeCertificate([]);
  const seen: Seen[] = [];
  const codes = new Map<string, DeviceCode>();
  const sessions = new Map<string, { name: string; email: string; id: string }>();
  const tooSoon: number[] = [];
  const feedback: Record<string, string | null>[] = [];
  let clock = () => Date.now();
  let hostile: Hostile | undefined;
  let origin = "";
  const connect = {
    on: true,
    homes: new Map<string, string>(),
    relay: { host: "localhost", port: 1, keys: ["0".repeat(64)] },
    port: 9443,
    ticketSeconds: 600,
    clock: () => Date.now(),
    tickets: 0,
    dns: undefined as { set: (host: string, value: string) => Promise<void>; clear: (host: string) => Promise<void> } | undefined,
    challenges: [] as string[],
    dnsOut: false,
  };

  const json = (res: ServerResponse, status: number, body: unknown) =>
    void res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  const bearer = (headers: IncomingHttpHeaders) => /^Bearer (\S+)$/.exec(String(headers.authorization ?? ""))?.[1];
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");

  async function connectRoute(route: string, input: Record<string, any>, res: ServerResponse, session: unknown): Promise<boolean> {
    const named = /^DELETE \/api\/connect\/homes\/([a-z0-9]+)$/.exec(route)?.[1];
    const challenged = /^(PUT|DELETE) \/api\/connect\/homes\/([a-z0-9]+)\/challenge$/.exec(route);
    if (route !== "POST /api/connect/homes" && route !== "POST /api/connect/ticket" && named === undefined && !challenged) return false;
    const { at, proof } = input;
    if (!Number.isSafeInteger(at) || typeof proof !== "string") return void json(res, 400, { error: "bad_request" }), true;
    const now = connect.clock();
    if (Math.abs(now - at) > CONNECT_CLOCK_WINDOW_MS) return void json(res, 400, { code: "connect clock differs", now }), true;
    const address = (name: string) => `https://${name}.connect.yourcanvas.ai:${connect.port}`;
    if (route === "POST /api/connect/homes") {
      if (!session) return void json(res, 401, { error: "unauthorized" }), true;
      if (!isPublicKey(input.key) || !(await verifyBytes(input.key, nameGivenProofBytes(input.key, at), proof))) return void json(res, 403, { code: "connect proof refused" }), true;
      if (!connect.on) return void json(res, 403, { code: "connect off" }), true;
      const name = [...connect.homes].find(([, k]) => k === input.key)?.[0] ?? makeConnectName(randomBytes(NAME_RANDOM_BYTES));
      connect.homes.set(name, input.key);
      return void json(res, 200, { name, address: address(name), relay: connect.relay }), true;
    }
    if (challenged) {
      const [, method, name] = challenged as unknown as [string, string, string];
      const key = connect.homes.get(name);
      if (method === "PUT" && !isChallengeValue(input.value)) return void json(res, 400, { error: "bad_request" }), true;
      if (key === undefined) return void json(res, 403, { code: "connect name gone" }), true;
      const bytes = method === "PUT" ? challengeSetProofBytes(name, at, input.value) : challengeClearedProofBytes(name, at);
      if (!(await verifyBytes(key, bytes, proof))) return void json(res, 403, { code: "connect proof refused" }), true;
      const host = `_acme-challenge.${name}.connect.yourcanvas.ai.`;
      connect.challenges.push(`${method === "PUT" ? "set" : "clear"} ${name}`);
      if (method === "DELETE") {
        await connect.dns?.clear(host);
        return void res.writeHead(204).end(), true;
      }
      if (!connect.on) return void json(res, 403, { code: "connect off" }), true;
      if (connect.dnsOut || !connect.dns) return void json(res, 503, { error: "dns_unavailable" }), true;
      await connect.dns.set(host, input.value);
      return void res.writeHead(204).end(), true;
    }
    const name = named ?? input.name;
    const key = connect.homes.get(name);
    if (key === undefined) return void json(res, 403, { code: "connect name gone" }), true;
    const bytes = named !== undefined ? nameFreedProofBytes(name, at) : ticketProofBytes(name, at);
    if (!(await verifyBytes(key, bytes, proof))) return void json(res, 403, { code: "connect proof refused" }), true;
    if (named !== undefined) {
      connect.homes.delete(name);
      return void res.writeHead(204).end(), true;
    }
    if (!connect.on) return void json(res, 403, { code: "connect off" }), true;
    const iat = Math.floor(now / 1000);
    const claims = { iss: origin, aud: TICKET_AUDIENCE, sub: name, cnf: key, iat, exp: iat + connect.ticketSeconds, lim: { ...TEST_LIMITS } };
    connect.tickets++;
    json(res, 200, { ticket: `${b64({ alg: "EdDSA", kid: "c1" })}.${b64(claims)}.${randomBytes(64).toString("base64url")}`, relay: connect.relay, address: address(name) });
    return true;
  }

  const server = https.createServer({ cert, key }, (req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (d) => (body += d));
    req.on("end", async () => {
      const path = req.url!;
      seen.push({ method: req.method!, path, headers: req.headers, body, at: Date.now() });
      if (hostile?.({ method: req.method!, path }, res)) return;
      const route = `${req.method} ${path}`;
      let input: Record<string, string> = {};
      try {
        input = body ? JSON.parse(body) : {};
      } catch {
        return json(res, 400, { error: "invalid_request" });
      }
      if (route === "POST /api/auth/device/code") {
        if (input.client_id !== APP_CLIENT) return json(res, 400, { error: "invalid_client", error_description: "Invalid client ID" });
        const deviceCode = randomBytes(24).toString("base64url");
        const userCode = randomBytes(4).toString("hex").toUpperCase();
        codes.set(deviceCode, { userCode, decided: "pending", lastPoll: 0, slowDownNext: false });
        return json(res, 200, {
          device_code: deviceCode, user_code: userCode, verification_uri: `${origin}/device`,
          verification_uri_complete: `${origin}/device?user_code=${userCode}`, expires_in: expiresIn, interval,
        });
      }
      if (route === "POST /api/auth/device/token") {
        if (input.grant_type !== DEVICE_GRANT || input.client_id !== APP_CLIENT) return json(res, 400, { error: "invalid_request" });
        const code = codes.get(input.device_code ?? "");
        if (!code) return json(res, 400, { error: "invalid_grant" });
        const now = Date.now();
        const soon = code.lastPoll && now - code.lastPoll < interval * secondMs;
        code.lastPoll = now;
        if (soon) tooSoon.push(now);
        if (soon || code.slowDownNext) {
          code.slowDownNext = false;
          return json(res, 400, { error: "slow_down", error_description: "Polling too frequently" });
        }
        if (code.decided === "pending") return json(res, 400, { error: "authorization_pending" });
        codes.delete(input.device_code!);
        if (code.decided === "denied") return json(res, 400, { error: "access_denied" });
        if (code.decided === "expired") return json(res, 400, { error: "expired_token" });
        const token = randomBytes(24).toString("base64url");
        sessions.set(token, { ...code.who!, id: `user-${randomBytes(3).toString("hex")}` });
        return json(res, 200, { access_token: token, token_type: "Bearer", expires_in: 7 * 86_400 });
      }
      const session = sessions.get(bearer(req.headers) ?? "");
      if (route === "POST /api/feedback") {
        if (req.headers.authorization !== undefined && !session) return json(res, 401, {});
        feedback.push({ ...input, user: session?.id ?? null });
        return void res.writeHead(204).end();
      }
      if (await connectRoute(route, input, res, session)) return;
      if (route === "GET /api/auth/get-session") {
        if (!session) return void res.writeHead(200, { "content-type": "application/json" }).end("null");
        return json(res, 200, { session: { expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString() }, user: { id: session.id, name: session.name, email: session.email } });
      }
      if (route === "GET /api/auth/token") {
        if (!session) return json(res, 401, {});
        const iat = Math.floor(clock() / 1000);
        const payload = { iss: origin, aud: "gallery", sub: session.id, name: session.name, iat, exp: iat + 15 * 60 };
        return json(res, 200, { token: `${b64({ alg: "EdDSA", kid: "k1" })}.${b64(payload)}.${randomBytes(64).toString("base64url")}` });
      }
      if (route === "POST /api/auth/sign-out") {
        sessions.delete(bearer(req.headers) ?? "");
        return json(res, 200, { success: true });
      }
      json(res, 404, {});
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => (server.closeAllConnections(), server.close(() => resolve()))));
  const port = (server.address() as AddressInfo).port;
  origin = `https://127.0.0.1:${port}`;

  const byUserCode = (userCode: string) => [...codes.values()].find((c) => c.userCode === userCode)!;
  return {
    cert, port, address: origin, seen, tooSoon, connect,
    sessions, feedback,
    approve: (userCode: string, who = { name: "Anna de Vries", email: "anna@example.org" }) => Object.assign(byUserCode(userCode), { decided: "approved", who }),
    decline: (userCode: string) => (byUserCode(userCode).decided = "denied"),
    expire: (userCode: string) => (byUserCode(userCode).decided = "expired"),
    slowDown: (userCode: string) => (byUserCode(userCode).slowDownNext = true),
    endSessions: () => sessions.clear(),
    setClock: (c: () => number) => (clock = c),
    answer: (h: Hostile | undefined) => (hostile = h),
    polls: () => seen.filter((s) => s.path === "/api/auth/device/token"),
  };
}
