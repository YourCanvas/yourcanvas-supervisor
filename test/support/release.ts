import { generateKeyPairSync } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { publicKeyOf, signReleaseList } from "@yourcanvas/protocol/release";

const key = generateKeyPairSync("ed25519").privateKey;
export const KEYS = [publicKeyOf(key)];

export function writeSignedList(folder: string, value: unknown, name = "manifest.json"): Buffer {
  const bytes = Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
  writeFileSync(path.join(folder, name), bytes);
  writeFileSync(path.join(folder, `${name}.sig`), signReleaseList(bytes, key));
  return bytes;
}
