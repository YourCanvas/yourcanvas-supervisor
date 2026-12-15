import { ask } from "../../src/control.ts";
import { newKey, signatureHeaders, type DeviceKey } from "../../src/signing.ts";
import type { Answer } from "./door.ts";
import { mint, mintKey } from "./secrets.ts";

type Request = (target: string, o?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<Answer>;

async function pairingCode(request: Request, socket: string, paired: DeviceKey[]): Promise<string> {
  for (const key of paired) {
    const asked = await request("/supervisor/devices/code", { method: "POST", headers: await signatureHeaders(key, "POST", "/supervisor/devices/code") });
    if (asked.status === 200) return mint(asked.json.code);
  }
  const link = await ask(socket, "pairing-link", 10_000);
  if (!link?.ok) throw new Error(`No pairing code: ${link?.error}`);
  return mint(new URLSearchParams(new URL(String(link.answer)).hash.slice(1)).get("code")!);
}

export function pairer(request: Request, socket: string) {
  const paired: DeviceKey[] = [];
  return async (name: string): Promise<DeviceKey> => {
    const { privateKey, publicKey } = newKey();
    mintKey(privateKey);
    const code = await pairingCode(request, socket, paired);
    const answer = await request("/supervisor/pair", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, publicKey, code }) });
    if (answer.status !== 201) throw new Error(`Pairing ${name} failed: ${answer.status} ${answer.text}`);
    const key = { device: answer.json.id as string, privateKey };
    paired.push(key);
    return key;
  };
}
