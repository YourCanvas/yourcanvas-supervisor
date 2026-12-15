import { generateKeyPairSync } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { parseArgs } from "node:util";
import { PROTOCOL } from "@yourcanvas/protocol/signing";
import { readSealed, sealedPath, writeSealed } from "@yourcanvas/protocol/sealed";
import { assistantSocket } from "@yourcanvas/protocol/socket-folder";
import { commandAnswerDrift, commandEventDrift, commandRefusal, drifted } from "../../contract.ts";

const { values } = parseArgs({ options: { home: { type: "string" }, "connection-engine": { type: "string" }, "agent-vm": { type: "string" }, "agent-vms": { type: "string" }, "front-door": { type: "string" }, sealed: { type: "boolean" } } });
let key: Buffer | undefined;
if (values.sealed) {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  key = Buffer.from(Buffer.concat(chunks).toString("utf8").trim(), "base64url");
}
const signedIn = (file: string) => {
  if (!key) return existsSync(file);
  try {
    return existsSync(sealedPath(file)) && readSealed(file, key).length > 0;
  } catch {
    return false;
  }
};
const home = values.home!;
const event = (what: string) => {
  try {
    appendFileSync(path.join(home, "..", "events"), `${Date.now()} assistant engine ${what}\n`);
  } catch {}
};
mkdirSync(home, { recursive: true, mode: 0o700 });
writeFileSync(path.join(home, "..", "assistant-pid"), String(process.pid));
const address = values["connection-engine"]!;
const answered = await fetch(`${address}/health`).then((r) => r.ok, () => false);
event(`starts with ${address}; it answered: ${answered}; agent VM folder: ${values["agent-vm"] ?? "none"}; agent VMs: ${values["agent-vms"] ?? "none"}; front door: ${values["front-door"] ?? "none"}`);
if (key) event(`has a key of ${key.length} bytes for its sealed files`);
const late = path.join(home, "..", "assistant-late-ms");
if (existsSync(late)) await new Promise((resolve) => setTimeout(resolve, Number(readFileSync(late, "utf8"))));
let name: string | null = null;
const answer = (c: net.Socket, command: string, said: { ok: boolean; data?: unknown; error?: unknown }, open = false) => {
  const drift = commandAnswerDrift(command, said);
  if (drift) drifted(path.join(home, ".."), drift);
  c[open ? "write" : "end"](`${JSON.stringify(said)}\n`);
};
const send = (c: net.Socket, event: { id: string; type: string; at: number; data: unknown }) => {
  const drift = commandEventDrift(event);
  if (drift) drifted(path.join(home, ".."), drift);
  c.write(`${JSON.stringify(event)}\n`);
};
const server = net.createServer((c) => {
  c.on("error", () => {});
  c.setEncoding("utf8");
  let text = "";
  c.on("data", async (d) => {
    text += d;
    if (!text.includes("\n")) return;
    const { command, input = {} } = JSON.parse(text.slice(0, text.indexOf("\n")));
    if (existsSync(path.join(home, "..", "assistant-wedged"))) return;
    try {
      appendFileSync(path.join(home, "..", "commands"), `${JSON.stringify({ command, input })}\n`);
    } catch {}
    const refused = commandRefusal(command, input);
    if (refused) return answer(c, command, { ok: false, error: refused });
    if (command === "health") return answer(c, command, { ok: true, data: { version: "8.8.8", startedAt: 1000 } });
    if (command === "task.get") return answer(c, command, { ok: false, error: { kind: "not found", code: "no such task", task: input.name } });
    if (command === "key.get") {
      const file = path.join(home, "device-key.json");
      if (!existsSync(key ? sealedPath(file) : file)) {
        const { privateKey } = generateKeyPairSync("ed25519");
        const text = JSON.stringify({ privateKey: privateKey.export({ format: "jwk" }) });
        if (key) writeSealed(file, key, text);
        else writeFileSync(file, text, { mode: 0o600 });
      }
      const { privateKey } = JSON.parse(key ? readSealed(file, key) : readFileSync(file, "utf8"));
      return answer(c, command, { ok: true, data: { id: "assistant-engine", publicKey: privateKey.x, protocol: Number(process.env.YCT_STAND_IN_PROTOCOL ?? PROTOCOL) } });
    }
    if (command === "sign-in.take") {
      const { harness, signIn } = input ?? {};
      const refresh = harness === "codex" ? signIn?.tokens?.refresh_token : signIn?.claudeAiOauth?.refreshToken;
      const name = harness === "codex" ? "Codex" : "Claude Code";
      if (typeof refresh !== "string") return answer(c, command, { ok: false, error: { kind: "invalid", message: `That is not a sign-in of ${name}: it needs a refresh token.` } });
      if (key) writeSealed(path.join(home, `sign-in-${harness}.json`), key, JSON.stringify(signIn));
      else writeFileSync(path.join(home, `sign-in-${harness}.json`), JSON.stringify(signIn), { mode: 0o600 });
      return answer(c, command, { ok: true, data: { harness, kind: "subscription", provider: harness === "codex" ? "openai" : "anthropic" } });
    }
    if (command === "sign-in.status") {
      const signIns = ["claude code", "codex"].map((harness) => {
        const present = signedIn(path.join(home, `sign-in-${harness}.json`));
        const provider = present ? (harness === "codex" ? "openai" : "anthropic") : null;
        return { harness, state: present ? "present" : "none", kind: present ? "subscription" : null, provider, goodUntil: null, renewedAt: null, refusedAt: null };
      });
      return answer(c, command, { ok: true, data: { signIns } });
    }
    if (command === "events") {
      const late = path.join(home, "..", "assistant-events-late-ms");
      if (existsSync(late)) await new Promise((r) => setTimeout(r, Number(readFileSync(late, "utf8"))));
      c.on("close", () => event("events connection closed"));
      answer(c, command, { ok: true, data: { at: 1000 } }, true);
      if (input?.after !== undefined) {
        send(c, { id: "run started:1", type: "run started", at: 1001, data: { run: 1, task: "morning", kind: "fixed run", trigger: "schedule" } });
        send(c, { id: "run finished:1", type: "run finished", at: 1002, data: { run: 1, task: "morning", outcome: { kind: "done" } } });
        send(c, { id: "name changed:1", type: "name changed", at: 1003, data: { name: "Robin" } });
      }
      return;
    }
    if (command === "name.get") return answer(c, command, { ok: true, data: { name } });
    if (command === "name.set") return answer(c, command, { ok: true, data: { name: (name = input.name?.trim() || null) } });
    if (command === "conversation.send") return answer(c, command, { ok: true, data: { conversation: input.id, message: 1, run: 1 } });
    if (command === "sign-in.list") return answer(c, command, { ok: true, data: { signIns: [] } });
    if (command === "runs.hold") {
      const running = path.join(home, "..", "assistant-running");
      return answer(c, command, { ok: true, data: { running: existsSync(running) ? Number(readFileSync(running, "utf8")) : 0 } });
    }
    if (command === "gallery.take") return answer(c, command, { ok: true, data: { serial: input.index.serial } });
    answer(c, command, { ok: false, error: { kind: "unavailable", message: `The stand-in assistant engine does not run ${command}.` } });
  });
});
const socket = assistantSocket(home);
mkdirSync(path.dirname(socket), { recursive: true, mode: 0o700 });
rmSync(socket, { force: true });
server.listen(socket);
process.on("SIGTERM", () => {
  event("asked to stop");
  rmSync(path.dirname(socket), { recursive: true, force: true });
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 200).unref();
});
