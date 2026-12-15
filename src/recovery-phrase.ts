// BIP-39's coding of bits into words only, not its derivation of a seed.
import type { Coded } from "@yourcanvas/protocol/codes";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const LIST = readFileSync(new URL("./recovery-words/english.txt", import.meta.url), "utf8").trim().split("\n");
const INDEX = new Map(LIST.map((word, i) => [word, i]));
if (LIST.length !== 2048 || INDEX.size !== 2048) throw new Error("The recovery phrase's word list is not BIP-39's 2048 words.");

const PHRASE_WORDS = 12;
export const PHRASE_BYTES = 16;

export class PhraseRefused extends Error {
  readonly coded: Coded;
  constructor(message: string, coded: Coded) {
    super(message);
    this.coded = coded;
  }
}

const checksum = (bytes: Uint8Array) => BigInt(createHash("sha256").update(bytes).digest()[0] >> 4);

export function toPhrase(bytes: Uint8Array): string[] {
  if (bytes.length !== PHRASE_BYTES) throw new Error("A recovery phrase codes 16 bytes.");
  const bits = (BigInt(`0x${Buffer.from(bytes).toString("hex")}`) << 4n) | checksum(bytes);
  return Array.from({ length: PHRASE_WORDS }, (_, i) => LIST[Number((bits >> BigInt(11 * (PHRASE_WORDS - 1 - i))) & 2047n)]);
}

export function fromPhrase(typed: string): Buffer {
  const words = typed.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length !== PHRASE_WORDS) throw new PhraseRefused(`A recovery phrase has 12 words; that was ${words.length}.`, { code: "phrase word count", count: words.length });
  let bits = 0n;
  for (const [i, word] of words.entries()) {
    const index = INDEX.get(word);
    if (index === undefined) throw new PhraseRefused(`Word ${i + 1} is not in the list.`, { code: "phrase word unknown", word: i + 1 });
    bits = (bits << 11n) | BigInt(index);
  }
  const bytes = Buffer.from((bits >> 4n).toString(16).padStart(2 * PHRASE_BYTES, "0"), "hex");
  if ((bits & 15n) !== checksum(bytes)) throw new PhraseRefused("That recovery phrase is not right.", { code: "phrase wrong" });
  return bytes;
}
