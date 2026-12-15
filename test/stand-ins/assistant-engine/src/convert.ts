import { appendFileSync, existsSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { home: { type: "string" }, seal: { type: "boolean" }, open: { type: "boolean" } } });
const chunks: Buffer[] = [];
for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
const key = Buffer.from(Buffer.concat(chunks).toString("utf8").trim(), "base64url");
const home = values.home!;
if (existsSync(path.join(home, "..", "assistant-convert-fails"))) {
  console.error("the stand-in's conversion fails");
  process.exit(1);
}
try {
  appendFileSync(path.join(home, "..", "events"), `${Date.now()} assistant engine converts ${values.seal ? "--seal" : "--open"} with a key of ${key.length} bytes\n`);
} catch {}
