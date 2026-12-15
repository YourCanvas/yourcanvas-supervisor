import assert from "node:assert/strict";
import { test } from "node:test";
import type { Device } from "../src/devices.ts";
import { checkPersonSignature, newKey, signatureHeaders } from "../src/signing.ts";

test("a device revoked while its signature is being checked is refused: the check reads the list's entry after it", async () => {
  const { privateKey, publicKey } = newKey();
  const device: Device = { id: "phone", name: "phone", publicKey, pairedAt: new Date().toISOString(), addedBy: "host", revokedAt: null, revokedBy: null };
  const headers = await signatureHeaders({ device: "phone", privateKey }, "GET", "/supervisor/state");
  const checking = checkPersonSignature({ method: "GET", path: "/supervisor/state", body: new Uint8Array(), headers }, (id) => (id === "phone" ? device : undefined), new Map());
  Object.assign(device, { revokedAt: new Date().toISOString(), revokedBy: "laptop" });
  await assert.rejects(checking, /^Error: This device was revoked\.$/);
});
