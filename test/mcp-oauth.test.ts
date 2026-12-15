import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net, { type AddressInfo } from "node:net";
import path from "node:path";
import { test } from "node:test";
import { homePaths } from "../src/home.ts";
import { authorizeAddress, CLIENT_DOCUMENT, COPY_PREFIX, discover, namedMetadata, parseReturned, RETURN_ADDRESS, type Fetch } from "../src/mcp-oauth.ts";
import { holding, host } from "./support/host.ts";
import { testAuthority } from "./support/test-authority.ts";
import { testDir, until } from "./support/home.ts";

function engineAsks(home: string, request: Record<string, unknown>): Promise<any> {
  return new Promise((resolve, reject) => {
    let text = "";
    const c = net.connect(homePaths(home).logins, () => c.write(`${JSON.stringify(request)}\n`));
    c.setEncoding("utf8");
    c.on("data", (d) => (text += d));
    c.on("end", () => resolve(JSON.parse(text)));
    c.on("error", reject);
  });
}

const INITIALIZE = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
const b64url = (b: Buffer) => b.toString("base64url");

interface ProviderOptions {
  document?: boolean;
  registration?: boolean;
  slash?: boolean;
  legacy?: boolean;
  own?: { id: string; secret: string };
  expiresIn?: number;
  noS256?: boolean;
  authorizeAt?: (issuer: string) => string;
  announce?: string;
  idToken?: (o: { issuer: string; client: string }) => Record<string, unknown> | undefined;
  tokenAt?: (issuer: string) => string;
  elicit?: boolean;
  noOpenid?: boolean;
  oidcSeparate?: boolean;
}

async function provider(t: test.TestContext, authority: ReturnType<typeof testAuthority>, dir: string, o: ProviderOptions = {}) {
  const seen: Array<{ on: string; method: string; path: string; headers: http.IncomingHttpHeaders; body: string }> = [];
  const codes = new Map<string, { challenge: string; client: string; redirect: string; resource: string | null; scope: string | null }>();
  const access = new Set<string>();
  const refresh = new Set<string>();
  const revoked: string[] = [];
  const registered: string[] = [];
  let issued = 0;
  let asking: http.ServerResponse | undefined;

  async function listen(name: string, handle: (req: http.IncomingMessage, res: http.ServerResponse, body: string, url: URL) => void) {
    const files = { cert: path.join(dir, `${name}.pem`), key: path.join(dir, `${name}-key.pem`) };
    authority.issue(name, files);
    const s = https.createServer({ cert: readFileSync(files.cert), key: readFileSync(files.key) }, async (req, res) => {
      let body = "";
      for await (const c of req) body += c;
      seen.push({ on: name, method: req.method!, path: req.url!, headers: req.headers, body });
      handle(req, res, body, new URL(req.url!, `https://${req.headers.host}`));
    });
    await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise<void>((resolve) => (s.closeAllConnections(), s.close(() => resolve()))));
    return (s.address() as AddressInfo).port;
  }
  const json = (res: http.ServerResponse, value: unknown, status = 200) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));

  const asName = o.legacy ? "legacy.example" : "as.example";
  let issuer = "";
  let server = "";
  const token = (res: http.ServerResponse, id?: Record<string, unknown>) => {
    const a = `at-${++issued}-${b64url(randomBytes(12))}`;
    const r = `rt-${issued}-${b64url(randomBytes(12))}`;
    access.add(a);
    refresh.add(r);
    const idToken = id && [{ alg: "RS256" }, id].map((part) => b64url(Buffer.from(JSON.stringify(part)))).concat("not-checked").join(".");
    json(res, { access_token: a, token_type: "Bearer", refresh_token: r, ...(o.expiresIn ? { expires_in: o.expiresIn } : {}), ...(idToken ? { id_token: idToken } : {}) });
  };
  const clientOk = (form: URLSearchParams, headers: http.IncomingHttpHeaders) => {
    if (!o.own) return true;
    const basic = /^Basic (.+)$/.exec(String(headers.authorization ?? ""))?.[1];
    const [id, secret] = basic ? Buffer.from(basic, "base64").toString().split(":").map(decodeURIComponent) : [form.get("client_id"), form.get("client_secret")];
    return id === o.own.id && secret === o.own.secret;
  };
  const authorizationServer = (req: http.IncomingMessage, res: http.ServerResponse, body: string, url: URL) => {
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return json(res, {
        issuer, authorization_endpoint: o.authorizeAt?.(issuer) ?? `${issuer}/authorize`, token_endpoint: o.tokenAt?.(issuer) ?? `${issuer}/token`, revocation_endpoint: `${issuer}/revoke`,
        ...(o.registration ? { registration_endpoint: `${issuer}/register` } : {}),
        ...(o.noS256 ? {} : { code_challenge_methods_supported: ["S256"] }),
        ...(o.document ? { client_id_metadata_document_supported: true } : {}),
        authorization_response_iss_parameter_supported: true,
        ...(o.oidcSeparate ? {} : { scopes_supported: ["read", "offline_access", ...(o.noOpenid ? [] : ["openid"])] }),
        ...(o.own ? { token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic"] } : {}),
      });
    }
    if (o.oidcSeparate && url.pathname === "/.well-known/openid-configuration") {
      return json(res, {
        issuer, authorization_endpoint: o.authorizeAt?.(issuer) ?? `${issuer}/authorize`, token_endpoint: o.tokenAt?.(issuer) ?? `${issuer}/token`,
        jwks_uri: `${issuer}/jwks`, response_types_supported: ["code"], subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["RS256"], scopes_supported: ["openid", "email", "profile"],
      });
    }
    if (url.pathname === "/authorize") {
      const q = url.searchParams;
      const code = `code-${b64url(randomBytes(9))}`;
      codes.set(code, { challenge: q.get("code_challenge")!, client: q.get("client_id")!, redirect: q.get("redirect_uri")!, resource: q.get("resource"), scope: q.get("scope") });
      const back = new URL(q.get("redirect_uri")!);
      back.searchParams.set("code", code);
      back.searchParams.set("state", q.get("state")!);
      back.searchParams.set("iss", issuer);
      return res.writeHead(302, { location: back.href }).end();
    }
    if (url.pathname === "/register" && req.method === "POST") {
      const id = `registered-${registered.length + 1}`;
      registered.push(JSON.parse(body).redirect_uris[0]);
      return json(res, { client_id: id, token_endpoint_auth_method: "none" }, 201);
    }
    if (url.pathname === "/revoke" && req.method === "POST") {
      const t = new URLSearchParams(body).get("token")!;
      revoked.push(t);
      access.delete(t);
      refresh.delete(t);
      return json(res, {});
    }
    if (url.pathname === "/token" && req.method === "POST") {
      const form = new URLSearchParams(body);
      if (!clientOk(form, req.headers)) return json(res, { error: "invalid_client" }, 401);
      if (form.get("grant_type") === "authorization_code") {
        const c = codes.get(form.get("code")!);
        codes.delete(form.get("code")!);
        const verified = c && createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url") === c.challenge;
        if (!c || !verified || c.redirect !== form.get("redirect_uri") || c.client !== form.get("client_id") || c.resource !== form.get("resource")) return json(res, { error: "invalid_grant" }, 400);
        return token(res, c.scope?.split(" ").includes("openid") ? o.idToken?.({ issuer, client: c.client }) : undefined);
      }
      if (form.get("grant_type") === "refresh_token") {
        const r = form.get("refresh_token")!;
        if (!refresh.delete(r)) return json(res, { error: "invalid_grant" }, 400);
        return token(res);
      }
      return json(res, { error: "unsupported_grant_type" }, 400);
    }
    res.writeHead(404).end();
  };
  const mcpServer = (req: http.IncomingMessage, res: http.ServerResponse, body: string, url: URL) => {
    if (!o.legacy && url.pathname === (o.announce?.startsWith("/") ? o.announce : "/.well-known/oauth-protected-resource/mcp")) {
      return json(res, { resource: server, authorization_servers: [o.slash ? `${issuer}/` : issuer], scopes_supported: ["read"] });
    }
    if (url.pathname === "/mcp" && req.method === "POST") {
      const bearer = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ""))?.[1];
      const named = o.announce === undefined ? "" : `, resource_metadata="${o.announce.startsWith("/") ? new URL(o.announce, server).href : o.announce}"`;
      if (!bearer || !access.has(bearer)) return res.writeHead(401, { "www-authenticate": `Bearer error="invalid_token"${named}` }).end();
      const message = JSON.parse(body);
      if (o.elicit && message.method === "tools/call") {
        asking = res.writeHead(200, { "content-type": "text/event-stream" });
        return void res.write(`data: ${JSON.stringify({ jsonrpc: "2.0", id: "e1", method: "elicitation/create", params: {} })}\n\n`);
      }
      if (o.elicit && message.id === "e1" && !message.method) {
        res.writeHead(202).end();
        return void asking?.write(`data: ${JSON.stringify({ jsonrpc: "2.0", id: 9, result: { sent: true } })}\n\n`);
      }
      return json(res, { jsonrpc: "2.0", id: JSON.parse(body).id, result: { ok: true } });
    }
    if (o.legacy) return authorizationServer(req, res, body, url);
    res.writeHead(404).end();
  };
  const mcpPort = await listen(o.legacy ? "legacy.example" : "mcp.example", mcpServer);
  const asPort = o.legacy ? mcpPort : await listen(asName, authorizationServer);
  issuer = `https://${asName}:${asPort}`;
  server = `https://${o.legacy ? "legacy.example" : "mcp.example"}:${mcpPort}/mcp`;
  return {
    seen, issuer, server, access, refresh, revoked, registered, codes,
    endAccess: () => access.clear(),
    revokeAll: () => (access.clear(), refresh.clear()),
  };
}

function visit(authorize: string, ca: string): Promise<URL> {
  const url = new URL(authorize);
  return new Promise((resolve, reject) => {
    https.get(url, { ca, lookup: (_h, opts, done: any) => (opts?.all ? done(null, [{ address: "127.0.0.1", family: 4 }]) : done(null, "127.0.0.1", 4)) }, (res) => {
      res.resume();
      resolve(new URL(res.headers.location!));
    }).on("error", reject);
  });
}

const copyCode = (back: URL) => COPY_PREFIX + b64url(Buffer.from(JSON.stringify(Object.fromEntries(back.searchParams))));
const appAddress = (back: URL) => `yourcanvas://oauth/return#${back.searchParams}`;

async function withProvider(t: test.TestContext, o: ProviderOptions = {}) {
  const dir = testDir(t);
  const authority = testAuthority(dir);
  let clock = Date.now();
  const kinds: Record<string, "this-machine" | "elsewhere" | undefined> = { "mcp.example": undefined, "as.example": undefined, "legacy.example": undefined, "self.example": "this-machine" };
  const h = await host(t, {
    options: { mcp: { lookup: async (name) => (name in kinds ? ["127.0.0.1"] : []), kindOf: (_ip, name) => (name in kinds ? kinds[name] : "this-machine"), ca: authority.cert, now: () => clock } },
  });
  for (const id of ["m1", "m2"]) await h.standIn("accounts", { id });
  const p = await provider(t, authority, dir, o);
  const phone = await h.device("phone");
  const laptop = await h.device("laptop");
  const route = (what: string, input?: unknown, by = phone) => h.signed(by, what === "list" ? "GET" : "POST", what === "list" ? "/supervisor/mcp" : `/supervisor/mcp/${what}`, input);
  const ask = (account = "m1", at = p.server, more: Record<string, unknown> = {}) => engineAsks(h.home, { ask: "mcp", account, url: at, method: "POST", headers: { "content-type": "application/json" }, body: INITIALIZE, ...more });
  const signIn = async (how: "copy" | "app" = "copy", account = "m1", more: Record<string, unknown> = {}) => {
    const started = await route("sign-in", { account, url: p.server, app: how === "app", ...more });
    assert.equal(started.status, 200, started.text);
    const back = await visit(started.json.authorize, authority.cert);
    const finished = await route("sign-in/finish", { text: how === "copy" ? copyCode(back) : appAddress(back) });
    return { started, back, finished };
  };
  return { ...h, p, phone, laptop, route, ask, signIn, ca: authority.cert, tick: (ms: number) => (clock += ms) };
}

test("discovery by the server's metadata, the client metadata document, the code copied by hand: the token goes on the engine's request and nowhere else", async (t) => {
  const h = await withProvider(t, { document: true, registration: true });
  assert.deepEqual((await h.route("discover", { url: `${h.p.server}?token=abc` })).json, { code: "mcp address secret" });
  assert.equal(h.p.seen.length, 0, "an address with a key in it is never sent to");
  assert.deepEqual((await h.route("discover", { url: h.p.server })).json, { url: h.p.server, issuer: h.p.issuer, client: "document", scopes: ["read", "offline_access"] });
  assert.deepEqual(await h.ask(), { status: 401, headers: {}, body: "", keyed: false }, "before the sign-in the server refuses");

  const started = await h.route("sign-in", { account: "m1", url: h.p.server });
  assert.equal(started.status, 200, started.text);
  const authorize = new URL(started.json.authorize);
  assert.equal(authorize.origin + authorize.pathname, `${h.p.issuer}/authorize`);
  const q = Object.fromEntries(authorize.searchParams);
  assert.equal(q.client_id, CLIENT_DOCUMENT);
  assert.equal(q.redirect_uri, RETURN_ADDRESS);
  assert.equal(q.response_type, "code");
  assert.equal(q.code_challenge_method, "S256");
  assert.match(q.code_challenge!, /^[\w-]{43}$/);
  assert.equal(q.resource, h.p.server);
  assert.equal(q.scope, "read offline_access");
  assert.match(q.state!, /^w/, "not started in an app");
  assert.equal(q.access_type, undefined, "no provider's own parameters unless a package names them");
  assert.deepEqual(h.p.registered, [], "the document, not a registration");

  const back = await visit(started.json.authorize, h.ca);
  assert.equal(back.origin + back.pathname, RETURN_ADDRESS);
  const code = copyCode(back);
  assert.equal((await h.route("sign-in/finish", { text: code }, h.laptop)).json.code, "mcp sign-in unknown", "another device's sign-in");
  const finished = await h.route("sign-in/finish", { text: code });
  assert.equal(finished.status, 200, finished.text);
  assert.deepEqual({ ...finished.json, savedAt: undefined, signIn: { ...finished.json.signIn, signedInAt: undefined } }, {
    account: "m1", url: h.p.server, key: false, home: false, savedAt: undefined,
    signIn: { issuer: h.p.issuer, client: "document", signedIn: true, signedInAt: undefined },
  });
  assert.equal((await h.route("sign-in/finish", { text: code })).json.code, "mcp sign-in unknown", "a code is taken once");

  const answer = await h.ask();
  assert.equal(answer.status, 200);
  assert.equal(answer.keyed, true);
  const [token] = [...h.p.access];
  assert.equal(h.p.seen.at(-1)!.headers.authorization, `Bearer ${token}`);
  assert.equal((await h.ask("m2")).keyed, false, "another server gets nothing");
  assert.equal((await h.ask("m1", `${h.p.server}-other`)).keyed, false, "another address gets nothing");

  const list = (await h.route("list")).json;
  assert.equal(list.servers[0].signIn.signedIn, true);
  assert.deepEqual(list.clients, []);
  for (const secret of [token!, [...h.p.refresh][0]!, back.searchParams.get("code")!]) {
    assert.deepEqual(holding(h.dir, secret).map((f) => path.relative(h.home, f)), secret.startsWith("code-") ? [] : ["mcp.json"], "only the file holds a token; the code nowhere");
  }
  assert.ok(h.log().includes(`The MCP server m1 was signed in to at ${h.p.issuer} from the device ${h.phone.device}.`));
});

test("a registered client, the code by the app's address; refreshed before it ends and after a 401; a revoked grant asks to sign in again; sign out revokes", async (t) => {
  const h = await withProvider(t, { registration: true, expiresIn: 3600 });
  const { started, finished } = await h.signIn("app");
  assert.match(new URL(started.json.authorize).searchParams.get("state")!, /^a/, "started in an app: the return page opens it");
  assert.equal(new URL(started.json.authorize).searchParams.get("client_id"), "registered-1");
  assert.deepEqual(h.p.registered, [RETURN_ADDRESS]);
  assert.equal(finished.status, 200, finished.text);
  assert.equal(finished.json.signIn.client, "registered");

  const first = [...h.p.access][0]!;
  h.tick(3600_000 - 30_000);
  assert.equal((await h.ask()).status, 200);
  assert.notEqual(h.p.seen.at(-1)!.headers.authorization, `Bearer ${first}`);
  assert.equal(h.p.seen.filter((s) => s.path === "/token" && s.body.includes("grant_type=refresh_token")).length, 1);

  h.p.endAccess();
  const before = h.p.seen.length;
  assert.equal((await h.ask()).status, 200);
  assert.deepEqual(h.p.seen.slice(before).map((s) => `${s.on} ${s.path}`), ["mcp.example /mcp", "as.example /token", "mcp.example /mcp"]);

  h.p.endAccess();
  const both = await Promise.all([h.ask(), h.ask()]);
  assert.deepEqual(both.map((a) => a.status), [200, 200]);

  h.p.revokeAll();
  assert.deepEqual(await h.ask(), { error: "Sign in to this server with its provider again.", code: "mcp needs sign-in" });
  const sent = h.p.seen.length;
  assert.equal((await h.ask()).code, "mcp needs sign-in");
  assert.equal(h.p.seen.length, sent, "an ended sign-in sends nothing");
  assert.equal((await h.route("list")).json.servers[0].signIn.signedIn, false);
  assert.ok(h.log().includes("The sign-in to the MCP server m1 ended: its provider no longer takes it."));

  assert.equal((await h.signIn()).finished.status, 200);
  assert.equal(h.p.registered.length, 1, "registered once per issuer");
  const refreshToken = [...h.p.refresh].at(-1)!;
  const out = await h.route("sign-out", { account: "m1" });
  assert.equal(out.status, 200, out.text);
  assert.equal(out.json.revoked, true);
  assert.equal(out.json.signIn, undefined);
  assert.equal(h.p.revoked[0], refreshToken, "the refresh token first");
  assert.deepEqual(await h.ask(), { status: 401, headers: {}, body: "", keyed: false });
  assert.equal((await h.route("sign-out", { account: "m1" })).json.code, "mcp needs sign-in");
  assert.deepEqual(holding(h.dir, refreshToken), []);
});

test("a provider that takes only its own apps: the person's client, one per issuer (a trailing slash aside), with its secret; never shown again", async (t) => {
  const own = { id: "my-client.apps.example", secret: `secret-${b64url(randomBytes(9))}` };
  const h = await withProvider(t, { slash: true, own });
  const refused = await h.route("sign-in", { account: "m1", url: h.p.server });
  assert.equal(refused.status, 422);
  assert.deepEqual(refused.json, { code: "mcp sign-in needs client", issuer: h.p.issuer });
  assert.equal((await h.route("discover", { url: h.p.server })).json.client, "needed");

  for (const bad of [{ issuer: "http://as.example", clientId: "x" }, { issuer: h.p.issuer, clientId: "two words" }, { issuer: h.p.issuer, clientId: "x", clientSecret: "" }].map((b) => ({ account: "m1", ...b }))) {
    assert.equal((await h.route("client", bad)).status, 422, JSON.stringify(bad));
  }
  assert.equal((await h.route("client", { issuer: h.p.issuer, clientId: own.id })).status, 400, "a client is given for a server");
  assert.equal((await h.route("client", { account: "m9", issuer: h.p.issuer, clientId: own.id })).json.code, "no such account");
  const kept = await h.route("client", { account: "m1", issuer: `${h.p.issuer}/`, clientId: own.id, clientSecret: own.secret });
  assert.deepEqual({ ...kept.json, savedAt: undefined }, { issuer: h.p.issuer, clientId: own.id, secret: true, servers: ["m1"], savedAt: undefined });
  const { started, finished } = await h.signIn();
  assert.equal(new URL(started.json.authorize).searchParams.get("client_id"), own.id);
  assert.equal(finished.status, 200, finished.text);
  assert.equal(finished.json.signIn.client, "own");
  assert.equal((await h.ask()).status, 200);
  assert.deepEqual((await h.route("discover", { url: h.p.server, account: "m2" })).json, { url: h.p.server, issuer: h.p.issuer, client: "own elsewhere", scopes: ["read", "offline_access"], servers: ["m1"] });
  assert.equal((await h.route("discover", { url: h.p.server, account: "m1" })).json.client, "own");
  const unasked = await h.route("sign-in", { account: "m2", url: h.p.server });
  assert.deepEqual([unasked.status, unasked.json], [409, { code: "mcp client of another server", issuer: h.p.issuer }]);
  assert.equal((await h.route("sign-in", { account: "m2", url: h.p.server, shareClient: "yes" })).status, 422);
  const shared = await h.route("sign-in", { account: "m2", url: h.p.server, shareClient: true });
  assert.equal(new URL(shared.json.authorize).searchParams.get("client_id"), own.id);
  assert.equal((await h.signIn("copy", "m2")).finished.status, 200, "asked once: from then on it is this server's too");
  assert.equal((await h.route("discover", { url: h.p.server, account: "m2" })).json.client, "own");
  const list = (await h.route("list")).json;
  assert.deepEqual(list.clients.map((c: { issuer: string; secret: boolean; servers: string[] }) => [c.issuer, c.secret, c.servers]), [[h.p.issuer, true, ["m1", "m2"]]]);
  assert.ok(!JSON.stringify(list).includes(own.secret));
  assert.deepEqual(holding(h.dir, own.secret).map((f) => path.relative(h.home, f)), ["mcp.json"]);
  assert.deepEqual((await h.route("client", { account: "m2", issuer: h.p.issuer, clientId: "other.apps.example" })).json.servers, ["m2"]);
  assert.equal((await h.route("client/remove", { issuer: h.p.issuer })).status, 200);
  assert.equal((await h.route("client/remove", { issuer: h.p.issuer })).json.code, "no mcp client kept");
});

test("the older rule: a server without metadata of its own is its own authorization server", async (t) => {
  const h = await withProvider(t, { legacy: true, registration: true });
  assert.equal((await h.route("discover", { url: h.p.server })).json.issuer, h.p.issuer);
  const { finished } = await h.signIn();
  assert.equal(finished.status, 200, finished.text);
  assert.equal((await h.ask()).keyed, true);
});

test("what does not finish a sign-in: not a code, a cancelled sign-in, another provider's answer, an old code; a provider without S256", async (t) => {
  const h = await withProvider(t, { document: true });
  assert.equal((await h.route("sign-in/finish", { text: "hello" })).json.code, "mcp sign-in code invalid");
  assert.equal((await h.route("sign-in/finish", { text: `${COPY_PREFIX}!!!` })).json.code, "mcp sign-in code invalid");
  const start = async () => (await h.route("sign-in", { account: "m1", url: h.p.server })).json.authorize as string;

  const cancelled = new URL(RETURN_ADDRESS);
  cancelled.searchParams.set("error", "access_denied");
  cancelled.searchParams.set("state", new URL(await start()).searchParams.get("state")!);
  assert.deepEqual((await h.route("sign-in/finish", { text: cancelled.href })).json, { code: "mcp sign-in refused", error: "access_denied" });

  const back = await visit(await start(), h.ca);
  back.searchParams.set("iss", "https://elsewhere.example");
  assert.deepEqual((await h.route("sign-in/finish", { text: appAddress(back) })).json, { code: "mcp sign-in refused" }, "RFC 9207");

  const late = await visit(await start(), h.ca);
  h.tick(16 * 60_000);
  assert.equal((await h.route("sign-in/finish", { text: copyCode(late) })).json.code, "mcp sign-in unknown", "older than 15 minutes");
  assert.equal((await h.route("sign-in", { account: "m9", url: h.p.server })).json.code, "no such account");
  assert.equal((await h.route("discover", { url: "https://self.example/mcp" })).json.code, "mcp this machine");
  assert.equal((await h.route("list")).json.servers.length, 0, "nothing kept");

  const t2 = await withProvider(t, { noS256: true, document: true });
  assert.equal((await t2.route("discover", { url: t2.p.server })).json.code, "mcp sign-in unsupported");
});

test("a key set ends a sign-in; the same address keeps it; another address drops it", async (t) => {
  const h = await withProvider(t, { document: true });
  await h.signIn();
  assert.ok((await h.route("set", { account: "m1", url: h.p.server, home: false })).json.signIn, "the same address keeps the sign-in");
  assert.equal((await h.route("set", { account: "m1", url: h.p.server, key: "a-key" })).json.signIn, undefined, "a key ends it");
  await h.signIn();
  assert.equal((await h.route("set", { account: "m1", url: `${h.p.server}2` })).json.signIn, undefined, "another address drops it");
});

test("the sign-in address and the return: a provider's own parameters only as given; the copy code and the app's address read alike", () => {
  const found = { issuer: "https://id.example", resource: "https://mcp.example/mcp", authorize: "https://id.example/authorize", token: "", document: false, iss: true, scopes: [], secretBy: "post" as const, openid: true };
  const plain = new URL(authorizeAddress(found, { clientId: "c", state: "wS", challenge: "x" }));
  assert.equal(plain.searchParams.get("access_type"), null, "nothing for any provider by its name");
  assert.equal(plain.searchParams.get("scope"), null, "no empty scope");
  const given = new URL(authorizeAddress(found, { clientId: "c", state: "wS", challenge: "x", more: { access_type: "offline", prompt: "consent" } }));
  assert.deepEqual([given.searchParams.get("access_type"), given.searchParams.get("prompt"), given.searchParams.get("client_id")], ["offline", "consent", "c"]);
  const back = new URL(`${RETURN_ADDRESS}?code=c%2B1&state=wS&iss=https%3A%2F%2Fas.example`);
  const read = { code: "c+1", state: "wS", iss: "https://as.example" };
  assert.deepEqual(parseReturned(copyCode(back)), read);
  assert.deepEqual(parseReturned(appAddress(back)), read);
  assert.deepEqual(parseReturned(back.href), read);
  assert.equal(parseReturned(`${RETURN_ADDRESS}?state=wS`), undefined, "neither a code nor an error");
});

test("a provider whose tokens last a minute or less: refreshed once per request, not over and over (M1b review)", async (t) => {
  const h = await withProvider(t, { document: true, expiresIn: 30 });
  await h.signIn();
  assert.equal((await h.ask()).status, 200);
  assert.equal(h.p.seen.filter((s) => s.path === "/token" && s.body.includes("grant_type=refresh_token")).length, 1);
});

test("a key set, or the server removed, while a sign-in is open ends that sign-in: finished later it undoes nothing (M1b review)", async (t) => {
  const h = await withProvider(t, { document: true });
  const started = await h.route("sign-in", { account: "m1", url: h.p.server });
  const back = await visit(started.json.authorize, h.ca);
  await h.route("set", { account: "m1", url: h.p.server, key: "a-key" });
  assert.equal((await h.route("sign-in/finish", { text: copyCode(back) })).json.code, "mcp sign-in unknown");
  assert.equal((await h.route("list")).json.servers[0].key, true, "the key stays");

  const one = await visit((await h.route("sign-in", { account: "m1", url: h.p.server })).json.authorize, h.ca);
  const two = await visit((await h.route("sign-in", { account: "m1", url: h.p.server })).json.authorize, h.ca);
  assert.equal((await h.route("sign-in/finish", { text: copyCode(two) })).status, 200);
  assert.equal((await h.route("sign-in/finish", { text: copyCode(one) })).json.code, "mcp sign-in unknown");
  const first = await h.route("sign-in", { account: "m2", url: h.p.server });
  const firstBack = await visit(first.json.authorize, h.ca);
  assert.deepEqual(await engineAsks(h.home, { ask: "forget", account: "m2" }), { forgotten: false });
  assert.equal((await h.route("sign-in/finish", { text: copyCode(firstBack) })).json.code, "mcp sign-in unknown");
  assert.deepEqual((await h.route("list")).json.servers.map((x: { account: string }) => x.account), ["m1"]);
});

test("discovery stays on the server's own origin and its own path: a path of //elsewhere, a sibling path (M1b review)", async () => {
  const asked: string[] = [];
  const answers: Record<string, unknown> = {
    "https://mcp.example/.well-known/oauth-protected-resource/mcp2": { resource: "https://mcp.example/mcp", authorization_servers: ["https://as.example//evil.example"] },
    "https://mcp.example/.well-known/oauth-protected-resource": { resource: "https://mcp.example/mcp", authorization_servers: ["https://as.example//evil.example"] },
    "https://mcp.example/.well-known/oauth-authorization-server": { issuer: "https://mcp.example", authorization_endpoint: "https://mcp.example/a", token_endpoint: "https://mcp.example/t", code_challenge_methods_supported: ["S256"] },
  };
  const fetch: Fetch = async (url) => (asked.push(url.href), url.href in answers ? { status: 200, body: JSON.stringify(answers[url.href]) } : { status: 404, body: "" });
  const found = await discover(fetch, new URL("https://mcp.example/mcp2"));
  assert.equal(found.issuer, "https://mcp.example", "metadata for /mcp is not /mcp2's: the older rule");
  assert.equal(found.resource, "https://mcp.example/mcp2");
  answers["https://mcp.example/.well-known/oauth-protected-resource/mcp"] = answers["https://mcp.example/.well-known/oauth-protected-resource"];
  asked.length = 0;
  await assert.rejects(discover(fetch, new URL("https://mcp.example/mcp")), /no metadata of its authorization server/);
  assert.ok(asked.every((a) => a.startsWith("https://mcp.example/") || a.startsWith("https://as.example/")), asked.join(" "));
  assert.ok(asked.includes("https://as.example//evil.example/.well-known/openid-configuration"), "the issuer's path stays a path");
  answers["https://mcp.example/.well-known/oauth-protected-resource/mcp"] = { resource: "https://mcp.example/mcp?tenant=a", authorization_servers: ["https://as.example"] };
  answers["https://mcp.example/.well-known/oauth-protected-resource"] = {};
  assert.equal((await discover(fetch, new URL("https://mcp.example/mcp?tenant=b"))).issuer, "https://mcp.example", "another tenant's metadata is not taken");
});

test("the address a person signs in at is held to the host's own rules: https on the internet, never this machine (Neon, review of M1b)", async (t) => {
  let at = (issuer: string) => issuer.replace("https:", "http:") + "/authorize";
  const h = await withProvider(t, { document: true, authorizeAt: (issuer) => at(issuer) });
  assert.deepEqual((await h.route("sign-in", { account: "m1", url: h.p.server })).json, { code: "mcp not https" });
  at = () => "https://self.example/authorize";
  assert.deepEqual((await h.route("sign-in", { account: "m1", url: h.p.server })).json, { code: "mcp this machine" });
  at = (issuer) => `${issuer}/authorize`;
  assert.equal((await h.route("sign-in", { account: "m1", url: h.p.server })).status, 200);
});

test("discovery by the address a server names in its 401, with the same checks; well-known stays the fallback (owner, 7 December 2026)", async (t) => {
  const h = await withProvider(t, { document: true, announce: "/meta/for-mcp" });
  const found = await h.route("discover", { url: h.p.server });
  assert.equal(found.status, 200, found.text);
  assert.deepEqual([found.json.issuer, found.json.client], [h.p.issuer, "document"]);
  const start = h.p.seen.find((r) => r.on === "mcp.example" && r.method === "POST" && r.path === "/mcp")!;
  assert.equal(start.headers.authorization, undefined, "the MCP start goes without a token");
  assert.ok(h.p.seen.some((r) => r.path === "/meta/for-mcp"), "the named address was read");
  const { finished } = await h.signIn();
  assert.equal(finished.status, 200, finished.text);
  assert.equal((await h.ask()).status, 200);
});

test("a 401's metadata address over plain http is held to the host's rules: not read", async (t) => {
  const h = await withProvider(t, { document: true, announce: "http://mcp.example/meta" });
  const found = await h.route("discover", { url: h.p.server });
  assert.deepEqual([found.status, found.json.code], [502, "mcp not https"]);
});

test("the 401's address comes first; one whose metadata is for another server is passed over for the well-known one", async () => {
  const asked: string[] = [];
  const answers: Record<string, unknown> = {
    "https://meta.example/mcp": { resource: "https://mcp.example/mcp", authorization_servers: ["https://as.example"] },
    "https://meta.example/other": { resource: "https://other.example/mcp", authorization_servers: ["https://evil.example"] },
    "https://mcp.example/.well-known/oauth-protected-resource/mcp": { resource: "https://mcp.example/mcp", authorization_servers: ["https://as2.example"] },
    "https://as.example/.well-known/oauth-authorization-server": { issuer: "https://as.example", authorization_endpoint: "https://as.example/a", token_endpoint: "https://as.example/t", code_challenge_methods_supported: ["S256"] },
    "https://as2.example/.well-known/oauth-authorization-server": { issuer: "https://as2.example", authorization_endpoint: "https://as2.example/a", token_endpoint: "https://as2.example/t", code_challenge_methods_supported: ["S256"] },
  };
  let header = 'Bearer realm="mcp", resource_metadata="https://meta.example/mcp"';
  const fetch: Fetch = async (url, init) => {
    asked.push(`${init.method} ${url.href}`);
    if (init.method === "POST") return { status: 401, body: "", headers: { "www-authenticate": header } };
    return url.href in answers ? { status: 200, body: JSON.stringify(answers[url.href]) } : { status: 404, body: "" };
  };
  assert.equal((await discover(fetch, new URL("https://mcp.example/mcp"))).issuer, "https://as.example");
  assert.deepEqual(asked.slice(0, 2), ["POST https://mcp.example/mcp", "GET https://meta.example/mcp"]);
  header = "Bearer resource_metadata=https://meta.example/other, error=invalid_token";
  assert.equal((await discover(fetch, new URL("https://mcp.example/mcp"))).issuer, "https://as2.example", "another server's metadata is not taken");
  header = 'Bearer error="invalid_token"';
  assert.equal((await discover(fetch, new URL("https://mcp.example/mcp"))).issuer, "https://as2.example", "none named: well-known");
  assert.equal(namedMetadata('Bearer resource_metadata="https://u:p@meta.example/x"'), undefined);
  assert.equal(namedMetadata('Bearer resource_metadata="ftp://meta.example/x"'), undefined);
  assert.equal(namedMetadata("Bearer xresource_metadata=https://meta.example/x"), undefined);
  assert.equal(namedMetadata('Bearer error="x",resource_metadata="https://meta.example/x"'), "https://meta.example/x");
});

const MAIL = "Ann.Example@Mail.example";
const claims = (o: { issuer: string; client: string }, more: Record<string, unknown> = {}) =>
  ({ iss: o.issuer, aud: o.client, azp: o.client, sub: "1", email: MAIL, email_verified: true, exp: Math.floor(Date.now() / 1000) + 3600, ...more });
const OWN = { id: "own-client.apps.example", secret: `secret-${b64url(randomBytes(9))}` };

async function withAccountProvider(t: test.TestContext, idToken: ProviderOptions["idToken"] = (o) => claims(o)) {
  const h = await withProvider(t, { own: OWN, idToken });
  assert.equal((await h.route("client", { account: "m1", issuer: h.p.issuer, clientId: OWN.id, clientSecret: OWN.secret })).status, 200);
  return h;
}

test("a sign-in for an account asks openid and email beside the server's scopes, keeps the verified email lowercased and shows it; its calls carry it (two-roads, owner, 10 December 2026)", async (t) => {
  const h = await withAccountProvider(t);
  const { started, finished } = await h.signIn("copy", "m1", { claim: "email", name: "ann.example@mail.EXAMPLE" });
  assert.equal(new URL(started.json.authorize).searchParams.get("scope"), "read offline_access openid email");
  assert.equal(finished.status, 200, finished.text);
  assert.equal(finished.json.signIn.email, MAIL.toLowerCase());
  assert.equal((await h.route("list")).json.servers[0].signIn.email, MAIL.toLowerCase());
  assert.ok(h.log().includes(`The MCP server m1 was signed in to at ${h.p.issuer} from the device ${h.phone.device}, with the account's email checked.`));
  assert.ok(!h.log().toLowerCase().includes(MAIL.toLowerCase()), "no email in the log");

  const named = await h.ask("m1", h.p.server, { claim: "email", name: MAIL });
  assert.deepEqual([named.status, named.keyed, named.email], [200, true, MAIL.toLowerCase()]);
  const unnamed = await h.ask("m1", h.p.server, { claim: "email" });
  assert.deepEqual([unnamed.status, unnamed.email], [200, MAIL.toLowerCase()], "an unnamed account learns its name");
  assert.equal((await h.ask()).email, undefined, "a call without claim is as before");

  const sent = h.p.seen.length;
  assert.deepEqual(await h.ask("m1", h.p.server, { claim: "email", name: "bob@mail.example" }), { error: "This server is signed in to with another account than this one. Add it as a new account.", code: "mcp other account" });
  assert.equal((await h.ask("m1", h.p.server, { claim: "phone" })).code, "mcp request refused");
  assert.equal(h.p.seen.length, sent, "refused unsent");
  assert.ok(!h.log().toLowerCase().includes("bob@"), "no email in the log");
});

test("a sign-in of another account, or without a verified email, keeps nothing and gives the tokens back (two-roads)", async (t) => {
  let id: ProviderOptions["idToken"] = (o) => claims(o);
  const h = await withAccountProvider(t, (o) => id!(o));
  assert.equal((await h.signIn("copy", "m1", { claim: "email" })).finished.status, 200);
  const file = readFileSync(path.join(h.home, "mcp.json"), "utf8");

  const other = (await h.signIn("copy", "m1", { claim: "email", name: "bob@mail.example" })).finished;
  assert.deepEqual([other.status, other.json], [422, { code: "mcp other account" }]);
  assert.equal(readFileSync(path.join(h.home, "mcp.json"), "utf8"), file, "the earlier sign-in stays as it was");
  assert.equal(h.p.revoked.length, 2, "both new tokens given back");
  assert.ok(h.log().includes("A sign-in to the MCP server m1 was refused: it is of another account than the account's email says."));

  const iat = Math.floor(Date.now() / 1000);
  for (const bad of [
    { email_verified: false }, { email_verified: "true" }, { email: undefined }, { email: "" }, { exp: iat - 10 },
    { iss: "https://elsewhere.example" }, { iss: h.p.issuer.replace("https://", "") }, { iss: `${h.p.issuer}/` }, { aud: "another-client" }, { aud: [OWN.id, "x"], azp: undefined }, { azp: "another-client" },
  ]) {
    id = (o) => claims(o, bad);
    const refused = (await h.signIn("copy", "m1", { claim: "email" })).finished;
    assert.deepEqual([refused.status, refused.json], [422, { code: "mcp sign-in refused" }], JSON.stringify(bad));
  }
  id = () => undefined;
  assert.deepEqual((await h.signIn("copy", "m1", { claim: "email" })).finished.json, { code: "mcp sign-in refused" }, "no ID token");
  assert.equal(readFileSync(path.join(h.home, "mcp.json"), "utf8"), file, "nothing kept");
  assert.ok(h.log().includes("A sign-in to the MCP server m1 was refused: its provider named no verified email for the account."));

  id = (o) => claims(o, { aud: [OWN.id, "x"] });
  assert.equal((await h.signIn("copy", "m1", { claim: "email" })).finished.status, 200, "an aud array with azp");
  assert.equal((await h.route("sign-in", { account: "m1", url: h.p.server, claim: "phone" })).status, 422);
});

test("a call for an account goes only with this account's own sign-in for that address: no key, no sign-in without an email, no other address (two-roads)", async (t) => {
  const h = await withAccountProvider(t);
  const unsent = async (account = "m1", at = h.p.server) => {
    const before = h.p.seen.length;
    const answer = await h.ask(account, at, { claim: "email" });
    assert.equal(h.p.seen.length, before, "refused unsent");
    return answer.code;
  };
  assert.equal(await unsent(), "mcp needs sign-in", "nothing kept");
  await h.route("set", { account: "m1", url: h.p.server, key: "a-key" });
  assert.equal(await unsent(), "mcp needs sign-in", "a key is never used for an account");
  const plain = await h.signIn();
  assert.equal(new URL(plain.started.json.authorize).searchParams.get("scope"), "read offline_access", "a sign-in without claim is as before");
  assert.equal(plain.finished.json.signIn.email, undefined);
  assert.equal(await unsent(), "mcp needs sign-in", "a sign-in without an email");
  assert.equal((await h.signIn("copy", "m1", { claim: "email" })).finished.status, 200);
  assert.equal(await unsent("m1", `${h.p.server}-other`), "mcp needs sign-in", "another address");
  assert.equal(await unsent("m2"), "mcp needs sign-in", "another account");
  await h.route("sign-out", { account: "m1" });
  assert.equal(await unsent(), "mcp needs sign-in", "signed out");
});

test("a sign-in for an account needs a token endpoint over https (two-roads)", async (t) => {
  const h = await withProvider(t, { document: true, tokenAt: (issuer) => `${issuer.replace("https:", "http:")}/token` });
  assert.deepEqual((await h.route("sign-in", { account: "m1", url: h.p.server, claim: "email" })).json, { code: "mcp sign-in refused" });
  assert.equal((await h.route("sign-in", { account: "m1", url: h.p.server })).status, 200, "without claim as before");
});

test("a sign-in for an account asks the package's scopes instead of the server's, with openid and email (two-roads)", async (t) => {
  const h = await withAccountProvider(t);
  const scopes = ["https://api.example/auth/mail.read", "https://api.example/auth/mail.compose"];
  const { started, finished } = await h.signIn("copy", "m1", { claim: "email", scopes });
  assert.equal(new URL(started.json.authorize).searchParams.get("scope"), [...scopes, "openid", "email"].join(" "));
  assert.equal(finished.status, 200, finished.text);
  for (const bad of [[], "read", ["two words"], [""], ["x".repeat(201)], Array.from({ length: 21 }, (_, i) => `s${i}`), [1]]) {
    assert.equal((await h.route("sign-in", { account: "m1", url: h.p.server, claim: "email", scopes: bad })).status, bad.length === 0 && Array.isArray(bad) ? 200 : 422, JSON.stringify(bad));
  }
  assert.equal((await h.route("sign-in", { account: "m1", url: h.p.server, scopes })).status, 422, "only for an account's sign-in");
});

test("a paused answer to a call for an account carries the account's email, read on too (two-roads)", async (t) => {
  const h = await withProvider(t, { own: OWN, idToken: (o) => claims(o), elicit: true });
  await h.route("client", { account: "m1", issuer: h.p.issuer, clientId: OWN.id, clientSecret: OWN.secret });
  await h.signIn("copy", "m1", { claim: "email" });
  const call = JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "send" } });
  const first = await engineAsks(h.home, { ask: "mcp", account: "m1", url: h.p.server, method: "POST", headers: {}, body: call, claim: "email" });
  assert.deepEqual([first.status, typeof first.paused, first.email], [200, "string", MAIL.toLowerCase()]);
  const answered = await engineAsks(h.home, { ask: "mcp", account: "m1", url: h.p.server, method: "POST", headers: {}, body: JSON.stringify({ jsonrpc: "2.0", id: "e1", result: { action: "accept" } }), claim: "email" });
  assert.equal(answered.status, 202);
  const done = await engineAsks(h.home, { ask: "mcp more", account: "m1", handle: first.paused });
  assert.deepEqual([done.status, done.paused, done.email], [200, undefined, MAIL.toLowerCase()]);
  assert.match(done.body, /"sent":true/);
});

test("a provider's own parameters on the authorization request, as the client gives them, with or without claim; never one the home sets (two-roads)", async (t) => {
  const h = await withAccountProvider(t);
  const more = { access_type: "offline", prompt: "consent" };
  for (const claim of [{}, { claim: "email" }]) {
    const started = await h.route("sign-in", { account: "m1", url: h.p.server, authorize: more, ...claim });
    assert.equal(started.status, 200, started.text);
    const q = new URL(started.json.authorize).searchParams;
    assert.deepEqual([q.get("access_type"), q.get("prompt"), q.get("client_id")], ["offline", "consent", OWN.id]);
  }
  const many = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`p${i}`, "x"]));
  for (const bad of [{ state: "x" }, { redirect_uri: "https://evil.example" }, { nonce: "n" }, { Prompt: "x" }, { "1x": "x" }, { p: "x".repeat(201) }, { p: 1 }, many, ["p"], "p=x"]) {
    assert.equal((await h.route("sign-in", { account: "m1", url: h.p.server, authorize: bad })).status, 422, JSON.stringify(bad));
  }
});

test("a claim sign-in at a provider that does not speak OpenID Connect is refused before anything is asked (two-roads)", async (t) => {
  const h = await withProvider(t, { document: true, noOpenid: true });
  const refused = await h.route("sign-in", { account: "m1", url: h.p.server, claim: "email" });
  assert.deepEqual([refused.status, refused.json], [422, { code: "mcp sign-in refused" }]);
  assert.ok(!h.p.seen.some((s) => s.path.startsWith("/authorize") || s.path === "/token"), "nothing asked");
  assert.equal((await h.route("sign-in", { account: "m1", url: h.p.server })).status, 200, "without claim as before");
});

test("OIDC discovery when RFC 8414 metadata omits scopes_supported: OIDC fields, openid-configuration for the exact same issuer, and claim sign-in", async (t) => {
  const baseAs = (issuer: string, more: Record<string, unknown> = {}) => ({
    issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`,
    response_types_supported: ["code"], code_challenge_methods_supported: ["S256"], ...more,
  });
  const discoverWith = async (answers: Record<string, unknown>, server = "https://mcp.example/mcp") => {
    const asked: string[] = [];
    const fetch: Fetch = async (url, init) => {
      asked.push(`${init.method} ${url.href}`);
      if (init.method === "POST") return { status: 401, body: "" };
      return url.href in answers ? { status: 200, body: JSON.stringify(answers[url.href]) } : { status: 404, body: "" };
    };
    return { found: await discover(fetch, new URL(server)), asked };
  };

  const byFields = await discoverWith({
    "https://mcp.example/.well-known/oauth-protected-resource/mcp": { resource: "https://mcp.example/mcp", authorization_servers: ["https://id.example/"] },
    "https://id.example/.well-known/oauth-authorization-server": baseAs("https://id.example", {
      jwks_uri: "https://id.example/jwks", subject_types_supported: ["public"], id_token_signing_alg_values_supported: ["RS256"],
    }),
  });
  assert.equal(byFields.found.openid, true, "OIDC required fields in RFC 8414 metadata without scopes_supported");
  assert.ok(!byFields.asked.some((a) => a.includes("openid-configuration")), "no extra fetch when metadata already shows OIDC");

  const byOidc = await discoverWith({
    "https://mcp.example/.well-known/oauth-protected-resource/mcp": { resource: "https://mcp.example/mcp", authorization_servers: ["https://id.example/"] },
    "https://id.example/.well-known/oauth-authorization-server": baseAs("https://id.example"),
    "https://id.example/.well-known/openid-configuration": baseAs("https://id.example", {
      jwks_uri: "https://id.example/jwks", subject_types_supported: ["public"], id_token_signing_alg_values_supported: ["RS256"],
    }),
  });
  assert.equal(byOidc.found.openid, true, "openid-configuration answers for the exact same issuer");

  const byPath = await discoverWith({
    "https://mcp.example/.well-known/oauth-protected-resource/mcp": { resource: "https://mcp.example/mcp", authorization_servers: ["https://id.example/tenant"] },
    "https://id.example/.well-known/oauth-authorization-server/tenant": baseAs("https://id.example/tenant"),
    "https://id.example/tenant/.well-known/openid-configuration": baseAs("https://id.example/tenant"),
  });
  assert.equal(byPath.found.openid, true, "path-bearing issuer via appended openid-configuration");

  for (const wrongIssuer of ["https://other.example", "https://id.example/"]) {
    const mismatch = await discoverWith({
      "https://mcp.example/.well-known/oauth-protected-resource/mcp": { resource: "https://mcp.example/mcp", authorization_servers: ["https://id.example"] },
      "https://id.example/.well-known/oauth-authorization-server": baseAs("https://id.example"),
      "https://id.example/.well-known/openid-configuration": baseAs(wrongIssuer),
    });
    assert.equal(mismatch.found.openid, false, wrongIssuer);
  }

  for (const badAlgs of [[], [""]]) {
    const plain = await discoverWith({
      "https://mcp.example/.well-known/oauth-protected-resource/mcp": { resource: "https://mcp.example/mcp", authorization_servers: ["https://id.example"] },
      "https://id.example/.well-known/oauth-authorization-server": baseAs("https://id.example", { id_token_signing_alg_values_supported: badAlgs }),
    });
    assert.equal(plain.found.openid, false, JSON.stringify(badAlgs));
  }

  const throwingAnswers: Record<string, unknown> = {
    "https://mcp.example/.well-known/oauth-protected-resource/mcp": { resource: "https://mcp.example/mcp", authorization_servers: ["https://id.example"] },
    "https://id.example/.well-known/oauth-authorization-server": baseAs("https://id.example"),
  };
  const resilient = await discover(async (url, init) => {
    if (init.method === "POST") return { status: 401, body: "" };
    if (url.pathname.includes("openid-configuration")) throw new Error("connection reset");
    return url.href in throwingAnswers ? { status: 200, body: JSON.stringify(throwingAnswers[url.href]) } : { status: 404, body: "" };
  }, new URL("https://mcp.example/mcp"));
  assert.equal(resilient.issuer, "https://id.example");
  assert.equal(resilient.openid, false, "failed supplementary openid-configuration probe keeps plain OAuth discovery working");

  const h = await withProvider(t, { own: OWN, slash: true, oidcSeparate: true, idToken: (o) => claims(o) });
  assert.equal((await h.route("client", { account: "m1", issuer: h.p.issuer, clientId: OWN.id, clientSecret: OWN.secret })).status, 200);
  const { finished } = await h.signIn("copy", "m1", { claim: "email", name: MAIL });
  assert.equal(finished.status, 200, finished.text);
  assert.equal(finished.json.signIn.email, MAIL.toLowerCase());
});

test("remove, forget and keepOnly delete locally first and fire-and-forget revoke when the grant is active; ended grants are not revoked", async (t) => {
  const h = await withProvider(t, { own: OWN });
  await h.route("client", { account: "m1", issuer: h.p.issuer, clientId: OWN.id, clientSecret: OWN.secret });

  assert.equal((await h.signIn("copy", "m1")).finished.status, 200);
  const removed = await h.route("remove", { account: "m1" });
  assert.equal(removed.status, 200);
  assert.deepEqual((await h.route("list")).json.servers, [], "deleted locally at once");
  await until(async () => h.p.revoked.length === 2);
  assert.equal(h.p.revoked.length, 2, "remove revoked both tokens");

  h.p.revoked.length = 0;
  assert.equal((await h.signIn("copy", "m1")).finished.status, 200);
  const forgotten = await engineAsks(h.home, { ask: "forget", account: "m1" });
  assert.deepEqual(forgotten, { forgotten: true });
  assert.deepEqual((await h.route("list")).json.servers, []);
  await until(async () => h.p.revoked.length === 2);
  assert.equal(h.p.revoked.length, 2, "forget revoked both tokens");

  h.p.revoked.length = 0;
  assert.equal((await h.signIn("copy", "m1")).finished.status, 200);
  h.p.revokeAll();
  assert.equal((await h.ask("m1")).code, "mcp needs sign-in", "marks grant ended");
  assert.deepEqual(await engineAsks(h.home, { ask: "forget", account: "m1" }), { forgotten: true });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(h.p.revoked.length, 0, "ended grant skips revocation");

  h.p.revoked.length = 0;
  assert.equal((await h.signIn("copy", "m1")).finished.status, 200);
  const { mcpServers } = await import("../src/mcp-servers.ts");
  const direct = mcpServers({
    home: h.home, form: () => ({ sealed: false }), log: () => {},
    lookup: async () => ["127.0.0.1"], kindOf: () => undefined, ca: h.ca,
  });
  const dropped = direct.keepOnly([], Date.now() + 60_000);
  assert.deepEqual(dropped, ["m1"]);
  await until(async () => h.p.revoked.length === 2);
  assert.equal(h.p.revoked.length, 2, "keepOnly revoked both tokens");
});
