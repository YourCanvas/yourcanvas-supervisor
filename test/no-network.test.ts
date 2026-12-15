import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { outside } from "./support/sandbox.ts";

test("a test that reaches a site outside this computer fails with the host and a hint", async () => {
  await assert.rejects(fetch("https://example.com/"), (error: Error) => {
    assert.match(String((error.cause as Error)?.message), /example\.com .*outside this computer; use a stand-in/);
    return true;
  });
  await assert.rejects(fetch("http://93.184.215.14/"), (error: Error) => (error.cause as Error)?.message === outside("93.184.215.14").message);
});

test("a server on this computer still answers", async () => {
  const server = createServer((_, response) => response.end("here")).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  try {
    const response = await fetch(`http://localhost:${(server.address() as AddressInfo).port}/`);
    assert.equal(await response.text(), "here");
  } finally {
    server.close();
  }
});
