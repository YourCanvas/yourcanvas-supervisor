import type { Coded } from "@yourcanvas/protocol/codes";
import { createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { cryptoKeySigner, protocolDiffers, readSignatureHeaders, signatureHeaders as signedHeaders, verifyRequest, withinClockWindow, CLOCK_WINDOW_MS } from "@yourcanvas/protocol/signing";
import type { Device } from "./devices.ts";
import { readSealed, sealedPath, writeSealed } from "@yourcanvas/protocol/sealed";

export class Refused extends Error {
  status: number;
  coded?: Coded;
  constructor(status: number, message: string, coded?: Coded) {
    super(message);
    this.status = status;
    this.coded = coded;
  }
  get retryAfter(): number | undefined {
    const after = (this.coded as { retryAfter?: unknown } | undefined)?.retryAfter;
    return typeof after === "number" ? after : undefined;
  }
}

export const day = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" });

export async function checkPersonSignature(
  request: { method: string; path: string; body: Uint8Array; headers: Record<string, string | string[] | undefined> },
  find: (id: string) => Device | undefined,
  nonces: Map<string, number>,
  { now = Date.now(), notBefore = 0 }: { now?: number; notBefore?: number } = {},
): Promise<string> {
  const signed = readSignatureHeaders(request.headers);
  if (signed === "unsigned") throw new Refused(401, "This request is not signed by a paired device.");
  if (signed === "malformed") throw new Refused(401, "The request's signature headers are malformed.");
  const { device, time, nonce } = signed;
  const found = find(device);
  if (!found) throw new Refused(401, "This device is not paired with this host.", { code: "device not paired" });
  if (!(await verifyRequest(found.publicKey, request, signed))) throw new Refused(401, "The signature does not match this request.");
  if (found.revokedBy === "pairing reset" && found.revokedAt) {
    throw new Refused(401, `This device was revoked: pairing was reset on the host on ${day(found.revokedAt)}. Pair it again.`, { code: "device revoked", at: Date.parse(found.revokedAt) });
  }
  if (found.revokedAt !== null) throw new Refused(401, "This device was revoked.", { code: "device revoked", at: null });
  if (!withinClockWindow(time, now)) {
    throw new Refused(401, "The request's time is too far from the supervisor's clock. Check the device's clock.", { code: "clock differs" });
  }
  if (time < notBefore) throw new Refused(401, "The request was signed before the supervisor started. Send it again.");
  for (const [seen, at] of nonces) if (at < now - 2 * CLOCK_WINDOW_MS) nonces.delete(seen);
  const id = `${device} ${nonce}`;
  if (nonces.has(id)) throw new Refused(401, "This request was sent before. Each request needs a new one-time number.");
  nonces.set(id, time);
  return device;
}

export function refuseOtherProtocol(headers: Record<string, string | string[] | undefined>): void {
  const differs = protocolDiffers(headers);
  if (differs) throw new Refused(409, `The device speaks protocol ${differs.sent ?? "none"}, and your home ${differs.oldest} to ${differs.reads}: one of the two needs updating.`, differs);
}

export interface DeviceKey {
  device: string;
  privateKey: KeyObject;
}

export function newKey(): { privateKey: KeyObject; publicKey: string } {
  const { privateKey } = generateKeyPairSync("ed25519");
  return { privateKey, publicKey: createPublicKey(privateKey).export({ format: "jwk" }).x! };
}

export const HOST = "host";

export const publicHalf = (key: DeviceKey) => createPublicKey(key.privateKey).export({ format: "jwk" }).x!;

export function readHostKey(file: string, sealedWith?: Buffer): DeviceKey | undefined {
  if (!existsSync(sealedWith ? sealedPath(file) : file)) return undefined;
  const data = JSON.parse(sealedWith ? readSealed(file, sealedWith) : readFileSync(file, "utf8"));
  return { device: HOST, privateKey: createPrivateKey({ key: data.privateKey, format: "jwk" }) };
}

export function hostKey(file: string, sealedWith?: Buffer): DeviceKey {
  const read = readHostKey(file, sealedWith);
  if (read) return read;
  const key = { device: HOST, privateKey: newKey().privateKey };
  const text = `${JSON.stringify({ privateKey: key.privateKey.export({ format: "jwk" }) })}\n`;
  if (sealedWith) writeSealed(file, sealedWith, text);
  else writeFileSync(file, text, { mode: 0o600 });
  return key;
}

export async function signatureHeaders(key: DeviceKey, method: string, pathWithQuery: string, body: Uint8Array | string = "", { time = Date.now() } = {}): Promise<Record<string, string>> {
  const signer = cryptoKeySigner(await key.privateKey.toCryptoKey("Ed25519", false, ["sign"]));
  return signedHeaders(signer, key.device, method, pathWithQuery, body, { time });
}
