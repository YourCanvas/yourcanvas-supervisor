import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import tls from "node:tls";
import { test } from "node:test";
import { savedLogins } from "../src/logins.ts";
import { mailFile, mailStore } from "../src/mail.ts";
import { bearerResponse } from "../src/mail-oauth.ts";
import { COPY_PREFIX, type Fetch } from "../src/mcp-oauth.ts";
import { testDir } from "./support/home.ts";

const HOST = "mail.example.test";
const USER = "ada@example.test";

function makeCert(dir: string) {
  const key = path.join(dir, "k.pem");
  const cert = path.join(dir, "c.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", `/CN=${HOST}`, "-addext", `subjectAltName=DNS:${HOST}`, "-keyout", key, "-out", cert], { stdio: "ignore" });
  return { key: readFileSync(key, "utf8"), cert: readFileSync(cert, "utf8") };
}

function listen(s: net.Server): Promise<number> {
  return new Promise((resolve) => s.listen(0, "127.0.0.1", () => resolve((s.address() as net.AddressInfo).port)));
}

function lines(sock: net.Socket, on: (line: string) => void) {
  let buf = "";
  sock.on("data", (c: Buffer) => {
    buf += c.toString("latin1");
    for (let i = buf.indexOf("\r\n"); i >= 0; i = buf.indexOf("\r\n")) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 2);
      on(line);
    }
  });
}

async function servers(t: { after: (f: () => void) => void }, home: string, good: Set<string>) {
  const certs = makeCert(home);
  const seen = { imap: [] as string[], smtp: [] as string[] };
  const imap = tls.createServer(certs, (s) => {
    s.write("* OK ready\r\n");
    let failing: string | undefined;
    lines(s, (line) => {
      if (failing !== undefined) {
        assert.equal(line, "", "XOAUTH2's error challenge is answered with an empty line");
        s.write(`${failing} NO AUTHENTICATE failed\r\n`);
        failing = undefined;
        return;
      }
      const [tag, cmd, mech, ir] = line.split(" ");
      if (cmd === "CAPABILITY") s.write(`* CAPABILITY IMAP4rev1 AUTH=PLAIN AUTH=XOAUTH2 SASL-IR\r\n${tag} OK done\r\n`);
      else if (cmd === "AUTHENTICATE" && mech === "XOAUTH2") {
        const token = /auth=Bearer ([^\x01]+)\x01/.exec(Buffer.from(ir!, "base64").toString("utf8"))?.[1] ?? "";
        seen.imap.push(token);
        assert.equal(Buffer.from(ir!, "base64").toString("utf8"), Buffer.from(bearerResponse("XOAUTH2", { user: USER, token, host: HOST, port: 993 }), "base64").toString("utf8"));
        if (good.has(token)) s.write(`${tag} OK [CAPABILITY IMAP4rev1 MOVE] signed in\r\n`);
        else {
          failing = tag;
          s.write(`+ ${Buffer.from('{"status":"401"}').toString("base64")}\r\n`);
        }
      } else if (cmd === "LOGOUT") s.end(`* BYE\r\n${tag} OK\r\n`);
      else if (cmd === "NOOP") s.write(`${tag} OK noop\r\n`);
    });
  });
  const smtp = tls.createServer(certs, (s) => {
    s.write(`220 ${HOST} ESMTP\r\n`);
    let failing = false;
    lines(s, (line) => {
      if (failing) {
        assert.equal(line, "AQ==", "OAUTHBEARER's error challenge is answered with %x01");
        s.write("535 5.7.8 no\r\n");
        failing = false;
        return;
      }
      if (line.startsWith("EHLO ")) s.write(`250-${HOST}\r\n250-AUTH LOGIN XOAUTH2 OAUTHBEARER\r\n250 8BITMIME\r\n`);
      else if (line.startsWith("AUTH OAUTHBEARER ")) {
        const text = Buffer.from(line.slice(17), "base64").toString("utf8");
        assert.match(text, new RegExp(`^n,a=${USER},\x01host=${HOST}\x01port=465\x01auth=Bearer `));
        const token = /auth=Bearer ([^\x01]+)\x01/.exec(text)?.[1] ?? "";
        seen.smtp.push(token);
        if (good.has(token)) s.write("235 2.7.0 ok\r\n");
        else {
          failing = true;
          s.write(`334 ${Buffer.from('{"status":"invalid_token"}').toString("base64")}\r\n`);
        }
      } else if (line === "QUIT") s.end("221 bye\r\n");
    });
  });
  const ports = { imap: await listen(imap), smtp: await listen(smtp) };
  t.after(() => (imap.close(), smtp.close()));
  return { certs, ports, seen };
}

const PRESET = {
  imapHost: HOST, imapPort: 993, smtpHost: HOST, smtpPort: 465, address: USER,
  authorize: "https://login.example.test/consumers/oauth2/v2.0/authorize",
  token: "https://login.example.test/consumers/oauth2/v2.0/token",
  clientId: "06da6681-d5fc-49d6-97dd-0a7bda591ac6",
  scopes: ["https://mail.example.test/IMAP.AccessAsUser.All", "https://mail.example.test/SMTP.Send", "offline_access"],
};

const code = (r: Record<string, string>) => COPY_PREFIX + Buffer.from(JSON.stringify(r)).toString("base64url");

function bridgeHeader(sock: string, service: "imap" | "smtp"): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const c = net.connect(sock);
    c.on("error", reject);
    c.on("connect", () => c.write(`${JSON.stringify({ ask: "mail", account: "acc-o", service, expectedHost: HOST, expectedPort: service === "imap" ? 993 : 465 })}\n`));
    let buf = "";
    c.on("data", (d: Buffer) => {
      buf += d.toString("utf8");
      const i = buf.indexOf("\n");
      if (i < 0) return;
      resolve(JSON.parse(buf.slice(0, i)));
      c.destroy();
    });
  });
}

test("an OAuth mail sign-in takes the code with PKCE, checks the token on IMAP and SMTP, keeps it sealed and refreshes it", async (t) => {
  const home = testDir(t);
  const good = new Set(["access-1"]);
  const { certs, ports, seen } = await servers(t, home, good);
  let clock = 1_000_000;
  const forms: URLSearchParams[] = [];
  let answer: { status: number; body: string } = { status: 200, body: JSON.stringify({ token_type: "Bearer", access_token: "access-1", refresh_token: "refresh-1", expires_in: 3600 }) };
  const fetch: Fetch = async (url, init) => {
    assert.equal(url.href, PRESET.token);
    assert.equal(init.headers.authorization, undefined, "a public client sends no secret");
    forms.push(new URLSearchParams(init.body));
    return answer;
  };
  const logged: string[] = [];
  const store = mailStore({
    home, form: () => ({ sealed: false }), log: (l) => logged.push(l), now: () => clock, fetch,
    lookup: async () => ["203.0.113.10"], kindOf: () => undefined, ca: certs.cert,
    connectTo: (_ip, port) => ({ host: "127.0.0.1", port: port === 993 ? ports.imap : ports.smtp }),
  });

  const started = store.oauthStart("dev-1", "acc-o", PRESET);
  const at = new URL(started.authorize);
  assert.equal(at.origin + at.pathname, PRESET.authorize);
  const q = Object.fromEntries(at.searchParams);
  assert.equal(q.response_type, "code");
  assert.equal(q.client_id, PRESET.clientId);
  assert.equal(q.redirect_uri, "https://yourcanvas.ai/oauth/return");
  assert.equal(q.scope, PRESET.scopes.join(" "));
  assert.equal(q.code_challenge_method, "S256");
  assert.equal(q.login_hint, USER);

  await assert.rejects(store.oauthFinish("dev-1", { text: "hello" }), (e: any) => e.coded?.code === "mail sign-in code invalid");
  await assert.rejects(store.oauthFinish("dev-2", { text: code({ state: q.state!, code: "c1" }) }), (e: any) => e.coded?.code === "mail sign-in unknown");
  assert.throws(() => store.oauthStart("dev-1", "acc-o", { ...PRESET, token: "http://login.example.test/token" }), (e: any) => e.coded?.code === "mail config invalid");

  const again = new URL(store.oauthStart("dev-1", "acc-o", PRESET).authorize).searchParams.get("state")!;
  const saved = await store.oauthFinish("dev-1", { text: code({ state: again, code: "c1" }) });
  assert.equal(saved.auth, "oauth");
  assert.equal(JSON.stringify(saved).includes("access-1"), false);
  const exchange = forms.at(-1)!;
  assert.equal(exchange.get("grant_type"), "authorization_code");
  assert.equal(exchange.get("code"), "c1");
  assert.equal(exchange.get("client_id"), PRESET.clientId);
  assert.ok(exchange.get("code_verifier"));
  assert.deepEqual(seen, { imap: ["access-1"], smtp: ["access-1"] });
  assert.match(readFileSync(mailFile(home), "utf8"), /refresh-1/);
  await assert.rejects(store.oauthFinish("dev-1", { text: code({ state: again, code: "c1" }) }), (e: any) => e.coded?.code === "mail sign-in unknown", "a state is used once");

  const sock = path.join(home, "logins.sock");
  const server = await savedLogins({ home, form: () => ({ sealed: false }), log: () => {}, mail: store }).serve(sock);
  t.after(() => server.close());

  assert.equal((await bridgeHeader(sock, "imap")).ok, true);
  assert.equal(forms.length, 1);

  clock += 3600_000 - 60_000;
  good.add("access-2");
  answer = { status: 200, body: JSON.stringify({ token_type: "Bearer", access_token: "access-2", refresh_token: "refresh-2", expires_in: 3600 }) };
  assert.equal((await bridgeHeader(sock, "smtp")).ok, true);
  assert.equal(forms.at(-1)!.get("grant_type"), "refresh_token");
  assert.equal(forms.at(-1)!.get("refresh_token"), "refresh-1");
  assert.equal(forms.at(-1)!.get("scope"), PRESET.scopes.join(" "));
  assert.equal(seen.smtp.at(-1), "access-2");
  assert.match(readFileSync(mailFile(home), "utf8"), /refresh-2/);

  good.delete("access-2");
  good.add("access-3");
  answer = { status: 200, body: JSON.stringify({ token_type: "Bearer", access_token: "access-3", expires_in: 3600 }) };
  assert.equal((await bridgeHeader(sock, "imap")).ok, true);
  assert.deepEqual(seen.imap.slice(-2), ["access-2", "access-3"]);
  assert.match(readFileSync(mailFile(home), "utf8"), /refresh-2/, "a refresh without a new refresh token keeps the old one");

  good.clear();
  answer = { status: 400, body: JSON.stringify({ error: "invalid_grant" }) };
  const header = await bridgeHeader(sock, "imap");
  assert.equal(header.ok, false);
  assert.equal(header.code, "mail needs sign-in");
  assert.doesNotMatch(readFileSync(mailFile(home), "utf8"), /refresh-2|access-3/);
  assert.equal(store.list()[0]!.auth, "oauth");
  assert.equal((await bridgeHeader(sock, "imap")).code, "mail needs sign-in");
});

test("an OAuth sign-in whose token the mail server refuses keeps nothing", async (t) => {
  const home = testDir(t);
  const { certs, ports } = await servers(t, home, new Set());
  const fetch: Fetch = async () => ({ status: 200, body: JSON.stringify({ token_type: "Bearer", access_token: "other-user", refresh_token: "r", expires_in: 3600 }) });
  const store = mailStore({
    home, form: () => ({ sealed: false }), log: () => {}, fetch, lookup: async () => ["203.0.113.10"], kindOf: () => undefined, ca: certs.cert,
    connectTo: (_ip, port) => ({ host: "127.0.0.1", port: port === 993 ? ports.imap : ports.smtp }),
  });
  const state = new URL(store.oauthStart("dev-1", "acc-o", PRESET).authorize).searchParams.get("state")!;
  await assert.rejects(store.oauthFinish("dev-1", { text: code({ state, code: "c1" }) }), (e: any) => e.status === 401 && e.coded?.code === "mail auth failed");
  assert.deepEqual(store.list(), []);

  const denied = new URL(store.oauthStart("dev-1", "acc-o", PRESET).authorize).searchParams.get("state")!;
  await assert.rejects(store.oauthFinish("dev-1", { text: code({ state: denied, error: "access_denied" }) }), (e: any) => e.coded?.code === "mail sign-in refused" && e.coded.error === "access_denied");
});

test("a sign-in that finishes after the account was forgotten keeps nothing, and a late refused refresh leaves a newer sign-in alone", async (t) => {
  const home = testDir(t);
  const { certs, ports } = await servers(t, home, new Set(["a1", "a2"]));
  let clock = 1_000_000;
  let next: () => Promise<{ status: number; body: string }> = async () => ({ status: 200, body: JSON.stringify({ token_type: "Bearer", access_token: "a1", refresh_token: "same", expires_in: 3600 }) });
  const fetch: Fetch = () => next();
  const store = mailStore({
    home, form: () => ({ sealed: false }), log: () => {}, now: () => clock, fetch, lookup: async () => ["203.0.113.10"], kindOf: () => undefined, ca: certs.cert,
    connectTo: (_ip, port) => ({ host: "127.0.0.1", port: port === 993 ? ports.imap : ports.smtp }),
  });
  const signIn = async () => {
    const state = new URL(store.oauthStart("dev-1", "acc-o", PRESET).authorize).searchParams.get("state")!;
    return store.oauthFinish("dev-1", { text: code({ state, code: "c" }) });
  };

  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const plain = next;
  next = async () => (await held, plain());
  const late = signIn();
  await new Promise((r) => setImmediate(r));
  store.forget("acc-o");
  release();
  await assert.rejects(late, (e: any) => e.coded?.code === "mail sign-in unknown");
  assert.deepEqual(store.list(), []);
  next = plain;

  await signIn();
  clock += 3600_000;
  let refuse!: () => void;
  const refused = new Promise<void>((r) => (refuse = r));
  next = async () => (await refused, { status: 400, body: JSON.stringify({ error: "invalid_grant" }) });
  const sock = path.join(home, "logins.sock");
  const server = await savedLogins({ home, form: () => ({ sealed: false }), log: () => {}, mail: store }).serve(sock);
  t.after(() => server.close());
  const stale = bridgeHeader(sock, "imap");
  await new Promise((r) => setTimeout(r, 50));
  next = plain;
  await signIn();
  refuse();
  assert.equal((await stale).code, "mail needs sign-in");
  assert.match(readFileSync(mailFile(home), "utf8"), /"refresh":"same"/);
  assert.equal(store.list()[0]!.clientId, PRESET.clientId);
});

test("an OAuth sign-in signs in as the address itself, and a newer sign-in replaces one already finishing", async (t) => {
  const home = testDir(t);
  const { certs, ports } = await servers(t, home, new Set(["a1"]));
  let hold: Promise<void> | undefined;
  const fetch: Fetch = async () => (await hold, { status: 200, body: JSON.stringify({ token_type: "Bearer", access_token: "a1", refresh_token: "r", expires_in: 3600 }) });
  const store = mailStore({
    home, form: () => ({ sealed: false }), log: () => {}, fetch, lookup: async () => ["203.0.113.10"], kindOf: () => undefined, ca: certs.cert,
    connectTo: (_ip, port) => ({ host: "127.0.0.1", port: port === 993 ? ports.imap : ports.smtp }),
  });
  assert.throws(() => store.oauthStart("dev-1", "acc-o", { ...PRESET, username: "someone-else@example.test" }), (e: any) => e.coded?.code === "mail config invalid");
  const stateOf = () => new URL(store.oauthStart("dev-1", "acc-o", PRESET).authorize).searchParams.get("state")!;

  let release!: () => void;
  hold = new Promise((r) => (release = r));
  const first = store.oauthFinish("dev-1", { text: code({ state: stateOf(), code: "c" }) });
  await new Promise((r) => setImmediate(r));
  const second = stateOf();
  release();
  await assert.rejects(first, (e: any) => e.coded?.code === "mail sign-in unknown");
  hold = undefined;
  assert.equal((await store.oauthFinish("dev-1", { text: code({ state: second, code: "c" }) })).username, USER);
});
