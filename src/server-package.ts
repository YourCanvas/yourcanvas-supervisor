import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform, Writable } from "node:stream";
import type { ReadableStream } from "node:stream/web";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { createZstdDecompress } from "node:zlib";
import { ListRefused, PACKAGE_LIST, readReleaseList, RELEASE_KEYS, signatureOf, type ListedFile, type ReleaseList } from "@yourcanvas/protocol/release";
import { MAX_MAP_BYTES, readMap, sync, type SyncProgress } from "@yourcanvas/protocol/sync";

const SUPERVISOR = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

export type { ListedFile, ReleaseList };

export interface ServerPackage {
  root: string;
  list: ReleaseList;
  machine: string;
  agentVm: string;
  client: string;
  place?: string;
  keys: readonly string[];
}

export function serverPackage(root = path.resolve(SUPERVISOR, ".."), keys: readonly string[] = RELEASE_KEYS): ServerPackage | null {
  const file = path.join(root, PACKAGE_LIST);
  if (!existsSync(file)) return null;
  let list: ReleaseList;
  try {
    const signature = path.join(root, signatureOf(PACKAGE_LIST));
    list = readReleaseList(readFileSync(file), existsSync(signature) ? readFileSync(signature) : Buffer.alloc(0), keys);
  } catch (error) {
    if (!(error instanceof ListRefused)) throw error;
    throw new Error(`The server package's list at ${file} was refused: ${error.message}. Unpack the package again.`);
  }
  const place = path.basename(root) === list.version ? path.dirname(root) : undefined;
  return { root, list, machine: path.join(root, "machine"), agentVm: path.join(root, "agentvm"), client: path.join(root, "client"), ...(place ? { place } : {}), keys };
}

export const HOME_APP_NAME = "Your Canvas.app";
export const HOME_APP_ID = "ai.yourcanvas.home";
export const HOME_APP_EXECUTABLE = "yourcanvas-home";

export interface HomeApp {
  id: string;
  bundle: string;
  executable: string;
  source?: string;
}

export function homeApp(pkg: Pick<ServerPackage, "root" | "place">): HomeApp | undefined {
  const source = path.join(pkg.root, "home", HOME_APP_NAME);
  if (!existsSync(path.join(source, "Contents", "MacOS", HOME_APP_EXECUTABLE))) return undefined;
  const bundle = pkg.place ? path.join(pkg.place, HOME_APP_NAME) : source;
  return { id: HOME_APP_ID, bundle, executable: path.join(bundle, "Contents", "MacOS", HOME_APP_EXECUTABLE), source };
}

export function lasting(pkg: ServerPackage, file: string): string {
  if (!pkg.place) return file;
  const inside = path.relative(pkg.root, file);
  return inside.startsWith("..") || path.isAbsolute(inside) ? file : path.join(pkg.place, "current", inside);
}

export function buildFolders(env: NodeJS.ProcessEnv, pkg: ServerPackage | null): { machine?: string; agentVm?: string } {
  return {
    machine: env.YCE_MACHINE ? path.resolve(env.YCE_MACHINE) : pkg?.machine,
    agentVm: env.YCE_AGENTVM ? path.resolve(env.YCE_AGENTVM) : pkg?.agentVm,
  };
}

export type ImageName = "engine-root" | "agent-root";
export const IMAGES: readonly ImageName[] = ["engine-root", "agent-root"];

const imageFile = (pkg: Pick<ServerPackage, "machine" | "agentVm">, name: ImageName) =>
  name === "engine-root" ? path.join(pkg.machine, "engine-root.img") : path.join(pkg.agentVm, "agent-root.img");

export function heldImage(place: string | undefined, list: ReleaseList, name: ImageName, keys: readonly string[] = RELEASE_KEYS, arch: string = process.arch): string | undefined {
  if (!place || !existsSync(place)) return undefined;
  const want = list.files.find((f) => f.name === `${name}-${list.version}-${arch}.img.zst`);
  if (!want) return undefined;
  for (const e of readdirSync(place, { withFileTypes: true })) {
    if (!e.isDirectory() || e.name.startsWith(".") || e.name === list.version) continue;
    let other: ServerPackage | null;
    try {
      other = serverPackage(path.join(place, e.name), keys);
    } catch {
      continue;
    }
    const theirs = other?.list.files.find((f) => f.name === `${name}-${other!.list.version}-${arch}.img.zst`);
    if (!other || theirs?.sha256 !== want.sha256 || theirs.size !== want.size) continue;
    const file = imageFile(other, name);
    if (existsSync(file)) return file;
  }
  return undefined;
}

export function runningImage(place: string | undefined, version: string, name: ImageName): { file: string; version: string } | undefined {
  if (!place) return undefined;
  let running: string;
  try {
    running = readlinkSync(path.join(place, "current"));
  } catch {
    return undefined;
  }
  if (running === version) return undefined;
  const file = imageFile({ machine: path.join(place, running, "machine"), agentVm: path.join(place, running, "agentvm") }, name);
  return existsSync(file) ? { file: realpathSync(file), version: running } : undefined;
}

export function imagesToFetch(list: ReleaseList, root: string, place: string | undefined, keys: readonly string[] = RELEASE_KEYS, arch: string = process.arch): ImageName[] {
  const pkg = { machine: path.join(root, "machine"), agentVm: path.join(root, "agentvm") };
  return IMAGES.filter((name) => !existsSync(imageFile(pkg, name)) && !heldImage(place, list, name, keys, arch));
}

const imageName = (list: ReleaseList, name: ImageName, arch: string) => `${name}-${list.version}-${arch}.img.zst`;

export const imageListed = (list: ReleaseList, name: ImageName, arch: string = process.arch): ListedFile | undefined =>
  list.files.find((f) => f.name === imageName(list, name, arch));

export function listedImage(list: ReleaseList, name: ImageName, arch: string = process.arch): ListedFile {
  const listed = imageListed(list, name, arch);
  if (!listed) throw new Error(`The list of release ${list.version} has no ${imageName(list, name, arch)}: this processor (${arch}) has no images in it.`);
  return listed;
}

export async function readFrom(from: string, name: string, max: number): Promise<Buffer | undefined> {
  if (!isAddress(from)) {
    const file = path.join(from, name);
    return existsSync(file) ? readFileSync(file).subarray(0, max + 1) : undefined;
  }
  const address = `${from.replace(/\/+$/, "")}/${name}`;
  let answer: Response;
  try {
    answer = await fetch(address, { signal: AbortSignal.timeout(30_000) });
  } catch (error) {
    throw new Error(`${address} could not be reached (${(error as Error & { cause?: Error }).cause?.message ?? (error as Error).message})`);
  }
  if (answer.status === 404) return undefined;
  if (!answer.ok) throw new Error(`${address} answered ${answer.status}`);
  const bytes = Buffer.from(await answer.arrayBuffer());
  return bytes.subarray(0, max + 1);
}

export const isAddress = (from: string) => /^https?:\/\//.test(from);

export const sizeSays = (bytes: number) => (bytes < 1_000_000 ? `${bytes} bytes` : `${Math.round(bytes / 1_000_000)} MB`);

const ZEROS = Buffer.alloc(1024 * 1024);

function sparseFile(file: string): Writable {
  let at = 0;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  return new Writable({
    async construct(done) {
      try {
        handle = await open(file, "wx", 0o644);
        done();
      } catch (error) {
        done(error as Error);
      }
    },
    async write(chunk: Buffer, _encoding, done) {
      try {
        if (chunk.length > ZEROS.length || !chunk.equals(ZEROS.subarray(0, chunk.length))) await handle!.write(chunk, 0, chunk.length, at);
        at += chunk.length;
        done();
      } catch (error) {
        done(error as Error);
      }
    },
    async final(done) {
      try {
        await handle!.truncate(at);
        await handle!.close();
        done();
      } catch (error) {
        done(error as Error);
      }
    },
    async destroy(error, done) {
      await handle?.close().catch(() => {});
      done(error);
    },
  });
}

function meter(size: number, onProgress?: SyncProgress) {
  const hash = createHash("sha256");
  let seen = 0;
  onProgress?.({ fetched: 0, total: size });
  const stream = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      seen += chunk.length;
      if (seen > size) return done(new TooLarge());
      onProgress?.({ fetched: seen, total: size });
      hash.update(chunk);
      done(null, chunk);
    },
  });
  return { stream, sum: () => ({ seen, sha256: hash.digest("hex") }) };
}

class TooLarge extends Error {}

export async function fetchChecked(from: string, listed: ListedFile, to: string, version: string, onProgress?: SyncProgress): Promise<string> {
  const refused = (why: string) => new Error(`${listed.name} does not match the list of release ${version}: ${why}. It was refused, and nothing was kept.`);
  let packed: string;
  const m = meter(listed.size, onProgress);
  try {
    if (isAddress(from)) {
      const address = `${from.replace(/\/+$/, "")}/${listed.name}`;
      let answer: Response;
      try {
        answer = await fetch(address);
      } catch (error) {
        const why = (error as Error & { cause?: Error }).cause?.message ?? (error as Error).message;
        throw new Error(`${address} could not be reached (${why}). Nothing was kept.`);
      }
      if (!answer.ok || !answer.body) throw new Error(`${address} answered ${answer.status}. Nothing was kept.`);
      await pipeline(Readable.fromWeb(answer.body as ReadableStream<Uint8Array>), m.stream, createWriteStream(to, { flags: "wx", mode: 0o600 }));
      packed = to;
    } else {
      packed = path.join(from, listed.name);
      if (!existsSync(packed)) throw new Error(`${listed.name} is not in ${from}. Nothing was kept.`);
      await pipeline(createReadStream(packed), m.stream, new Writable({ write: (_c, _e, done) => done() }));
    }
    const { seen, sha256 } = m.sum();
    if (seen !== listed.size) throw refused(`it is ${seen} bytes, not ${listed.size}`);
    if (sha256 !== listed.sha256) throw refused("its SHA-256 differs");
    return packed;
  } catch (error) {
    rmSync(to, { force: true });
    if (error instanceof TooLarge) throw refused("it is larger than the list says");
    throw error;
  }
}

export const withMap = (map: number, onProgress?: SyncProgress): SyncProgress | undefined =>
  onProgress && (({ fetched, total }) => onProgress({ fetched: map + fetched, total: map + total }));

const onItsWay = (to: string) => path.join(path.dirname(to), `.${path.basename(to)}.syncing`);

export async function fetchImage(from: string, listed: ListedFile, to: string, version: string, onProgress?: SyncProgress): Promise<void> {
  const dir = onItsWay(to);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir);
  try {
    const packed = await fetchChecked(from, listed, path.join(dir, listed.name), version, onProgress);
    const partial = path.join(dir, path.basename(to));
    await pipeline(createReadStream(packed), createZstdDecompress(), sparseFile(partial));
    renameSync(partial, to);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function fetchImageSmall(list: ReleaseList, listed: ListedFile, seed: string, address: string, to: string, onProgress?: SyncProgress): Promise<{ fetched: number } | { whole: string }> {
  const base = listed.name.replace(/\.zst$/, "");
  const map = list.files.find((f) => f.name === `${base}.ycmap.zst`);
  const pack = list.files.find((f) => f.name === `${base}.ycpack`);
  if (!map || !pack) return { whole: `release ${list.version} has no map of it` };
  const from = address.replace(/\/+$/, "");
  const bytes = await readFrom(from, map.name, MAX_MAP_BYTES);
  if (!bytes) return { whole: `${from} has no ${map.name}` };
  const read = readMap(bytes, map);
  const entry = read.entries[0];
  if (read.entries.length !== 1 || entry?.type !== "file") return { whole: `${map.name} is not the map of one image` };
  const dir = onItsWay(to);
  rmSync(dir, { recursive: true, force: true });
  try {
    const result = await sync({ map: read, source: `${from}/${pack.name}`, seeds: [seed], into: dir, onProgress: withMap(bytes.length, onProgress) });
    if (result.full) return { whole: result.reason };
    renameSync(path.join(dir, entry.path), to);
    return { fetched: bytes.length + result.fetched };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
