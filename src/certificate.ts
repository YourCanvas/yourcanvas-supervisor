// ECDSA P-256 with SHA-256, which every browser takes.
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, X509Certificate } from "node:crypto";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { bits, commonName, ECDSA_SHA256, explicit, extension, integer, keyId, oid, octets, pem, seq, spki, tlv, utcTime } from "@yourcanvas/protocol/der";
import { homePaths } from "./home.ts";

const BASIC_CONSTRAINTS = "2.5.29.19";
const KEY_USAGE = "2.5.29.15";
const DIGITAL_SIGNATURE = 0x80;
const EXTENDED_KEY_USAGE = "2.5.29.37";
const SERVER_AUTHENTICATION = "1.3.6.1.5.5.7.3.1";

function altName(name: string): Buffer {
  const family = isIP(name);
  if (family === 4) return tlv(0x87, Buffer.from(name.split(".").map(Number)));
  if (family === 6) {
    const [head = "", tail = ""] = name.split("::");
    const groups = (s: string) => (s ? s.split(":") : []);
    const h = groups(head);
    const t = name.includes("::") ? groups(tail) : [];
    const all = [...h, ...Array(8 - h.length - t.length).fill("0"), ...t];
    return tlv(0x87, Buffer.concat(all.map((g) => Buffer.from(g.padStart(4, "0"), "hex"))));
  }
  return tlv(0x82, Buffer.from(name));
}

export function makeCertificate(names: string[], from = new Date(Date.now() - 3600_000)): { cert: string; key: string } {
  const until = new Date(Date.now() + 10 * 365 * 86_400_000);
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const subject = commonName("yourcanvas supervisor");
  const serial = randomBytes(16);
  serial[0] = (serial[0]! & 0x7f) | 0x01;
  const all = [...new Set(["localhost", "127.0.0.1", "::1", ...names])];
  const tbs = seq(
    explicit(0, integer(Buffer.from([2]))),
    integer(serial),
    ECDSA_SHA256,
    subject,
    seq(utcTime(from), utcTime(until)),
    subject,
    spki(publicKey),
    explicit(3, seq(
      extension(BASIC_CONSTRAINTS, true, seq()),
      extension(KEY_USAGE, true, bits(Buffer.from([DIGITAL_SIGNATURE]), 7)),
      extension(EXTENDED_KEY_USAGE, false, seq(oid(SERVER_AUTHENTICATION))),
      extension("2.5.29.17", false, seq(...all.map(altName))),
      extension("2.5.29.14", false, octets(keyId(publicKey))),
    )),
  );
  const der = seq(tbs, ECDSA_SHA256, bits(sign("sha256", tbs, { key: privateKey, dsaEncoding: "der" })));
  return { cert: pem(der), key: privateKey.export({ type: "pkcs8", format: "pem" }) as string };
}

export const fingerprintOf = (certPem: string) => new X509Certificate(certPem).fingerprint256.replace(/:/g, "").toLowerCase();

export function homeCertificate(home: string, names: string[]): { cert: string; key: string; fingerprint: string } {
  const paths = homePaths(home);
  if (!existsSync(paths.certificate) || !existsSync(paths.certificateKey)) {
    const made = makeCertificate(names);
    writeFileSync(paths.certificateKey, made.key, { mode: 0o600 });
    writeFileSync(paths.certificate, made.cert, { mode: 0o600 });
  }
  const cert = readFileSync(paths.certificate, "utf8");
  const key = readFileSync(paths.certificateKey, "utf8");
  if (!createPublicKey(createPrivateKey(key)).equals(new X509Certificate(cert).publicKey)) {
    throw new Error(`The front door's key does not belong to its certificate. Remove ${paths.certificate} and ${paths.certificateKey} to make a new pair; every client then pins the new fingerprint.`);
  }
  return { cert, key, fingerprint: fingerprintOf(cert) };
}

interface OwnFiles {
  cert: string;
  key: string;
}

export function ownCertificate(files: OwnFiles, name: string): { cert: string; key: string } {
  const read = (file: string) => {
    try {
      return readFileSync(file, "utf8");
    } catch (error) {
      throw new Error(`The front door's own certificate cannot be read: ${(error as NodeJS.ErrnoException).code === "ENOENT" ? "there is no" : "the supervisor may not read"} ${file}.`);
    }
  };
  const cert = read(files.cert);
  const key = read(files.key);
  let x509: X509Certificate;
  let publicKey;
  try {
    x509 = new X509Certificate(cert);
  } catch {
    throw new Error(`${files.cert} holds no certificate in PEM.`);
  }
  try {
    publicKey = createPublicKey(createPrivateKey(key));
  } catch {
    throw new Error(`${files.key} holds no private key in PEM.`);
  }
  if (!publicKey.equals(x509.publicKey)) throw new Error(`The key in ${files.key} does not belong to the certificate in ${files.cert}.`);
  if (!x509.checkHost(name)) throw new Error(`The certificate in ${files.cert} is not for ${name}, the first of frontDoor.names.`);
  if (Date.parse(x509.validTo) < Date.now()) throw new Error(`The certificate in ${files.cert} expired on ${new Date(x509.validTo).toISOString().slice(0, 10)}.`);
  if (Date.parse(x509.validFrom) > Date.now()) throw new Error(`The certificate in ${files.cert} is not valid until ${new Date(x509.validFrom).toISOString()}.`);
  return { cert, key };
}

export function watchOwnCertificate(files: OwnFiles, name: string, use: (pair: { cert: string; key: string }) => void, log: (line: string) => void, everyMs: number): () => void {
  const stamp = () => [files.cert, files.key].map((file) => {
    try {
      const s = statSync(file);
      return `${s.ino}:${s.size}:${s.mtimeMs}`;
    } catch {
      return "none";
    }
  }).join(" ");
  let last = stamp();
  let said = "";
  const timer = setInterval(() => {
    const now = stamp();
    if (now === last) return;
    try {
      use(ownCertificate(files, name));
      last = now;
      said = "";
      log("The front door's own certificate changed: it serves the new one now.");
    } catch (error) {
      const line = `The front door's own certificate changed, but it keeps serving the one it had: ${(error as Error).message}`;
      if (line !== said) log(line);
      said = line;
    }
  }, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}
