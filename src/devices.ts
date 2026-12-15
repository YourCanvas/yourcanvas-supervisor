import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { isPublicKey } from "@yourcanvas/protocol/signing";
import { writeWhole } from "@yourcanvas/protocol/sealed";
import { Refused } from "./signing.ts";

export interface Device {
  id: string;
  name: string;
  publicKey: string;
  pairedAt: string;
  addedBy: string;
  revokedAt: string | null;
  revokedBy: string | null;
}

export type ShownDevice = Omit<Device, "publicKey"> & { fingerprint: string };

const PAIRING_RESET = "pairing reset";

const PAIRING_CODE_MS = 10 * 60_000;

const UNAMBIGUOUS_ALPHABET = "ABCDEFGHJKMNPQRSTVWXYZ23456789";
const normalise = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, "");
const digest = (text: string) => createHash("sha256").update(text).digest();

export const fingerprint = (publicKey: string) =>
  createHash("sha256").update(Buffer.from(publicKey, "base64url")).digest("hex").slice(0, 16).match(/..../g)!.join("-");

export const devicesPath = (home: string) => path.join(home, "devices.json");

const isRevocation = (d: Partial<Device> | null): boolean => {
  if (typeof d !== "object" || d === null) return false;
  const validAt = d.revokedAt === null || (typeof d.revokedAt === "string" && d.revokedAt.length > 0);
  const validBy = d.revokedBy === null || (typeof d.revokedBy === "string" && d.revokedBy.length > 0);
  return validAt && validBy && (d.revokedAt !== null || d.revokedBy === null);
};

const isDevice = (d: unknown): d is Device => {
  const o = d as Partial<Device> | null;
  return typeof o === "object" && o !== null && typeof o.id === "string" && typeof o.name === "string"
    && isPublicKey(o.publicKey) && typeof o.pairedAt === "string" && typeof o.addedBy === "string"
    && isRevocation(o);
};

export function keepDeviceChanges(home: string, newer: string): void {
  if (!existsSync(newer)) return;
  const after = JSON.parse(readFileSync(newer, "utf8"));
  if (!Array.isArray(after?.devices)) throw new Error("the device list is not as the supervisor writes it");
  const file = devicesPath(home);
  const back = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { resetAt: null, devices: [] };
  if (!Array.isArray(back?.devices)) throw new Error("the device list is not as the supervisor writes it");
  let changed = false;
  for (const d of after.devices as Device[]) {
    if (!isRevocation(d)) throw new Error("the device list is not as the supervisor writes it");
    const kept = (back.devices as Device[]).find((k) => k.id === d?.id);
    if (kept) {
      if (kept.revokedAt === null && typeof d.revokedAt === "string") {
        Object.assign(kept, { revokedAt: d.revokedAt, revokedBy: d.revokedBy });
        changed = true;
      }
      continue;
    }
    if (!isDevice(d)) throw new Error("the device list is not as the supervisor writes it");
    if ((back.devices as Device[]).some((k) => k.publicKey === d.publicKey)) continue;
    (back.devices as Device[]).push({
      id: d.id, name: d.name, publicKey: d.publicKey, pairedAt: d.pairedAt, addedBy: d.addedBy,
      revokedAt: d.revokedAt, revokedBy: d.revokedBy,
    });
    changed = true;
  }
  if (typeof after.resetAt === "string" && !(typeof back.resetAt === "string" && back.resetAt >= after.resetAt)) {
    back.resetAt = after.resetAt;
    changed = true;
  }
  if (changed) writeWhole(file, `${JSON.stringify(back, null, 2)}\n`);
}

interface DeviceList {
  all(): Device[];
  find(id: string): Device | undefined;
  paired(): Device[];
  resetAt(): string | null;
  hostMayPair(): boolean;
  newCode(by: string): { code: string; expiresAt: string };
  pair(input: Record<string, unknown>): Device;
  revoke(id: string, by: string): Device;
  reset(): Device[];
  show(device: Device): ShownDevice;
}

export function deviceList(home: string, { now = () => new Date() } = {}): DeviceList {
  const file = devicesPath(home);
  let kept: { resetAt: string | null; devices: Device[] } = { resetAt: null, devices: [] };
  if (existsSync(file)) {
    const read = JSON.parse(readFileSync(file, "utf8"));
    if (!Array.isArray(read?.devices) || !read.devices.every((d: Device) => typeof d?.id === "string" && isPublicKey(d.publicKey))) {
      throw new Error(`${file} is not as the supervisor writes it.`);
    }
    kept = { resetAt: read.resetAt ?? null, devices: read.devices };
  }
  const write = () => writeWhole(file, `${JSON.stringify(kept, null, 2)}\n`);
  let code: { digest: Buffer; until: number; by: string } | undefined;

  const find = (id: string) => kept.devices.find((d) => d.id === id);
  const paired = () => kept.devices.filter((d) => d.revokedAt === null);

  return {
    all: () => kept.devices.map((d) => ({ ...d })),
    find,
    paired,
    resetAt: () => kept.resetAt,
    hostMayPair: () => !kept.devices.some((d) => kept.resetAt === null || d.pairedAt > kept.resetAt),
    newCode(by) {
      const made = Array.from(randomBytes(20), (b) => UNAMBIGUOUS_ALPHABET[b % UNAMBIGUOUS_ALPHABET.length]).join("").match(/.{5}/g)!.join("-");
      const until = now().getTime() + PAIRING_CODE_MS;
      code = { digest: digest(normalise(made)), until, by };
      return { code: made, expiresAt: new Date(until).toISOString() };
    },
    pair({ name, publicKey, code: typed }) {
      if (typeof name !== "string" || !name.trim() || name.length > 100) throw new Refused(400, "Give the device a name of at most 100 characters.", { code: "device name invalid", max: 100 });
      if (!isPublicKey(publicKey)) throw new Refused(400, "The public key must be a raw Ed25519 key in base64url.");
      const valid = typeof typed === "string" && code !== undefined && code.until > now().getTime() && timingSafeEqual(digest(normalise(typed)), code.digest);
      if (!valid) throw new Refused(403, "This pairing code is not valid. Ask for a new one.", { code: "pairing code wrong" });
      if (kept.devices.some((d) => d.publicKey === publicKey)) throw new Refused(409, "This key is on the list already. A device pairs with a new key.");
      const device: Device = { id: randomBytes(16).toString("hex"), name: name.trim(), publicKey, pairedAt: now().toISOString(), addedBy: code!.by, revokedAt: null, revokedBy: null };
      code = undefined;
      kept.devices.push(device);
      write();
      return { ...device };
    },
    revoke(id, by) {
      const device = find(id);
      if (!device || device.revokedAt !== null) throw new Refused(404, "There is no paired device with this id.");
      Object.assign(device, { revokedAt: now().toISOString(), revokedBy: by });
      if (code?.by === id) code = undefined;
      write();
      return { ...device };
    },
    reset() {
      const at = now().toISOString();
      const revoked = paired();
      for (const d of revoked) Object.assign(d, { revokedAt: at, revokedBy: PAIRING_RESET });
      kept.resetAt = at;
      code = undefined;
      write();
      return revoked.map((d) => ({ ...d }));
    },
    show: ({ publicKey, ...rest }) => ({ ...rest, fingerprint: fingerprint(publicKey) }),
  };
}
