import { readFileSync } from "node:fs";
import type { HostService } from "../../krun/machine.ts";

export interface TestHooks {
  galleryKeys: string[];
  galleryCa: string;
  hostServices: HostService[];
}

export function readTestHooks(file: string): TestHooks {
  const read = JSON.parse(readFileSync(file, "utf8")) as Partial<TestHooks>;
  const strings = (v: unknown) => Array.isArray(v) && v.every((s) => typeof s === "string" && s.length > 0);
  if (!strings(read.galleryKeys) || !read.galleryKeys!.length || typeof read.galleryCa !== "string" || !Array.isArray(read.hostServices)
    || !read.hostServices.every((h) => typeof h?.name === "string" && Number.isInteger(h.port) && typeof h.socket === "string")) {
    throw new Error(`${file} is not test hooks: { galleryKeys: [<key>], galleryCa: <pem>, hostServices: [{ name, port, socket }] }`);
  }
  return { galleryKeys: read.galleryKeys!, galleryCa: read.galleryCa, hostServices: read.hostServices };
}
