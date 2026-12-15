import assert from "node:assert/strict";
import { pieces, prepare } from "../../src/prepare.ts";

type From = { engine?: string; code?: string; agentVm?: string };

export function machinePieces(built: string, { engine, code = "", agentVm = process.env.YCE_AGENTVM }: From = {}) {
  const env = { PATH: process.env.PATH, YCE_MACHINE: built, ...(agentVm ? { YCE_AGENTVM: agentVm } : {}) };
  const list = pieces("", null, code, env, process.platform, null).filter((p) => p.sources);
  const disk = list.find((p) => p.file.endsWith("engine-root.img"));
  if (engine && disk) disk.build!.cwd = engine;
  return list;
}

export async function assertMachinePrepared(built: string, from: From = {}): Promise<void> {
  const lines: string[] = [];
  const ready = await prepare(machinePieces(built, from), { check: true, say: (line) => lines.push(line) });
  assert.ok(ready, `${lines.filter((line) => line.startsWith("Missing: ") || line.startsWith("Out of date: ")).join("\n")}\nRun prepare first.`);
}
