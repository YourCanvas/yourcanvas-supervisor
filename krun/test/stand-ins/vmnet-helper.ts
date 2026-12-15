#!/usr/bin/env node
process.stdout.write(`${JSON.stringify({ vmnet_start_address: "192.168.64.1", vmnet_subnet_mask: "255.255.255.0" })}\n`);
setInterval(() => {}, 1 << 30);
