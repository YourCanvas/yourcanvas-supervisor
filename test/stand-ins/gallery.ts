import { createHash, generateKeyPairSync } from "node:crypto";
import { gzipSync } from "node:zlib";
import { readFileSync } from "node:fs";
import { publicKeyOf, signBundle } from "@yourcanvas/protocol/bundle";
import https from "node:https";
import type { IncomingHttpHeaders, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { TestContext } from "node:test";
import { makeCertificate } from "../../src/certificate.ts";

export const BUNDLE = Buffer.from(`${JSON.stringify({ serial: 4, madeAt: "2026-11-26T20:00:00.000Z", sources: [], withdrawn: [] })}\n`);
export const SIGNATURE = Buffer.from(`${Buffer.alloc(64, 7).toString("base64")}\n`);
export const INDEX = readFileSync(new URL("./gallery-index.json", import.meta.url));
export const GALLERY_TEST_KEY = generateKeyPairSync("ed25519").privateKey;
export const GALLERY_TEST_KEYS = [publicKeyOf(GALLERY_TEST_KEY)];
export const signIndex = (bytes: Buffer) => signBundle(bytes, GALLERY_TEST_KEY);
export const INDEX_SIGNATURE = signIndex(INDEX);
const WIDGETS: string[] = JSON.parse(INDEX.toString()).widgets.map((w: { id: string }) => w.id);
export const REASONS = ["shows-what-it-should-not", "not-what-it-says", "spam-or-misleading", "reads-too-much"];

export interface Seen {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: string;
}

export type Handler = (req: { method: string; path: string }, res: ServerResponse) => void;

const FILES: Record<string, Buffer> = { "/gallery/sources-bundle.json": BUNDLE, "/gallery/sources-bundle.sig": SIGNATURE, "/gallery/index.json": INDEX };

export async function standInGallery(t: TestContext, handle?: Handler) {
  const { cert, key } = makeCertificate([]);
  const seen: Seen[] = [];
  const ended: string[] = [];
  const likes = new Map<string, Set<string>>();
  const g = {
    cert, seen, port: 0, address: "",
    handle,
    indexSignature: INDEX_SIGNATURE as Buffer | undefined,
    asked: (file: string) => seen.filter((s) => s.path === `/gallery/${file}`).length,
    ended: (file: string) => ended.filter((path) => path === `/gallery/${file}`).length,
    likes,
    reports: new Map<string, string>(),
    refused: new Set<string>(),
  };
  const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) =>
    void res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers }).end(JSON.stringify(body));
  const counts = () => Object.fromEntries([...likes].filter(([, who]) => who.size).map(([w, who]) => [w, who.size]));

  function service(method: string, route: string, headers: IncomingHttpHeaders, body: string, res: ServerResponse): void {
    if (method === "GET" && route === "likes") return json(res, 200, { likes: counts() }, { "cache-control": "public, max-age=60" });
    const jwt = /^Bearer (\S+)$/.exec(String(headers.authorization ?? ""))?.[1];
    let sub: unknown;
    try {
      const claims = JSON.parse(Buffer.from(jwt!.split(".")[1]!, "base64url").toString("utf8"));
      if (claims.aud === "gallery") sub = claims.sub;
    } catch {}
    if (typeof sub !== "string" || g.refused.has(jwt!)) return json(res, 401, { error: "Sign in to a Your Canvas account first." });
    if (method === "GET" && route === "likes/mine") return json(res, 200, { widgets: [...likes].filter(([, who]) => who.has(sub as string)).map(([w]) => w) });
    const like = /^likes\/([^/]+)$/.exec(route);
    if (like && (method === "PUT" || method === "DELETE")) {
      const widget = like[1]!;
      if (!WIDGETS.includes(widget)) return json(res, 404, { error: "There is no such widget in the gallery." });
      const who = likes.get(widget) ?? new Set<string>();
      likes.set(widget, who);
      if (method === "PUT") who.add(sub);
      else who.delete(sub);
      return json(res, 200, { widget, liked: method === "PUT", count: who.size });
    }
    if (method === "POST" && route === "reports") {
      let input: any;
      try {
        input = JSON.parse(body);
      } catch {
        return json(res, 400, { error: "The request is not JSON." });
      }
      if (!REASONS.includes(input?.reason)) return json(res, 400, { error: "That is not a reason a widget can be reported for." });
      if (!WIDGETS.includes(input?.widget)) return json(res, 404, { error: "There is no such widget in the gallery." });
      g.reports.set(`${sub} ${input.widget}`, input.reason);
      return json(res, 200, { reported: true });
    }
    json(res, 404, { error: "There is no such route." });
  }

  const server = https.createServer({ cert, key }, (req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const at = req.url!;
      seen.push({ method: req.method!, path: at, headers: req.headers, body });
      res.on("close", () => ended.push(at));
      if (at === "/gallery/index.sig") return void (g.indexSignature ? res.writeHead(200).end(g.indexSignature) : res.writeHead(404).end());
      if (g.handle) return g.handle({ method: req.method!, path: at }, res);
      if (at.startsWith("/gallery/api/")) return service(req.method!, at.slice("/gallery/api/".length), req.headers, body, res);
      const file = FILES[at];
      if (!file) return void res.writeHead(404).end();
      // As the gallery's host answers (LiteSpeed): a tag per file, 304 for it, and gzip for a client that takes it.
      const etag = `"${createHash("sha256").update(file).digest("hex").slice(0, 16)}"`;
      if (req.headers["if-none-match"] === etag) return void res.writeHead(304, { etag }).end();
      if (/\bgzip\b/.test(String(req.headers["accept-encoding"] ?? ""))) return void res.writeHead(200, { "content-type": "application/octet-stream", etag, "content-encoding": "gzip" }).end(gzipSync(file));
      res.writeHead(200, { "content-type": "application/octet-stream", etag }).end(file);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => (server.closeAllConnections(), server.close(() => resolve()))));
  g.port = (server.address() as AddressInfo).port;
  g.address = `https://127.0.0.1:${g.port}/gallery/`;
  return g;
}
