import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

const openssl = (args: string[]) => execFileSync("openssl", args, { stdio: "ignore" });

export function testAuthority(dir: string, label = "authority") {
  const at = path.join(dir, label);
  mkdirSync(at, { recursive: true });
  const ca = path.join(at, "ca.pem");
  const caKey = path.join(at, "ca-key.pem");
  openssl(["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-subj", "/CN=yourcanvas test authority",
    "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign", "-days", "2", "-keyout", caKey, "-out", ca]);
  let serial = 0;
  return {
    cert: readFileSync(ca, "utf8"),
    issue(name: string, files: { cert: string; key: string }): string {
      const n = ++serial;
      const key = path.join(at, `${n}-key.pem`);
      const csr = path.join(at, `${n}.csr`);
      const cert = path.join(at, `${n}.pem`);
      const ext = path.join(at, `${n}.ext`);
      writeFileSync(ext, `subjectAltName=DNS:${name}\nextendedKeyUsage=serverAuth\n`);
      openssl(["req", "-new", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-subj", `/CN=${name}`, "-keyout", key, "-out", csr]);
      openssl(["x509", "-req", "-in", csr, "-CA", ca, "-CAkey", caKey, "-set_serial", String(1000 + n), "-days", "2", "-extfile", ext, "-out", cert]);
      renameSync(key, files.key);
      renameSync(cert, files.cert);
      return readFileSync(files.cert, "utf8");
    },
  };
}
