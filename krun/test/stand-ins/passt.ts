#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import net from "node:net";

const args = process.argv.slice(2);
const socket = args[args.indexOf("--socket") + 1]!;
writeFileSync(`${socket}.args`, JSON.stringify(args));
net.createServer().listen(socket);
