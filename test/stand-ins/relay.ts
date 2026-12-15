import {
  DATA_ALPN, encodePhoneLine, encodeRelayMessage, FrameReader, readDataLine, readHomeMessage, ticketClaims, tunnelGreetingBytes, TUNNEL_ALPN,
  TUNNEL_EXPORTER_BYTES, TUNNEL_EXPORTER_LABEL, WANT_MS, type RelayMessage,
} from "@yourcanvas/protocol/connect";
import { verifyBytes } from "@yourcanvas/protocol/signing";
import { randomBytes, X509Certificate } from "node:crypto";
import net, { type AddressInfo } from "node:net";
import type { TestContext } from "node:test";
import tls from "node:tls";
import { makeCertificate } from "../../src/certificate.ts";
import { keyHash } from "../../src/connect.ts";

export async function standInRelay(t: TestContext, { phone = "203.0.113.7" } = {}) {
  const { cert, key } = makeCertificate(["localhost"]);
  const counts = { dialled: 0, greetings: 0, refused: 0, controls: 0, dataLines: 0, plainLines: 0, more: 0, pings: 0, tickets: 0, appBytes: 0, falseDataBytes: 0 };
  const issued = new Set<string>();
  const waiting: tls.TLSSocket[] = [];
  const all = new Set<net.Socket>();
  let control: tls.TLSSocket | undefined;
  let answerPings = true;
  const wanted = new Map<string, (s: tls.TLSSocket) => void>();
  const tokens = (n: number) => Array.from({ length: n }, () => {
    const token = randomBytes(32).toString("base64url");
    issued.add(token);
    return token;
  });
  const send = (m: RelayMessage) => control?.write(encodeRelayMessage(m));

  const tunnel = tls.createServer({ cert, key, ALPNProtocols: [TUNNEL_ALPN, DATA_ALPN], minVersion: "TLSv1.3" }, (sock) => {
    sock.on("error", () => {});
    if (sock.alpnProtocol === DATA_ALPN) return data(sock);
    counts.controls++;
    const reader = new FrameReader();
    let greeted = false;
    sock.on("data", async (chunk: Buffer) => {
      counts.appBytes += chunk.length;
      let frames;
      try {
        frames = reader.push(chunk).map(readHomeMessage);
      } catch {
        return void sock.destroy();
      }
      for (const m of frames) {
        if (m.type === "ticket") {
          counts.tickets++;
          const claims = ticketClaims(JSON.parse(Buffer.from(m.ticket.split(".")[1]!, "base64url").toString("utf8")));
          const exporter = sock.exportKeyingMaterial(TUNNEL_EXPORTER_BYTES, TUNNEL_EXPORTER_LABEL, Buffer.alloc(0));
          if (!(await verifyBytes(claims.cnf, tunnelGreetingBytes(exporter), m.proof))) {
            counts.refused++;
            sock.write(encodeRelayMessage({ type: "refused", code: "connect proof refused" }));
            return void sock.end();
          }
          if (greeted) {
            sock.write(encodeRelayMessage({ type: "ok", tokens: [] }));
            continue;
          }
          greeted = true;
          counts.greetings++;
          if (control && control !== sock) {
            control.write(encodeRelayMessage({ type: "bye", code: "replaced" }));
            control.end();
          }
          control = sock;
          sock.on("close", () => {
            if (control === sock) control = undefined;
            for (const w of waiting.splice(0)) w.destroy();
          });
          sock.write(encodeRelayMessage({ type: "ok", tokens: tokens(4) }));
        } else if (m.type === "more") {
          counts.more++;
          sock.write(encodeRelayMessage({ type: "tokens", tokens: tokens(m.count) }));
        } else if (m.type === "ping") {
          counts.pings++;
          if (answerPings) sock.write(encodeRelayMessage({ type: "pong" }));
        }
      }
    });
  });

  function data(sock: tls.TLSSocket): void {
    all.add(sock);
    sock.on("close", () => all.delete(sock));
    let head = Buffer.alloc(0);
    const onReadable = () => {
      let chunk: Buffer | null;
      while ((chunk = sock.read()) !== null) {
        head = Buffer.concat([head, chunk]);
        let line;
        try {
          line = readDataLine(head);
        } catch {
          return void sock.destroy();
        }
        if (!line) continue;
        sock.off("readable", onReadable);
        if (!issued.delete(line.token)) return void sock.destroy();
        counts.dataLines++;
        const want = wanted.get(line.token);
        if (want) {
          wanted.delete(line.token);
          return want(sock);
        }
        waiting.push(sock);
        sock.on("close", () => waiting.includes(sock) && waiting.splice(waiting.indexOf(sock), 1));
        return;
      }
    };
    sock.on("readable", onReadable);
  }

  const other = makeCertificate(["localhost"]);
  const falseRelay = tls.createServer({ cert: other.cert, key: other.key, ALPNProtocols: [DATA_ALPN], minVersion: "TLSv1.3" }, (sock) => {
    all.add(sock);
    sock.on("close", () => all.delete(sock));
    sock.on("error", () => {});
    sock.write(encodePhoneLine("198.51.100.66"));
    sock.on("data", (d: Buffer) => (counts.falseDataBytes += d.length));
  });
  let falseData = false;

  const homes = net.createServer((sock) => {
    all.add(sock);
    sock.on("close", () => all.delete(sock));
    sock.on("error", () => {});
    counts.dialled++;
    if (falseData && control) return void falseRelay.emit("connection", sock);
    let head = Buffer.alloc(0);
    const onReadable = () => {
      let chunk: Buffer | null;
      while ((chunk = sock.read()) !== null) {
        head = Buffer.concat([head, chunk]);
        try {
          if (!readDataLine(head)) continue;
        } catch {
          sock.off("readable", onReadable);
          sock.unshift(head);
          return void tunnel.emit("connection", sock);
        }
        counts.plainLines++;
        return void sock.destroy();
      }
    };
    sock.on("readable", onReadable);
  });

  const take = () => waiting.shift() ?? new Promise<tls.TLSSocket | undefined>((resolve) => {
    const [token] = tokens(1);
    const timer = setTimeout(() => (wanted.delete(token!), resolve(undefined)), WANT_MS);
    wanted.set(token!, (s) => (clearTimeout(timer), resolve(s)));
    if (control) send({ type: "want", token: token! });
  });
  const phones = net.createServer({ allowHalfOpen: true }, async (sock) => {
    all.add(sock);
    sock.on("close", () => all.delete(sock));
    sock.on("error", () => {});
    sock.pause();
    const home = await take();
    if (!home) return void sock.destroy();
    home.write(encodePhoneLine(phone));
    sock.pipe(home);
    home.pipe(sock);
    sock.resume();
  });

  const listen = (s: net.Server) => new Promise<number>((resolve) => s.listen(0, "127.0.0.1", () => resolve((s.address() as AddressInfo).port)));
  const port = await listen(homes);
  const phonePort = await listen(phones);
  t.after(() => {
    for (const s of all) s.destroy();
    control?.destroy();
    homes.close();
    phones.close();
  });
  return {
    port, phonePort, counts, cert,
    keyHash: keyHash(new X509Certificate(cert).publicKey),
    waiting: () => waiting.length,
    open: () => control !== undefined,
    close: () => control?.destroy(),
    bye: (code: "replaced" | "ticket ended") => {
      send({ type: "bye", code });
      control?.end();
    },
    silent: (on = true) => (answerPings = !on),
    falseData: (on = true) => (falseData = on),
    drop: () => waiting.shift()?.destroy(),
    down: () => {
      homes.close();
      for (const s of all) s.destroy();
      control?.destroy();
    },
    up: () => new Promise<void>((resolve) => homes.listen(port, "127.0.0.1", resolve)),
  };
}
