import { Refused } from "./signing.ts";
import { existsSync, unlinkSync } from "node:fs";
import net from "node:net";
import { answersSocket } from "./children.ts";
import { mayConnect } from "@yourcanvas/protocol/socket-folder";

type Handlers = Record<string, (fields: Record<string, unknown>, answered: Promise<void>) => Promise<unknown>>;

const MAX_REQUEST = 4096;

export function ask(socket: string, command: string, timeoutMs = 10_000, fields: Record<string, unknown> = {}): Promise<{ ok: boolean; answer?: unknown; error?: string; coded?: { code?: string } } | null> {
  if (!mayConnect(socket)) return Promise.resolve(null);
  return new Promise((resolve) => {
    let text = "";
    const c = net.connect(socket);
    c.setEncoding("utf8");
    c.setTimeout(timeoutMs, () => (c.destroy(), resolve(null)));
    c.on("connect", () => c.write(`${JSON.stringify({ ...fields, command })}\n`));
    c.on("data", (d) => (text += d));
    c.on("end", () => {
      try {
        resolve(JSON.parse(text));
      } catch {
        resolve(null);
      }
    });
    c.on("error", () => resolve(null));
  });
}

export async function serveControl(socket: string, handlers: Handlers, log: (line: string) => void): Promise<{ close(): Promise<void> }> {
  if (existsSync(socket)) {
    if (await answersSocket(socket)) throw new Error("Another supervisor is already running with this home.");
    unlinkSync(socket);
  }
  const open = new Set<net.Socket>();
  const server = net.createServer((conn) => {
    open.add(conn);
    conn.on("close", () => open.delete(conn));
    conn.on("error", () => {});
    let line = "";
    conn.setEncoding("utf8");
    conn.on("data", async (data) => {
      line += data;
      if (line.length > MAX_REQUEST) return conn.destroy();
      const end = line.indexOf("\n");
      if (end < 0) return;
      conn.removeAllListeners("data");
      let command: unknown;
      let fields: Record<string, unknown> = {};
      try {
        ({ command, ...fields } = JSON.parse(line.slice(0, end)));
      } catch {}
      const handle = typeof command === "string" && Object.hasOwn(handlers, command) ? handlers[command] : undefined;
      let reply: unknown;
      if (!handle) reply = { ok: false, error: `There is no command ${JSON.stringify(command ?? "")}.` };
      else {
        try {
          reply = { ok: true, answer: await handle(fields, new Promise<void>((r) => conn.once("close", r))) };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          log(`The command ${command} failed: ${message}`);
          reply = { ok: false, error: message, ...(error instanceof Refused && error.coded ? { coded: error.coded } : {}) };
        }
      }
      conn.end(`${JSON.stringify(reply)}\n`);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socket, resolve);
  });
  return {
    close: () =>
      new Promise<void>((resolve) => {
        for (const c of open) c.destroy();
        server.close(() => resolve());
      }),
  };
}
