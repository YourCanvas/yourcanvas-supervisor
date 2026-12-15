import assert from "node:assert/strict";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import tls from "node:tls";
import { makeCertificate } from "../src/certificate.ts";
import { homePaths } from "../src/home.ts";
import { startSupervisor } from "../src/supervisor.ts";
import { testConfiguration, testDir, until } from "./support/home.ts";
import { standInMachine } from "./support/stand-in-machine.ts";
import { testAuthority } from "./support/test-authority.ts";

const NAME = "home.test";

function own(t: TestContext) {
  const dir = testDir(t);
  const files = { cert: path.join(dir, "fullchain.pem"), key: path.join(dir, "privkey.pem") };
  const authority = testAuthority(dir);
  return { dir, files, authority, home: path.join(dir, "home") };
}

async function started(t: TestContext, o: ReturnType<typeof own>) {
  const configuration = testConfiguration(o.dir, { names: [NAME], ...o.files });
  const supervisor = await startSupervisor({ home: o.home, configuration, machine: standInMachine(o.dir), ownCertificateMs: 50 });
  t.after(() => supervisor.stop());
  return { supervisor, port: configuration.frontDoor.port, log: () => readFileSync(homePaths(o.home).log, "utf8") };
}

function notYet(o: ReturnType<typeof own>, from: Date): string {
  const { cert, key } = makeCertificate([NAME], from);
  writeFileSync(`${o.files.key}.new`, key);
  writeFileSync(`${o.files.cert}.new`, cert);
  renameSync(`${o.files.key}.new`, o.files.key);
  renameSync(`${o.files.cert}.new`, o.files.cert);
  return cert;
}

function shown(port: number, ca: string, servername = NAME): Promise<{ pem: string; authorized: boolean; error?: string }> {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host: "127.0.0.1", port, servername, ca, rejectUnauthorized: false });
    socket.once("error", reject);
    socket.once("secureConnect", () => {
      const cert = socket.getPeerX509Certificate()!;
      const error = socket.authorizationError?.toString() ?? tls.checkServerIdentity(servername, socket.getPeerCertificate())?.message;
      resolve({ pem: cert.toString(), authorized: socket.authorized && !error, error });
      socket.destroy();
    });
  });
}

test("with a certificate of its own the front door serves it, makes no self-signed one, and its pairing link says trust=ca with the host name", async (t) => {
  const o = own(t);
  const pem = o.authority.issue(NAME, o.files);
  const { supervisor, port, log } = await started(t, o);
  const got = await shown(port, o.authority.cert);
  assert.equal(got.pem.trim(), pem.trim());
  assert.ok(got.authorized, String(got.error));
  assert.ok(!existsSync(homePaths(o.home).certificate), "no self-signed certificate is made");
  assert.match(await supervisor.pairingLink(), new RegExp(`^https://home\\.test:${port}/#code=[A-Z0-9]{5}(?:-[A-Z0-9]{5}){3}&trust=ca$`));
  assert.deepEqual((await supervisor.state()).frontDoor, { address: `https://${NAME}:${port}`, certificate: null, connect: null });
  assert.match(log(), new RegExp(`The front door listens on loopback, port ${port}, with its own certificate for home\\.test\\.`));
});

test("a renewed certificate is served without a restart and logged; a pair that does not check out is logged and the one served stays", async (t) => {
  const o = own(t);
  const first = o.authority.issue(NAME, o.files);
  const { port, log } = await started(t, o);
  const renewed = o.authority.issue(NAME, o.files);
  assert.notEqual(renewed, first);
  await until(async () => (await shown(port, o.authority.cert)).pem.trim() === renewed.trim());
  assert.ok((await shown(port, o.authority.cert)).authorized);
  assert.match(log(), /The front door's own certificate changed: it serves the new one now\./);

  const other = path.join(o.dir, "other");
  o.authority.issue(NAME, { cert: path.join(o.dir, "other-cert.pem"), key: other });
  writeFileSync(o.files.key, readFileSync(other));
  await until(() => log().includes("keeps serving the one it had"));
  assert.match(log(), /The front door's own certificate changed, but it keeps serving the one it had: The key in .*privkey\.pem does not belong to the certificate in .*fullchain\.pem\./);
  assert.equal((await shown(port, o.authority.cert)).pem.trim(), renewed.trim());
  assert.ok(!log().includes("PRIVATE KEY"), "no key in the log");
});

test("a renewal that is not valid yet waits: the one served stays, said once, until the new one is valid", async (t) => {
  const o = own(t);
  const first = o.authority.issue(NAME, o.files);
  const { port, log } = await started(t, o);
  // A certificate's times are whole seconds.
  const renewed = notYet(o, new Date(Date.now() + 3_000));
  await until(() => log().includes("keeps serving the one it had"));
  assert.equal((await shown(port, o.authority.cert)).pem.trim(), first.trim());
  await until(async () => (await shown(port, o.authority.cert)).pem.trim() === renewed.trim());
  assert.equal(log().match(/The certificate in .*fullchain\.pem is not valid until \S+\./g)?.length, 1, log());
  assert.match(log(), /The front door's own certificate changed: it serves the new one now\./);
});

test("a certificate of its own that will not do refuses the start in one sentence", async (t) => {
  const o = own(t);
  const refused = async (words: RegExp) => {
    const configuration = testConfiguration(o.dir, { names: [NAME], ...o.files });
    await assert.rejects(startSupervisor({ home: o.home, configuration, machine: standInMachine(o.dir) }), (e: Error) => words.test(e.message) && !e.message.includes("\n"));
  };
  await refused(/^The front door's own certificate cannot be read: there is no .*fullchain\.pem\.$/);
  o.authority.issue("elsewhere.test", o.files);
  await refused(/^The certificate in .*fullchain\.pem is not for home\.test, the first of frontDoor\.names\.$/);
  o.authority.issue(NAME, o.files);
  writeFileSync(o.files.key, readFileSync(path.join(o.dir, "authority", "ca-key.pem")));
  await refused(/^The key in .*privkey\.pem does not belong to the certificate in .*fullchain\.pem\.$/);
  writeFileSync(o.files.cert, "not a certificate");
  await refused(/^.*fullchain\.pem holds no certificate in PEM\.$/);
  notYet(o, new Date(Date.now() + 3_600_000));
  await refused(/^The certificate in .*fullchain\.pem is not valid until \S+\.$/);
});

test("without one, the home's self-signed certificate and certificate=<fingerprint> in the pairing link, as before", async (t) => {
  const dir = testDir(t);
  const home = path.join(dir, "home");
  const configuration = testConfiguration(dir, { names: [NAME] });
  const supervisor = await startSupervisor({ home, configuration, machine: standInMachine(dir) });
  t.after(() => supervisor.stop());
  assert.match(await supervisor.pairingLink(), /&certificate=[0-9a-f]{64}$/);
  assert.match(String((await supervisor.state()).frontDoor.certificate), /^[0-9a-f]{64}$/);
});
