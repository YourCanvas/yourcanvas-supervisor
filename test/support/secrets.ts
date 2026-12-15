import type { KeyObject } from "node:crypto";

const minted = new Set<string>();

export function mint<T extends string>(secret: T): T {
  if (secret.length >= 8) minted.add(secret);
  return secret;
}

export const mintKey = (key: KeyObject): KeyObject => (mint(key.export({ format: "jwk" }).d!), key);

export const mintedSecrets = (): string[] => [...minted];

const PART = 12;

export function leaked(text: string): string[] {
  const holds = (secret: string) => {
    for (let i = 0; i + Math.min(PART, secret.length) <= secret.length; i++) if (text.includes(secret.slice(i, i + PART))) return true;
    return false;
  };
  return mintedSecrets().filter(holds).map((s) => `${s.slice(0, 4)}…`);
}
