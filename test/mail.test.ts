import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import tls from "node:tls";
import { test } from "node:test";
import { randomBytes } from "node:crypto";
import { sealedPath } from "@yourcanvas/protocol/sealed";
import { savedLogins } from "../src/logins.ts";
import { mailFile, mailStore } from "../src/mail.ts";
import { testDir } from "./support/home.ts";

function makeCert(dir: string, host: string) {
  const key = path.join(dir, `${host}.key`);
  const cert = path.join(dir, `${host}.crt`);
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", `/CN=${host}`,
    "-addext", `subjectAltName=DNS:${host}`,
    "-keyout", key, "-out", cert,
  ], { stdio: "ignore" });
  return { key: readFileSync(key, "utf8"), cert: readFileSync(cert, "utf8") };
}

function listen<T extends net.Server>(s: T): Promise<number> {
  return new Promise((resolve, reject) => {
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => resolve((s.address() as net.AddressInfo).port));
  });
}

test("mailStore saves, lists without password, seals, rejects private IPs and cleans on forget/keepOnly", async (t) => {
  const home = testDir(t);
  const key = randomBytes(32);
  let sealed = false;
  const store = mailStore({ home, form: () => (sealed ? { sealed: true, key } : { sealed: false }), log: () => {}, lookup: async () => ["127.0.0.1"] });
  const input = {
    imap: { host: "imap.example.test", port: 993 },
    smtp: { host: "smtp.example.test", port: 465 },
    address: "ada@example.test",
    username: "ada@example.test",
    password: "app-password-secret",
  };
  const saved = store.save("save", "acc-1", input);
  assert.equal(saved.account, "acc-1");
  assert.equal("password" in saved, false);
  assert.equal(store.list().length, 1);
  assert.equal(existsSync(mailFile(home)), true);

  await assert.rejects(() => store.check(input), (err: any) => err.coded?.code === "mail refused address");

  sealed = true;
  store.save("replace", "acc-1", { ...input, password: "new-secret" });
  assert.equal(existsSync(mailFile(home)), false);
  assert.equal(existsSync(sealedPath(mailFile(home))), true);
  assert.equal(store.list().length, 1);

  assert.deepEqual(store.keepOnly([], Date.now() + 1000), ["acc-1"]);
  assert.equal(store.list().length, 0);
});

test("mail binary bridge authenticates IMAP TLS + SMTP STARTTLS on host, preserves raw non-UTF8 bytes and rejects pre-auth guest bytes", async (t) => {
  const home = testDir(t);
  const certs = makeCert(home, "mail.example.test");
  const expectedAuth = Buffer.from("\0ada@example.test\0secret-pw", "utf8").toString("base64");
  const rawBinaryPayload = Buffer.from([0x2a, 0x20, 0x31, 0x20, 0x46, 0x45, 0x54, 0x43, 0x48, 0x20, 0x80, 0xff, 0xfe, 0x0d, 0x0a]);

  const imapServer = tls.createServer({ key: certs.key, cert: certs.cert }, (s) => {
    s.write("* OK [CAPABILITY IMAP4rev1 SASL-IR AUTH=PLAIN] Ready\r\n");
    let buf = "";
    s.on("data", (chunk: Buffer) => {
      buf += chunk.toString("latin1");
      while (buf.includes("\r\n")) {
        const i = buf.indexOf("\r\n");
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (line === `H2 AUTHENTICATE PLAIN ${expectedAuth}`) {
          s.write(Buffer.concat([Buffer.from("H2 OK [CAPABILITY IMAP4rev1 MOVE UIDPLUS] Logged in\r\n"), rawBinaryPayload]));
        } else if (line.startsWith("C1 ")) {
          s.write("C1 OK Done\r\n");
        } else if (line.startsWith("H3 LOGOUT")) {
          s.end("* BYE\r\nH3 OK\r\n");
        }
      }
    });
  });
  const imapPort = await listen(imapServer);
  t.after(() => imapServer.close());

  const smtpServer = net.createServer((plain) => {
    plain.write("220 mail.example.test ESMTP\r\n");
    let buf = "";
    const onPlain = (chunk: Buffer) => {
      buf += chunk.toString("latin1");
      while (buf.includes("\r\n")) {
        const i = buf.indexOf("\r\n");
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (line.startsWith("EHLO ")) plain.write("250-mail.example.test\r\n250 STARTTLS\r\n");
        else if (line === "STARTTLS") {
          plain.off("data", onPlain);
          plain.write("220 Ready for TLS\r\n");
          const secure = new tls.TLSSocket(plain, { isServer: true, key: certs.key, cert: certs.cert });
          let sbuf = "";
          secure.on("data", (sc: Buffer) => {
            sbuf += sc.toString("latin1");
            while (sbuf.includes("\r\n")) {
              const j = sbuf.indexOf("\r\n");
              const sline = sbuf.slice(0, j);
              sbuf = sbuf.slice(j + 2);
              if (sline.startsWith("EHLO ")) secure.write("250-mail.example.test\r\n250-AUTH PLAIN\r\n250-8BITMIME\r\n250 SIZE 1000000\r\n");
              else if (sline === `AUTH PLAIN ${expectedAuth}`) secure.write("235 Auth OK\r\n");
              else if (sline === "NOOP") secure.write("250 OK\r\n");
              else if (sline === "QUIT") secure.end("221 Bye\r\n");
            }
          });
        }
      }
    };
    plain.on("data", onPlain);
  });
  const smtpPort = await listen(smtpServer);
  t.after(() => smtpServer.close());

  const mail = mailStore({
    home,
    form: () => ({ sealed: false }),
    log: () => {},
    lookup: async () => ["203.0.113.10"],
    kindOf: () => undefined,
    ca: certs.cert,
    connectTo: (_ip, port) => ({ host: "127.0.0.1", port: port === 993 ? imapPort : smtpPort }),
  });

  const cred = {
    imap: { host: "mail.example.test", port: 993 },
    smtp: { host: "mail.example.test", port: 587 },
    address: "ada@example.test",
    username: "ada@example.test",
    password: "secret-pw",
  };
  const checked = await mail.check(cred);
  assert.equal(checked.ok, true);
  assert.ok(checked.smtp.ehlo.includes("8BITMIME"));

  mail.save("save", "acc-mail", cred);
  const logins = savedLogins({ home, form: () => ({ sealed: false }), log: () => {}, mail });
  const sock = path.join(home, "logins.sock");
  const srv = await logins.serve(sock);
  t.after(() => srv.close());

  await new Promise<void>((resolve) => {
    const c = net.connect(sock);
    c.on("connect", () => c.write('{"ask":"mail","account":"acc-mail","service":"imap","expectedHost":"mail.example.test","expectedPort":993}\nC1 NOOP\r\n'));
    let got = Buffer.alloc(0);
    c.on("data", (d: Buffer) => (got = Buffer.concat([got, d])));
    c.on("close", () => {
      assert.equal(got.length, 0, "pre-auth bytes after header must abort bridge");
      resolve();
    });
  });

  await new Promise<void>((resolve) => {
    const c = net.connect(sock);
    c.on("connect", () => c.write('{"ask":"mail","account":"acc-mail","service":"imap","expectedHost":"evil.example.test","expectedPort":993}\n'));
    let got = "";
    c.on("data", (d) => (got += d.toString("utf8")));
    c.on("close", () => {
      assert.equal(JSON.parse(got).code, "mail config invalid");
      resolve();
    });
  });

  await new Promise<void>((resolve, reject) => {
    const c = net.connect(sock);
    c.on("error", reject);
    c.on("connect", () => c.write('{"ask":"mail","account":"acc-mail","service":"imap","expectedHost":"mail.example.test","expectedPort":993}\n'));
    let buf = Buffer.alloc(0);
    let headerParsed = false;
    c.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (!headerParsed) {
        const idx = buf.indexOf(0x0a);
        if (idx < 0) return;
        const header = JSON.parse(buf.subarray(0, idx).toString("utf8"));
        assert.equal(header.ok, true);
        assert.ok(header.capabilities.includes("MOVE"));
        buf = buf.subarray(idx + 1);
        headerParsed = true;
      }
      if (buf.length >= rawBinaryPayload.length) {
        assert.deepEqual(buf.subarray(0, rawBinaryPayload.length), rawBinaryPayload, "non-UTF8 trailing bytes must survive intact");
        c.write("C1 NOOP\r\n");
      }
      if (buf.subarray(rawBinaryPayload.length).toString("latin1").includes("C1 OK Done\r\n")) {
        c.end();
        resolve();
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    const c = net.connect(sock);
    c.on("error", reject);
    c.on("connect", () => c.write('{"ask":"mail","account":"acc-mail","service":"smtp","expectedHost":"mail.example.test","expectedPort":587,"mode":"write"}\n'));
    let buf = Buffer.alloc(0);
    let headerParsed = false;
    c.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (!headerParsed) {
        const idx = buf.indexOf(0x0a);
        if (idx < 0) return;
        const header = JSON.parse(buf.subarray(0, idx).toString("utf8"));
        assert.equal(header.ok, true);
        assert.ok(header.ehlo.includes("8BITMIME"));
        buf = buf.subarray(idx + 1);
        headerParsed = true;
        c.write("NOOP\r\n");
        return;
      }
      if (buf.toString("latin1").includes("250 OK\r\n")) {
        c.write("QUIT\r\n");
        c.end();
        resolve();
      }
    });
  });
});

test("bridge normalizes mixed-case expectedHost and holds concurrency slots until abandoned handshakes settle", async (t) => {
  const home = testDir(t);
  const releaseLookups: Array<() => void> = [];
  const store = mailStore({
    home,
    form: () => ({ sealed: false }),
    log: () => {},
    kindOf: () => undefined,
    lookup: () => new Promise<string[]>((resolve) => {
      releaseLookups.push(() => resolve(["127.0.0.1"]));
    }),
  });
  store.save("save", "acc-c", {
    imapHost: "Mail.Example.Test",
    imapPort: 993,
    smtpHost: "SMTP.Example.Test",
    smtpPort: 465,
    address: "a@example.test",
    password: "pw",
  });
  const sock = path.join(home, "logins.sock");
  const logins = savedLogins({ home, form: () => ({ sealed: false }), log: () => {}, mail: store });
  const server = await logins.serve(sock);
  t.after(() => server.close());

  for (let i = 0; i < 2; i++) {
    await new Promise<void>((resolve) => {
      const c = net.connect(sock, () => {
        c.write('{"ask":"mail","account":"acc-c","service":"imap","expectedHost":"MAIL.Example.TEST","expectedPort":993}\n', () => {
          setTimeout(() => { c.destroy(); resolve(); }, 15);
        });
      });
    });
  }
  for (let i = 0; i < 50 && releaseLookups.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(releaseLookups.length, 2);

  const third = await new Promise<string>((resolve) => {
    const c = net.connect(sock, () => {
      c.write('{"ask":"mail","account":"acc-c","service":"imap","expectedHost":"mail.example.test","expectedPort":993}\n');
    });
    let out = "";
    c.on("data", (d: Buffer) => (out += d.toString("utf8")));
    c.on("end", () => resolve(out));
  });
  assert.match(third, /Too many mail connections/);

  for (const fn of releaseLookups) fn();
});

test("a write bridge may send more and wait longer than a read bridge: a forward carries the original whole, and the server may take a while to accept it", async (t) => {
  const home = testDir(t);
  const certs = makeCert(home, "mail.example.test");
  const imapServer = tls.createServer({ key: certs.key, cert: certs.cert }, (s) => {
    s.write("* OK [CAPABILITY IMAP4rev1 SASL-IR AUTH=PLAIN] Ready\r\n");
    let buf = "";
    s.on("data", (chunk: Buffer) => {
      buf += chunk.toString("latin1");
      while (buf.includes("\r\n")) {
        const line = buf.slice(0, buf.indexOf("\r\n"));
        buf = buf.slice(line.length + 2);
        if (line.startsWith("H2 AUTHENTICATE")) s.write("H2 OK Logged in\r\n");
        else if (line.startsWith("C1 ")) s.write("C1 OK Done\r\n");
        else if (line.startsWith("C2 ")) setTimeout(() => s.write("C2 OK Done\r\n"), 300);
      }
    });
    s.on("error", () => {});
  });
  const imapPort = await listen(imapServer);
  t.after(() => imapServer.close());
  const mail = mailStore({
    home,
    form: () => ({ sealed: false }),
    log: () => {},
    lookup: async () => ["203.0.113.10"],
    kindOf: () => undefined,
    ca: certs.cert,
    connectTo: () => ({ host: "127.0.0.1", port: imapPort }),
    limits: { maxOutBytes: 64, maxWriteOutBytes: 4096, idleMs: 100, writeIdleMs: 2000 },
  });
  mail.save("save", "acc-mail", { imapHost: "mail.example.test", imapPort: 993, smtpHost: "mail.example.test", smtpPort: 465, address: "ada@example.test", password: "pw" });
  const logins = savedLogins({ home, form: () => ({ sealed: false }), log: () => {}, mail });
  const sock = path.join(home, "logins.sock");
  const srv = await logins.serve(sock);
  t.after(() => srv.close());

  const send = (mode: "read" | "write", command: string) => new Promise<string>((resolve) => {
    const c = net.connect(sock, () => c.write(`{"ask":"mail","account":"acc-mail","service":"imap","expectedHost":"mail.example.test","expectedPort":993,"mode":"${mode}"}\n`));
    let out = "";
    let sent = false;
    c.on("data", (d: Buffer) => {
      out += d.toString("latin1");
      if (!sent && out.includes("\n")) {
        sent = true;
        c.write(command);
      }
      if (/C\d OK/.test(out)) c.end();
    });
    c.on("close", () => resolve(out));
    c.on("error", () => {});
  });
  const big = (tag: string) => `${tag} APPEND "Drafts" {200}\r\n${"x".repeat(200)}\r\n`;
  assert.doesNotMatch(await send("read", big("C1")), /C1 OK/, "a read bridge stops past its 2 MiB (here 64 bytes) out");
  assert.doesNotMatch(await send("read", "C2 NOOP\r\n"), /C2 OK/, "a read bridge stops after 20 s (here 100 ms) quiet");
  assert.match(await send("write", big("C2")), /C2 OK Done/, "a write bridge takes 16 MiB (here 4096 bytes) out and waits 75 s (here 2 s) quiet");
});
