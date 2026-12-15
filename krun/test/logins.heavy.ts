import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { savedLogins } from "../../src/logins.ts";
import { engineClient, freePort, giveKeyList, holdsAny, hostWebmail, machineOptions, signInThroughView, start, testDir, testGallery, untilOffered, WEBMAIL_ORIGIN } from "./support.ts";

test("the engine in the machine asks the host's saved logins over vsock 5002, gets a field only for an allowed fill, once, and leaves no login on its disk", { timeout: 600_000 }, async (t) => {
  const dir = testDir(t, "yct-l-");
  const webmail = await hostWebmail(dir);
  t.after(() => webmail.close());
  const home = path.join(dir, "home");
  mkdirSync(home, { mode: 0o700 });
  const lines: string[] = [];
  const gallery = await testGallery(t, dir);
  const logins = savedLogins({ home, form: () => ({ sealed: false }), log: (l) => lines.push(l), gallery: gallery.fetcher });
  const socket = path.join(dir, "logins.sock");
  const port = await logins.serve(socket);
  t.after(() => port.close());
  const options = { ...machineOptions(dir, await freePort(), webmail), logins: socket, testGalleryKeys: [gallery.key] };
  const machine = await start(t, options);
  const { EngineClient, createKey } = await engineClient();
  const client = new EngineClient(machine.url, createKey());
  await giveKeyList(machine.url, client.key);
  await untilOffered(client);
  const [anna] = webmail.users;
  await client.json("POST", "/packages", { source: "webmail" });
  const signedIn = await signInThroughView(client, machine.url, anna!);
  assert.equal(signedIn.state, "signed in", JSON.stringify(signedIn));
  const account = { id: signedIn.account! };
  logins.save("save", account.id, anna!.email, anna!.password);

  const signIn = await client.json("POST", `/accounts/${account.id}/sign-in`);
  assert.deepEqual(signIn.fill, { username: true, password: true }, "the engine asked the host, through vsock 5002");
  let page: { host?: string } | undefined;
  for (let i = 0; i < 80 && page?.host !== new URL(WEBMAIL_ORIGIN).host; i++) {
    if (i) await sleep(250);
    page = (await client.json("GET", `/sign-ins/${signIn.id}`)).page;
  }
  assert.equal(page?.host, new URL(WEBMAIL_ORIGIN).host, "the engine knows the sign-in browser shows the webmail");
  const fill = (field: string) => client.call("POST", `/sign-ins/${signIn.id}/fill`, { field, account: account.id });
  const refused = await fill("username");
  assert.equal(refused.status, 409, "without a fill the host saw asked for, nothing");
  assert.match((await refused.json()).error, /gave no saved login/);
  logins.allow("phone", account.id, "username");
  assert.equal((await fill("username")).status, 200);
  assert.equal((await fill("username")).status, 409, "once per request");
  await sleep(3000);
  logins.allow("phone", account.id, "password");
  assert.equal((await fill("password")).status, 200);
  assert.deepEqual((await client.json("GET", `/sign-ins/${signIn.id}`)).fill, { username: true, password: false });
  await client.json("DELETE", `/sign-ins/${signIn.id}`);
  assert.deepEqual(await machine.stop(), { code: 0, signal: null });

  assert.equal(lines.filter((l) => l.startsWith("The connection engine was given")).length, 2);
  assert.equal(await holdsAny(options.data, [anna!.password]), false, "the data disk holds no password");
  assert.ok(!readFileSync(path.join(options.dir, "console.log"), "utf8").includes(anna!.password), "nor the engine's log");
  assert.equal(await holdsAny(options.data, [account.id]), true, "the search does find what is on the disk");
});
