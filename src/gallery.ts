import type { Coded } from "@yourcanvas/protocol/codes";
import { createHash } from "node:crypto";
import { isUtf8 } from "node:buffer";
import { gzipSync } from "node:zlib";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync } from "node:fs";
import path from "node:path";
import { BUNDLE_FILE, GALLERY_KEYS, INDEX_FILE, INDEX_SIGNATURE_FILE, MAX_BUNDLE_BYTES, SIGNATURE_FILE, signerOf, trustedKeys } from "@yourcanvas/protocol/bundle";
import { MAX_SIGNATURE_BYTES } from "@yourcanvas/protocol/release";
import { httpsRequest, NotTaken } from "./https.ts";
import type { Wait } from "./kept.ts";
import { setTimeout as sleep } from "node:timers/promises";
import { writeWhole } from "@yourcanvas/protocol/sealed";
import { Refused } from "./signing.ts";

export const FETCH_TIMEOUT_MS = 30_000;
const REUSE_MS = 60_000;
const MAX_REDIRECTS = 3;

export const KEPT_INDEX = "gallery-index.json";
export const KEPT_INDEX_SIGNATURE = "gallery-index.sig";
export const KEPT_INDEX_ETAG = "gallery-index.etag";
export const KEPT_INDEX_FLOORS = "gallery-index-floors.json";
export const MAX_INDEX_BYTES = 16 * 1024 * 1024;
const POLL_MS = 5 * 60_000;
const JITTER_MS = 60_000;

export const ICON_FOLDER = "gallery-icons";
const MAX_ICON_BYTES = 64 * 1024;
const SOURCE_ID = /^[a-z0-9][a-z0-9._-]*$/;
const SHA256 = /^[0-9a-f]{64}$/;
const sha256Of = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

function imageType(bytes: Buffer): string | undefined {
  const at = (from: number, to: number) => bytes.toString("latin1", from, to);
  if (at(0, 8) === "\x89PNG\r\n\x1a\n") return "image/png";
  if (at(0, 4) === "\0\0\x01\0" && bytes.length >= 6 && bytes.readUInt16LE(4) > 0) return "image/x-icon";
  if (at(0, 3) === "\xff\xd8\xff") return "image/jpeg";
  if (at(0, 6) === "GIF87a" || at(0, 6) === "GIF89a") return "image/gif";
  if (at(0, 4) === "RIFF" && at(8, 12) === "WEBP") return "image/webp";
  return undefined;
}

export class GalleryError extends Error {
  coded: Coded;
  constructor(message: string, coded: Coded = { code: "gallery error" }) {
    super(message);
    this.coded = coded;
  }
}

export interface GalleryFetcher {
  bundle(): Promise<{ bundle: Buffer; signature: Buffer }>;
}

async function fetchFile(url: URL, what: string, max: number, signal: AbortSignal, ca: string | undefined): Promise<Buffer> {
  let answer;
  try {
    answer = await httpsRequest(url, { headers: { accept: "*/*" }, ca, max, signal, redirects: MAX_REDIRECTS, bodyOf: (status) => status === 200 });
  } catch (error) {
    if (!(error instanceof NotTaken)) throw error;
    throw new GalleryError(error.why === "redirect" ? `The gallery sent ${what} to another address; it was not followed.` : "The gallery's answer was larger than allowed.", { code: "gallery unreachable" });
  }
  if (answer.status !== 200) throw new GalleryError(`The gallery answered with an error (${answer.status}).`, { code: "gallery error", status: answer.status });
  return answer.body;
}

async function fetchList(url: URL, etag: string | undefined, max: number, signal: AbortSignal, ca: string | undefined): Promise<{ body: Buffer; etag?: string } | undefined> {
  let answer;
  try {
    answer = await httpsRequest(url, { headers: { accept: "*/*", ...(etag ? { "if-none-match": etag } : {}) }, gzip: true, ca, max, signal, redirects: MAX_REDIRECTS, bodyOf: (status) => status === 200 });
  } catch (error) {
    if (!(error instanceof NotTaken)) throw error;
    throw new GalleryError(error.why === "redirect" ? "The gallery sent the list of widgets to another address; it was not followed." : "The gallery's answer was larger than allowed.", { code: "gallery unreachable" });
  }
  if (answer.status === 304 && etag) return undefined;
  if (answer.status !== 200) throw new GalleryError(`The gallery answered with an error (${answer.status}).`, { code: "gallery error", status: answer.status });
  const tag = answer.headers.etag;
  return { body: answer.body, ...(typeof tag === "string" && tag.length <= 200 ? { etag: tag } : {}) };
}

export function galleryFetcher({ address, log, ca, timeoutMs = FETCH_TIMEOUT_MS, maxBundleBytes = MAX_BUNDLE_BYTES, now = Date.now }: {
  address: string;
  log: (line: string) => void;
  ca?: string;
  timeoutMs?: number;
  maxBundleBytes?: number;
  now?: () => number;
}): GalleryFetcher {
  let last: { at: number; result: Promise<{ bundle: Buffer; signature: Buffer }> } | undefined;
  let running: Promise<{ bundle: Buffer; signature: Buffer }> | undefined;

  async function fetchBoth(): Promise<{ bundle: Buffer; signature: Buffer }> {
    const late = AbortSignal.timeout(timeoutMs);
    const failed = new AbortController();
    const signal = AbortSignal.any([late, failed.signal]);
    try {
      const [bundle, signature] = await Promise.all([
        fetchFile(new URL(BUNDLE_FILE, address), "the catalogue", maxBundleBytes, signal, ca),
        fetchFile(new URL(SIGNATURE_FILE, address), "the catalogue", MAX_SIGNATURE_BYTES, signal, ca),
      ].map((p) => p.catch((error) => (failed.abort(), Promise.reject(error)))));
      return { bundle: bundle!, signature: signature! };
    } catch (error) {
      const sentence = error instanceof GalleryError ? error.message
        : late.aborted ? "The gallery did not answer in time."
        : "The gallery could not be reached.";
      log(`The catalogue was not fetched from ${address}: ${sentence}`);
      throw new GalleryError(sentence);
    }
  }

  return {
    bundle() {
      if (running) return running;
      if (last && now() - last.at < REUSE_MS) return last.result;
      const result = fetchBoth();
      running = result;
      void result.catch(() => {}).finally(() => {
        running = undefined;
        last = { at: now(), result };
      });
      return result;
    },
  };
}

const INDEX_FORMAT = 2;

const isEntry = (w: unknown): boolean =>
  typeof w === "object" && w !== null && !Array.isArray(w) && typeof (w as Record<string, unknown>).id === "string" && Array.isArray((w as Record<string, unknown>).files) && ((w as Record<string, unknown>).files as unknown[]).length > 0;

function indexForm(bytes: Buffer, signature: Buffer, keys: readonly string[]): { signer: string; serial: number; widgets: number; icons: Map<string, string> } {
  const signer = signerOf(bytes, signature, keys);
  if (!signer) throw new GalleryError("The gallery's list of widgets is not signed by a key your home trusts.");
  let index: unknown;
  try {
    if (!isUtf8(bytes)) throw new Error();
    index = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new GalleryError("The gallery's list of widgets is not JSON.");
  }
  const shaped = typeof index === "object" && index !== null && !Array.isArray(index) ? (index as Record<string, unknown>) : undefined;
  if (shaped && shaped.format !== INDEX_FORMAT && Number.isSafeInteger(shaped.format)) throw new GalleryError("The gallery's list of widgets is of a format your home does not know.", { code: "gallery format unknown" });
  if (!shaped || shaped.format !== INDEX_FORMAT || !Number.isSafeInteger(shaped.serial) || (shaped.serial as number) < 1 || !Array.isArray(shaped.widgets) || !shaped.widgets.every(isEntry) || !Array.isArray(shaped.sources)) {
    throw new GalleryError("The gallery's list of widgets does not have the form of one.");
  }
  const icons = new Map<string, string>();
  for (const source of shaped.sources) {
    if (typeof source !== "object" || source === null || !Object.hasOwn(source, "icon")) continue;
    const { id, icon } = source as Record<string, unknown>;
    if (typeof icon !== "string" || !SHA256.test(icon)) throw new GalleryError("The gallery's list of widgets does not have the form of one.");
    if (typeof id === "string" && SOURCE_ID.test(id) && !icons.has(id)) icons.set(id, icon);
  }
  return { signer, serial: shaped.serial as number, widgets: shaped.widgets.length, icons };
}

interface GalleryIndex {
  refresh(): Promise<void>;
  answer(): Promise<{ body: Buffer; gzip: Buffer; etag: string }>;
  icon(id: string, v: string): Promise<{ bytes: Buffer; type: string } | undefined>;
  kept(): { serial: number; widgets: unknown[] } | undefined;
  stop(): void;
}

export function galleryIndex({ address, home, log, ca, keys = GALLERY_KEYS, timeoutMs = FETCH_TIMEOUT_MS, maxBytes = MAX_INDEX_BYTES, pollMs = POLL_MS, jitterMs = JITTER_MS, now = Date.now, wait = (ms, signal) => sleep(ms, undefined, { signal, ref: false }), taken = () => {} }: {
  address: string;
  taken?: () => void;
  keys?: readonly string[];
  home: string;
  log: (line: string) => void;
  ca?: string;
  timeoutMs?: number;
  maxBytes?: number;
  pollMs?: number;
  jitterMs?: number;
  now?: () => number;
  wait?: Wait;
}): GalleryIndex {
  const file = path.join(home, KEPT_INDEX);
  const signatureFile = path.join(home, KEPT_INDEX_SIGNATURE);
  const etagFile = path.join(home, KEPT_INDEX_ETAG);
  let etag: string | undefined;
  try {
    etag = readFileSync(etagFile, "utf8").trim() || undefined;
  } catch {}
  const iconFolder = path.join(home, ICON_FOLDER);
  const floorsFile = path.join(home, KEPT_INDEX_FLOORS);
  let kept: { bytes: Buffer; fetchedAt: number; signer: string; serial: number; icons: Map<string, string> } | undefined;
  const floors = new Map<string, number>();
  try {
    const read: unknown = JSON.parse(readFileSync(floorsFile, "utf8"));
    for (const [signer, serial] of Object.entries(read ?? {})) if (Number.isSafeInteger(serial)) floors.set(signer, serial as number);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") log(`The kept serials of the list of widgets could not be read: ${(error as Error).message}`);
  }
  try {
    const bytes = readFileSync(file);
    kept = { bytes, fetchedAt: Math.round(statSync(file).mtimeMs), ...indexForm(bytes, readFileSync(signatureFile), trustedKeys(keys, floors.keys())) };
    if (kept.serial > (floors.get(kept.signer) ?? 0)) floors.set(kept.signer, kept.serial);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") log(`The kept list of widgets is not used: ${(error as Error).message}`);
  }
  let problem: Coded | null = null;
  let running: Promise<void> | undefined;
  let endedAt = -Infinity;
  let built: { body: Buffer; gzip: Buffer; etag: string } | undefined;
  const fetching = new Map<string, Promise<Buffer>>();
  const failed = new Map<string, { at: number; why: string }>();
  const stopped = new AbortController();
  const next = () => {
    if (stopped.signal.aborted) return;
    wait(pollMs + Math.random() * jitterMs, stopped.signal).then(() => void refresh().finally(next), () => {});
  };
  next();

  async function fetchOnce(onDone: () => void): Promise<void> {
    const late = AbortSignal.timeout(timeoutMs);
    let bytes: Buffer;
    let signature: Buffer;
    let signer: string;
    let serial: number;
    let widgets = 0;
    let icons: Map<string, string>;
    let newTag: string | undefined;
    let isNew = false;
    try {
      try {
        const signal = AbortSignal.any([late, stopped.signal]);
        const list = await fetchList(new URL(INDEX_FILE, address), kept ? etag : undefined, maxBytes, signal, ca);
        if (!list) {
          if (problem) (problem = null, built = undefined);
          return;
        }
        const signed = await fetchFile(new URL(INDEX_SIGNATURE_FILE, address), "the list of widgets", MAX_SIGNATURE_BYTES, signal, ca);
        [bytes, signature, newTag] = [list.body, signed, list.etag];
        ({ signer, serial, widgets, icons } = indexForm(bytes!, signature!, trustedKeys(keys, floors.keys())));
        const floor = floors.get(signer) ?? 0;
        if (serial < floor) throw new GalleryError(`The gallery's list of widgets has the serial ${serial}, lower than the one kept, ${floor}.`);
        if (kept && signer === kept.signer && serial === kept.serial && !bytes!.equals(kept.bytes)) throw new GalleryError(`The gallery's list of widgets has the serial of the one kept, ${serial}, with other contents.`);
      } catch (error) {
        if (stopped.signal.aborted) return;
        const why = error instanceof GalleryError ? error.message : late.aborted ? "The gallery did not answer in time." : "The gallery could not be reached.";
        problem = error instanceof GalleryError ? error.coded : { code: "gallery unreachable" };
        log(`The list of widgets was not taken from ${address}: ${why}`);
        return;
      }
      if (stopped.signal.aborted) return;
      const at = now();
      floors.set(signer, serial);
      try {
        writeWhole(floorsFile, JSON.stringify(Object.fromEntries(floors)));
        writeWhole(file, bytes!.toString("utf8"));
        utimesSync(file, new Date(at), new Date(at));
        writeWhole(signatureFile, signature!);
        if (newTag) writeWhole(etagFile, newTag);
        else rmSync(etagFile, { force: true });
      } catch (error) {
        log(`The list of widgets could not be kept in the home, only in memory: ${(error as Error).message}`);
      }
      isNew = !kept?.bytes.equals(bytes!);
      kept = { bytes: bytes!, fetchedAt: at, signer, serial, icons };
      etag = newTag;
      problem = null;
      failed.clear();
      const named = new Set(icons.values());
      try {
        for (const name of readdirSync(iconFolder)) if (!named.has(name)) rmSync(path.join(iconFolder, name), { force: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") log(`The icons the list no longer names could not be removed: ${(error as Error).message}`);
      }
    } finally {
      endedAt = now();
      running = undefined;
      built = undefined;
      onDone();
    }
    if (!isNew) return;
    log(`The list of widgets was fetched from the gallery: ${widgets} widget${widgets === 1 ? "" : "s"}.`);
    taken();
  }

  function refresh(): Promise<void> {
    if (running) return running;
    if (stopped.signal.aborted || now() - endedAt < REUSE_MS) return Promise.resolve();
    let done = false;
    const active = fetchOnce(() => (done = true));
    if (!done) running = active;
    return active;
  }

  async function fetchIcon(id: string, sha256: string): Promise<Buffer> {
    const late = AbortSignal.timeout(timeoutMs);
    let bytes: Buffer;
    try {
      bytes = await fetchFile(new URL(`source-icons/${id}`, address), "the icon", MAX_ICON_BYTES, AbortSignal.any([late, stopped.signal]), ca);
      if (sha256Of(bytes) !== sha256) throw new GalleryError("The gallery's icon is not the one its list names.");
      if (!imageType(bytes)) throw new GalleryError("The gallery's icon is not a png, ico, jpeg, gif or webp image.");
    } catch (error) {
      const why = error instanceof GalleryError ? error.message : late.aborted ? "The gallery did not answer in time." : "The gallery could not be reached.";
      log(`The icon of ${id} was not taken from ${address}: ${why}`);
      throw new GalleryError(why);
    }
    try {
      mkdirSync(iconFolder, { recursive: true, mode: 0o700 });
      writeWhole(path.join(iconFolder, sha256), bytes);
    } catch (error) {
      log(`The icon of ${id} could not be kept in the home: ${(error as Error).message}`);
    }
    return bytes;
  }

  return {
    refresh,
    async icon(id, v) {
      if (!kept && running) await running;
      const sha256 = kept?.icons.get(id);
      if (!sha256 || sha256 !== v) return undefined;
      try {
        const bytes = readFileSync(path.join(iconFolder, sha256));
        const type = imageType(bytes);
        if (type && sha256Of(bytes) === sha256) return { bytes, type };
      } catch {}
      const key = `${sha256} ${id}`;
      let bytes = fetching.get(key);
      if (!bytes) {
        const last = failed.get(key);
        if (last && now() - last.at < REUSE_MS) throw new Refused(502, last.why);
        bytes = fetchIcon(id, sha256);
        fetching.set(key, bytes);
        void bytes.then(() => failed.delete(key), (error) => failed.set(key, { at: now(), why: (error as Error).message })).finally(() => fetching.delete(key));
      }
      try {
        const got = await bytes;
        return { bytes: got, type: imageType(got)! };
      } catch (error) {
        throw new Refused(502, (error as Error).message);
      }
    },
    async answer() {
      if (!kept && running) await running;
      if (!built) {
        const head = `{"fetchedAt":${JSON.stringify(kept ? new Date(kept.fetchedAt).toISOString() : null)},"problem":${JSON.stringify(problem)},"index":`;
        const body = Buffer.concat([Buffer.from(head), kept?.bytes ?? Buffer.from("null"), Buffer.from("}")]);
        built = { body, gzip: gzipSync(body), etag: `"${createHash("sha256").update(body).digest("base64url")}"` };
      }
      return built;
    },
    kept() {
      if (!kept) return undefined;
      const { serial, widgets } = JSON.parse(kept.bytes.toString("utf8"));
      return { serial, widgets };
    },
    stop() {
      stopped.abort();
    },
  };
}
