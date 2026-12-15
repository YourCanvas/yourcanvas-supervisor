import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { CHROME, CLIENT_REPO, WEBMAIL_ORIGIN, webmailServer } from "../../krun/test/support.ts";

const HOST = process.env.YCE_PI_HOST;
const DIR = process.env.YCE_PI_DIR ?? "yourcanvas";

function piHost(names: string) {
  const command = `. ${DIR}/env.sh && client=$(cd ${DIR}/client && pwd) && cd ${DIR}/yourcanvas-supervisor && exec node test/heavy/pi-host.ts --names ${names} --client "$client"`;
  const child = spawn("ssh", ["-T", HOST!, command], { stdio: ["pipe", "pipe", "inherit"] });
  const lines = createInterface({ input: child.stdout! })[Symbol.asyncIterator]();
  const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
  return {
    exited,
    async next(): Promise<any> {
      const { value, done } = await lines.next();
      if (done) throw new Error("The server's half ended.");
      const line = JSON.parse(value);
      if (line.error) throw new Error(`On the server: ${line.error}`);
      return line;
    },
    send: (word: string) => child.stdin!.write(`${word}\n`),
    async end() {
      if (child.exitCode === null) child.stdin!.end("end\n");
      await exited;
    },
  };
}

test("from this Mac over the home network: pair, sign in through the view, a read, a task, an approval, and a restart that keeps them", { skip: !HOST && "YCE_PI_HOST names no server", timeout: 1_200_000 }, async (t) => {
  const address = execFileSync("ssh", ["-G", HOST!], { encoding: "utf8" }).match(/^hostname (\S+)$/m)![1]!;
  const names = process.env.YCE_PI_NAMES ?? `${HOST}.local,${address}`;
  const server = piHost(names);
  t.after(() => server.end());
  const first = await server.next();
  t.diagnostic(`the supervisor on ${HOST}: both engines running ${first.started} ms after its start`);
  const link = new URL(first.link);
  assert.equal(link.hostname, names.split(",")[0], "the link names the server as the home network knows it");

  const { chromium } = await import(path.join(CLIENT_REPO, "node_modules/playwright-core/index.mjs"));
  const profile = mkdtempSync(path.join(os.homedir(), ".cache", "yct-pi-chrome-"));
  const browser = await chromium.launchPersistentContext(profile, {
    executablePath: CHROME, headless: true, ignoreHTTPSErrors: true, viewport: { width: 1400, height: 1000 },
  });
  // The hooks run in the order they were added: the browser closes before its profile goes.
  t.after(() => browser.close());
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const page = browser.pages()[0] ?? await browser.newPage();
  const origin = link.origin;
  await run(page, process.env.YCE_PI_SHOTS, async () => {
    await page.addInitScript(() => (localStorage.setItem("yourcanvas-tour", "seen"), localStorage.setItem("yourcanvas-widget-menu-told", "seen")));
    // Its error would name the link, and with it the pairing code: a sentence of its own instead.
    await page.goto(link.href).catch(() => {
      throw new Error("The browser could not open the pairing link.");
    });
    await page.locator(".intro[data-paired]").waitFor({ timeout: 60_000 });

    await page.goto(`${origin}/#/sources/all`);
    const card = page.locator(".src-card").filter({ has: page.locator(".open", { hasText: /^Test webmail$/ }) });
    const listed = await card.waitFor({ timeout: 30_000 }).then(() => true, () => false);
    assert.ok(listed, "the client lists the Test webmail: the server's test gallery reached its connection engine");
    await card.getByRole("button", { name: "Add Test webmail" }).click();
    await card.getByRole("button", { name: "Sign in to Test webmail" }).click();
    const ask = page.getByRole("dialog", { name: "Add an account" });
    await ask.getByRole("textbox", { name: "server" }).fill(WEBMAIL_ORIGIN);
    await ask.getByRole("button", { name: "Sign in" }).click();
    const [anna] = (await webmailServer()).WEBMAIL_USERS;
    const layer = page.getByRole("dialog", { name: "Sign in to Test webmail" });
    const canvas = layer.locator("canvas");
    await canvas.waitFor({ timeout: 60_000 });
    const drawn = () => canvas.evaluate((c: HTMLCanvasElement) => {
      if (!c.width) return false;
      const d = c.getContext("2d")!.getImageData(0, 0, c.width, c.height).data;
      for (let i = 4; i < d.length; i += 4 * 97) if (d[i] !== d[0]) return true;
      return false;
    });
    for (let i = 0; i < 240 && !(await drawn()); i++) await sleep(250);
    assert.ok(await drawn(), "the view shows the sign-in browser");
    await sleep(2000);
    await canvas.click();
    await sleep(300);
    await page.keyboard.press("Tab");
    await sleep(300);
    await page.keyboard.type(anna.email, { delay: 40 });
    await page.keyboard.press("Tab");
    await sleep(300);
    await page.keyboard.type(anna.password, { delay: 40 });
    await page.keyboard.press("Enter");
    await sleep(4000);
    await layer.getByRole("button", { name: "I'm signed in" }).click();
    await layer.getByText("You're signed in as anna@webmail.test.").waitFor({ timeout: 120_000 });
    await layer.getByRole("button", { name: "Done" }).click();
    await page.goto(`${origin}/#/sources`);
    const added = page.locator('a[href^="#/sources/"]', { hasText: "anna@webmail.test" }).first();
    const account = decodeURIComponent((await added.getAttribute("href", { timeout: 30_000 }))!.replace("#/sources/", ""));
    server.send(`account ${account}`);
    await server.next();

    const tryRead = async () => {
      await page.goto(`${origin}/#/sources/${encodeURIComponent(account)}`);
      await page.locator(".src-read").filter({ has: page.getByText("List inbox", { exact: true }) }).getByRole("button", { name: "Test", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "Test “List inbox”" });
      await dialog.getByRole("button", { name: "Test", exact: true }).click();
      await dialog.getByRole("status").getByText("It works. This is what it just read from anna@webmail.test.").waitFor({ timeout: 120_000 });
      await dialog.getByRole("button", { name: "Close", exact: true }).last().click();
    };
    await tryRead();

    await page.goto(`${origin}/#/tasks`);
    await page.getByRole("button", { name: "Add a task" }).click();
    await page.getByLabel("The task").fill(JSON.stringify({
      name: "mail bram", kind: "agent run", when: "by hand", accounts: [account],
      what: { prompt: "Send bram a mail that says it was sent after my approval." },
    }));
    await page.getByRole("button", { name: "Save" }).click();
    await page.getByRole("button", { name: "Run now" }).click();
    await page.getByText("I asked to send the mail to bram@webmail.test").waitFor({ timeout: 300_000 });
    server.send("vendor");
    assert.ok((await server.next()).calls >= 2, "the run's model calls reached the stand-in vendor, signed in");

    await page.goto(`${origin}/#/approvals`);
    await page.getByRole("button", { name: "Look at it" }).first().click();
    const approval = page.getByRole("dialog", { name: "Approve this?" });
    await approval.getByText("bram@webmail.test").first().waitFor();
    await approval.getByRole("button", { name: "Approve", exact: true }).click();
    const done = page.getByRole("dialog", { name: "Done" });
    await done.getByRole("status").getByText(/^Approved\./).waitFor({ timeout: 60_000 });
    await done.getByRole("button", { name: "Close" }).last().click();
    await page.goto(`${origin}/#/approvals/earlier`);
    await page.locator(".yc-sheet-row", { hasText: "Send a mail" }).locator(".yc-sheet-sub", { hasText: /^Sent$/ }).waitFor({ timeout: 120_000 });

    server.send("restart");
    const restart = await server.next();
    t.diagnostic(`restart: stopped in ${restart.stopped} ms, both engines running ${restart.started} ms later`);
    await page.reload();
    await tryRead();
  });
});

async function run(page: any, shots: string | undefined, steps: () => Promise<void>): Promise<void> {
  try {
    await steps();
  } catch (error) {
    if (shots) {
      const at = Date.now();
      await page.screenshot({ path: path.join(shots, `pi-heavy-${at}.png`), fullPage: true }).catch(() => {});
      await page.locator("body").ariaSnapshot().then((a: string) => writeFileSync(path.join(shots, `pi-heavy-${at}.txt`), a), () => {});
    }
    throw error;
  }
}
