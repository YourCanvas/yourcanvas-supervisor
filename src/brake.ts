import { existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { Refusal } from "./encryption.ts";
import { writeWhole } from "@yourcanvas/protocol/sealed";

const FREE_TRIES = 5;
const FIRST_WAIT_S = 30;
const LONGEST_WAIT_S = 15 * 60;

const brakePath = (home: string) => path.join(home, "unlock-brake.json");

const waitAfter = (wrong: number) => (wrong < FREE_TRIES ? 0 : Math.min(FIRST_WAIT_S * 2 ** (wrong - FREE_TRIES), LONGEST_WAIT_S));

function kept(home: string): { wrong: number; until: number } {
  try {
    const k = JSON.parse(readFileSync(brakePath(home), "utf8"));
    if (Number.isInteger(k?.wrong) && Number.isFinite(k?.until)) return k;
  } catch {}
  return { wrong: 0, until: 0 };
}

const inWords = (s: number) => (s < 60 ? `${s} second${s === 1 ? "" : "s"}` : `${Math.ceil(s / 60)} minute${Math.ceil(s / 60) === 1 ? "" : "s"}`);

export function braked<T>(home: string, open: () => T, now = Date.now): T {
  const brake = kept(home);
  const left = Math.ceil((brake.until - now()) / 1000);
  if (left > 0) throw new Refusal(`Too many wrong tries. Try again in ${inWords(left)}.`, 429, { code: "too many tries", retryAfter: left });
  let opened: T;
  try {
    opened = open();
  } catch (error) {
    if (error instanceof Refusal) {
      const wrong = brake.wrong + 1;
      writeWhole(brakePath(home), `${JSON.stringify({ wrong, until: now() + waitAfter(wrong) * 1000 })}\n`);
    }
    throw error;
  }
  if (existsSync(brakePath(home))) rmSync(brakePath(home));
  return opened;
}
