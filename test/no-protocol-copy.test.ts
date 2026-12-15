import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

const ROOT = path.resolve(import.meta.dirname, "..");
const PROTOCOL = path.join(ROOT, "node_modules", "@yourcanvas", "protocol");

function protocolNames(): Set<string> {
  const { exports } = JSON.parse(readFileSync(path.join(PROTOCOL, "package.json"), "utf8")) as { exports: Record<string, string | { types?: string }> };
  const names = new Set<string>();
  for (const entry of Object.values(exports)) {
    const types = typeof entry === "object" ? entry.types : undefined;
    if (!types) continue;
    const text = readFileSync(path.join(PROTOCOL, types), "utf8");
    for (const m of text.matchAll(/^export (?:declare )?(?:async )?(?:function\*?|const|let|var|class|interface|type|enum) ([A-Za-z_$][\w$]*)/gm)) names.add(m[1]!);
    for (const m of text.matchAll(/^export (?:type )?\{([^}]*)\}/gm)) {
      for (const part of m[1]!.split(",")) {
        const name = part.trim().split(/\s+as\s+/).pop()!.replace(/^type\s+/, "");
        if (name) names.add(name);
      }
    }
  }
  return names;
}

export function declared(text: string): string[] {
  return [...text.matchAll(/^(?:export )?(?:declare )?(?:async )?(?:function\*?|const|let|var|class|interface|type|enum) ([A-Za-z_$][\w$]*)/gm)].map((m) => m[1]!);
}

const SAME_WORD: Record<string, string> = {
  "src/account.ts: Account": "the Your Canvas account here; the protocol's is a connection engine account (contracts/connection-engine)",
  "src/connect.ts: FORMAT": "connect.json's format; the protocol's is a widget's (widget/upgrade)",
  "src/gallery-likes.ts: Answer": "the gallery service's answer; the protocol's is a widget's (widget/widgets)",
  "src/logins.ts: Field": "a saved login's field; the protocol's is a source format's (format/types)",
  "src/logins.ts: MAX_VALUE": "a saved login's longest value; the protocol's is a widget value's (widget/resolve)",
  "src/mcp-oauth.ts: address": "an OAuth metadata address; the protocol's is a template's (format/templates)",
  "src/server-package.ts: isAddress": "a --from that is an address; the protocol's is a template's (format/templates)",
  "src/service.ts: UNIT": "the systemd unit's name; the protocol's is a widget grid's (widget/grid)",
  "src/setup.ts: Check": "a set-up check; the protocol's is a task's (contracts/task)",
  "src/signing.ts: signatureHeaders": "a wrapper that signs with a KeyObject through the protocol's signedHeaders",
};

test("src/ and krun/ declare no name the protocol package exports: shared code is imported, never copied", () => {
  const names = protocolNames();
  assert.ok(names.has("signatureHeaders") && names.has("Coded"), "the protocol's exports were read");
  const files = [
    ...readdirSync(path.join(ROOT, "src"), { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts")).map((f) => path.join("src", f)),
    ...readdirSync(path.join(ROOT, "krun")).filter((f) => f.endsWith(".ts")).map((f) => path.join("krun", f)),
  ];
  const copies = files.flatMap((file) => declared(readFileSync(path.join(ROOT, file), "utf8")).filter((name) => names.has(name)).map((name) => `${file}: ${name}`));
  assert.deepEqual(copies.filter((copy) => !Object.hasOwn(SAME_WORD, copy)), []);
  assert.deepEqual(Object.keys(SAME_WORD).filter((same) => !copies.includes(same)), [], "an exception no longer needed");
});
