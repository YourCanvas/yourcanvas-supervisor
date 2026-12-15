#!/usr/bin/env node
import { appendFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    root: { type: "string" }, data: { type: "string" }, engine: { type: "string" }, api: { type: "string" }, control: { type: "string" },
    console: { type: "string" }, cpus: { type: "string" }, memory: { type: "string" }, net: { type: "string" },
    import: { type: "string" }, out: { type: "string" }, "host-service": { type: "string", multiple: true },
    env: { type: "string", multiple: true }, "watch-stdin": { type: "boolean" },
  },
});
writeFileSync(`${values.console}.args`, JSON.stringify(process.argv.slice(2)));
const env = Object.fromEntries((values.env ?? []).map((e) => [e.slice(0, e.indexOf("=")), e.slice(e.indexOf("=") + 1)]));
const stop = (why: string) => {
  appendFileSync(values.console!, `stopped (${why})\n`);
  process.exit(0);
};
if (process.env.YCM_STAND_IN_BUSY) {
  process.stderr.write("libkrun: a line of its own\n");
  if (process.env.YCM_STAND_IN_BUSY !== "silent") process.stderr.write(`yce-machine-launch: the data disk ${values.data} is in use by another engine machine\n`);
  process.exit(3);
}
process.on("SIGTERM", () => stop("TERM"));
if (values["watch-stdin"]) process.stdin.on("end", () => stop("stdin")).resume();
const late = Number(process.env.YCM_STAND_IN_LATE_MS ?? 0);
setTimeout(() => {
  http.createServer((req, res) => res.end(req.url === "/env" ? JSON.stringify(env) : "{}")).listen(values.api);
  net.createServer((c) => c.once("data", () => c.end("?\n"))).listen(values.control);
}, late);
