import type { Wait } from "../../src/kept.ts";
import { until } from "./home.ts";

export function heldPauses() {
  const asked: { ms: number; end: () => void; signal: AbortSignal }[] = [];
  let at = -1;
  const wait: Wait = (ms, signal) => new Promise((resolve, reject) => {
    asked.push({ ms, end: resolve, signal });
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  const next = async (): Promise<number> => {
    for (;;) {
      await until(() => asked.length > at + 1);
      const pause = asked[++at]!;
      if (!pause.signal.aborted) return pause.ms;
    }
  };
  const end = () => asked[at]!.end();
  return {
    wait, next, end,
    pass: async () => {
      const ms = await next();
      end();
      return ms;
    },
    cycle: async () => {
      const live = () => asked.findLast((p) => !p.signal.aborted);
      await until(() => live() !== undefined);
      const count = asked.length;
      live()!.end();
      await until(() => asked.length > count);
    },
    asked: () => asked.map((p) => p.ms),
  };
}
