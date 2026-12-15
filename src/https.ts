import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import https from "node:https";
import { gunzipSync } from "node:zlib";

export class NotTaken extends Error {
  readonly why: "redirect" | "too large";
  constructor(why: "redirect" | "too large") {
    super(why);
    this.why = why;
  }
}

const REDIRECTS = [301, 302, 303, 307, 308];

interface HttpsAnswer {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

export async function httpsRequest(url: URL, { method = "GET", headers = {}, body, ca, max, signal, redirects = 0, bodyOf, gzip = false }: {
  method?: string;
  headers?: Record<string, string>;
  body?: Buffer;
  ca?: string;
  max: number;
  signal: AbortSignal;
  redirects?: number;
  bodyOf?: (status: number) => boolean;
  gzip?: boolean;
}): Promise<HttpsAnswer> {
  const all = { "user-agent": "yourcanvas-supervisor", ...headers, ...(gzip ? { "accept-encoding": "gzip" } : {}), ...(body ? { "content-length": String(body.length) } : {}) };
  const res = await new Promise<IncomingMessage>((resolve, reject) => {
    const req = https.request(url, { method, headers: all, ca, agent: false, signal }, resolve);
    req.on("error", reject);
    req.end(body);
  });
  const status = res.statusCode ?? 0;
  if (redirects ? REDIRECTS.includes(status) : status >= 300 && status < 400) {
    res.destroy();
    let next: URL | undefined;
    try {
      next = new URL(res.headers.location ?? "", url);
    } catch {}
    const same = next && next.protocol === "https:" && next.host === url.host && !next.username && !next.password;
    if (!same || !redirects) throw new NotTaken("redirect");
    return httpsRequest(next!, { method, headers, body, ca, max, signal, redirects: redirects - 1, bodyOf, gzip });
  }
  if (bodyOf && !bodyOf(status)) {
    res.destroy();
    return { status, headers: res.headers, body: Buffer.alloc(0) };
  }
  if (Number(res.headers["content-length"] ?? 0) > max) {
    res.destroy();
    throw new NotTaken("too large");
  }
  const parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of res) {
    size += (chunk as Buffer).length;
    if (size > max) {
      res.destroy();
      throw new NotTaken("too large");
    }
    parts.push(chunk as Buffer);
  }
  const got = Buffer.concat(parts);
  const encoding = String(res.headers["content-encoding"] ?? "identity").trim().toLowerCase();
  if (!gzip || encoding === "identity") return { status, headers: res.headers, body: got };
  if (encoding !== "gzip") throw new Error(`It came encoded as ${encoding}, which was not asked for.`);
  try {
    return { status, headers: res.headers, body: gunzipSync(got, { maxOutputLength: max }) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") throw new NotTaken("too large");
    throw new Error("It came as gzip that does not unpack.");
  }
}
