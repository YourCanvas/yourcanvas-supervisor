import { execFile, execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

export interface Node {
  text: string;
  desc: string;
  id: string;
  cls: string;
  clickable: boolean;
  bounds: [number, number, number, number];
}

const run = promisify(execFile);

export function attachedPhone(): { serial: string } | { none: string } {
  let out: string;
  try {
    out = execFileSync("adb", ["devices"], { encoding: "utf8", timeout: 15_000 });
  } catch {
    return { none: "adb is not installed or does not answer (Android platform-tools)." };
  }
  const ready = out.split("\n").slice(1).map((l) => l.trim().split(/\s+/)).filter((f) => f[1] === "device").map((f) => f[0]!);
  const wanted = process.env.ANDROID_SERIAL;
  if (wanted) return ready.includes(wanted) ? { serial: wanted } : { none: `The phone ANDROID_SERIAL names (${wanted}) is not attached and ready (adb devices).` };
  if (ready.length === 0) return { none: "No Android phone is attached: adb devices lists none ready. Attach one with USB debugging on, unlocked." };
  if (ready.length > 1) return { none: `More than one Android device is attached (${ready.join(", ")}): name one with ANDROID_SERIAL.` };
  return { serial: ready[0]! };
}

const attr = (tag: string, name: string) => {
  const m = new RegExp(` ${name}="([^"]*)"`).exec(tag)?.[1] ?? "";
  return m.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#10;/g, "\n").replace(/&amp;/g, "&");
};

export function phone(serial: string) {
  const adb = async (...args: string[]) => (await run("adb", ["-s", serial, ...args], { encoding: "utf8", maxBuffer: 64 << 20, timeout: 60_000 })).stdout;
  const shell = (command: string) => adb("shell", command);

  async function dump(): Promise<Node[]> {
    for (let attempt = 0; ; attempt++) {
      // The dump fails now and then while the screen moves ("could not get idle state"); try again.
      const out = await shell("uiautomator dump /sdcard/yc-ui.xml >/dev/null 2>&1; cat /sdcard/yc-ui.xml; rm -f /sdcard/yc-ui.xml").catch(() => "");
      if (out.includes("<hierarchy")) {
        return [...out.matchAll(/<node [^>]*?\/?>/g)].map(([tag]) => {
          const b = /\[(\d+),(\d+)\]\[(\d+),(\d+)\]/.exec(attr(tag, "bounds"))!;
          return { text: attr(tag, "text"), desc: attr(tag, "content-desc"), id: attr(tag, "resource-id"), cls: attr(tag, "class"),
            clickable: attr(tag, "clickable") === "true", bounds: [+b[1]!, +b[2]!, +b[3]!, +b[4]!] as Node["bounds"] };
        });
      }
      if (attempt >= 4) throw new Error("UIAutomator gave no dump of the screen five times.");
      await sleep(500);
    }
  }

  const label = (n: Node) => n.text || n.desc;
  const matches = (n: Node, what: RegExp) => what.test(n.text) || what.test(n.desc);
  const visible = (n: Node) => n.bounds[2] > n.bounds[0] && n.bounds[3] > n.bounds[1];

  return {
    serial, shell, adb, dump, label,
    async find(what: RegExp, nodes?: Node[]): Promise<Node | undefined> {
      return (nodes ?? (await dump())).find((n) => visible(n) && matches(n, what));
    },
    async waitFor(what: RegExp[], ms = 30_000, also?: () => Promise<void>): Promise<{ index: number; node: Node; nodes: Node[] }> {
      const until = Date.now() + ms;
      let nodes: Node[] = [];
      for (;;) {
        nodes = await dump();
        for (let index = 0; index < what.length; index++) {
          const node = nodes.find((n) => visible(n) && matches(n, what[index]!));
          if (node) return { index, node, nodes };
        }
        if (Date.now() > until) throw new Error(`Within ${ms / 1000} s the phone showed none of ${what.join(", ")}. It showed: ${nodes.map(label).filter(Boolean).slice(0, 60).join(" | ")}`);
        await also?.();
        await sleep(700);
      }
    },
    async tap(n: Node): Promise<void> {
      const [x1, y1, x2, y2] = n.bounds;
      await shell(`input tap ${Math.round((x1 + x2) / 2)} ${Math.round((y1 + y2) / 2)}`);
    },
    async screenshot(file: string): Promise<void> {
      const png = (await run("adb", ["-s", serial, "exec-out", "screencap", "-p"], { encoding: "buffer", maxBuffer: 64 << 20, timeout: 60_000 })).stdout;
      writeFileSync(file, png);
    },
    async hasTab(address: RegExp): Promise<boolean> {
      const port = Number((await adb("forward", "tcp:0", "localabstract:chrome_devtools_remote").catch(() => "0")).trim());
      if (!port) return false;
      try {
        const list = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json() as Promise<Array<{ type: string; url: string }>>).catch(() => []);
        return list.some((t) => t.type === "page" && address.test(t.url));
      } finally {
        await adb("forward", "--remove", `tcp:${port}`).catch(() => "");
      }
    },
    async closeTabs(address: RegExp): Promise<number> {
      const port = Number((await adb("forward", "tcp:0", "localabstract:chrome_devtools_remote")).trim());
      try {
        const list = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json() as Promise<Array<{ id: string; type: string; url: string }>>);
        const closing = list.filter((t) => t.type === "page" && address.test(t.url));
        for (const t of closing) await fetch(`http://127.0.0.1:${port}/json/close/${t.id}`);
        return closing.length;
      } finally {
        await adb("forward", "--remove", `tcp:${port}`).catch(() => "");
      }
    },
    async tab(address: RegExp, ms = 30_000): Promise<Tab> {
      const port = Number((await adb("forward", "tcp:0", "localabstract:chrome_devtools_remote")).trim());
      try {
        const until = Date.now() + ms;
        for (;;) {
          const list = await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json() as Promise<Array<{ type: string; url: string; webSocketDebuggerUrl?: string }>>).catch(() => []);
          const found = list.find((t) => t.type === "page" && address.test(t.url) && t.webSocketDebuggerUrl);
          if (found) return await openTab(found.webSocketDebuggerUrl!, async () => void (await adb("forward", "--remove", `tcp:${port}`).catch(() => "")));
          if (Date.now() > until) throw new Error(`Within ${ms / 1000} s Chrome had no open tab at ${address}.`);
          await sleep(700);
        }
      } catch (error) {
        await adb("forward", "--remove", `tcp:${port}`).catch(() => "");
        throw error;
      }
    },
    async tapInPage(tab: Tab, what: RegExp, among = "button, a, [role=button], [role=link], input, textarea, select, summary, label"): Promise<string> {
      const where = () => tab.value<{ y: number; x: number; text: string; h: number; dpr: number } | null>(`(() => {
        const what = new RegExp(${JSON.stringify(what.source)}, ${JSON.stringify(what.flags)});
        const text = (e) => (e.innerText || e.getAttribute("aria-label") || e.value || e.placeholder || "").trim().split("\\n")[0].trim();
        const shown = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== "hidden"; };
        const e = [...document.querySelectorAll(${JSON.stringify(among)})].find((e) => shown(e) && what.test(text(e)));
        if (!e) return null;
        const r = e.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2, text: text(e), h: innerHeight, dpr: devicePixelRatio };
      })()`);
      // Chrome's toolbar sits above the page and may hide; the page's bottom is the web view's bottom.
      const view = (await dump()).find((n) => n.desc === "Web View" || n.cls === "android.webkit.WebView");
      if (!view) throw new Error("UIAutomator shows no web view in Chrome.");
      const [left, , right, bottom] = view.bounds;
      for (let swipes = 0; ; swipes++) {
        const found = await where();
        if (!found) throw new Error(`The page shows nothing to tap that says ${what}.`);
        const screenY = (y: number) => Math.round(bottom - (found.h - y) * found.dpr);
        if (found.y > 4 && found.y < found.h - 4) {
          await shell(`input tap ${Math.round(found.x * found.dpr)} ${screenY(found.y)}`);
          return found.text;
        }
        if (swipes >= 8) throw new Error(`What says ${what} stayed out of view after ${swipes} swipes.`);
        const [from, to] = found.y >= found.h - 4 ? [0.75, 0.3] : [0.3, 0.75];
        const x = Math.round((left + right) / 2);
        await shell(`input swipe ${x} ${screenY(found.h * from)} ${x} ${screenY(found.h * to)} 400`);
        await sleep(600);
      }
    },
    async openInChrome(url: string): Promise<void> {
      if (/['\\]/.test(url)) throw new Error("A link with a quote or a backslash cannot be passed to the phone's shell.");
      // A failed adb names its whole command, the link with it.
      await shell(`am start -a android.intent.action.VIEW -d '${url}' com.android.chrome >/dev/null`).catch(() => {
        throw new Error("adb could not open the link in Chrome.");
      });
    },
  };
}
export type Phone = ReturnType<typeof phone>;

export interface Tab {
  value<T = unknown>(expression: string): Promise<T>;
  close(): Promise<void>;
}

async function openTab(url: string, release: () => Promise<void>): Promise<Tab> {
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(new Error("Chrome's DevTools socket did not open."));
  });
  let next = 0;
  const waiting = new Map<number, (m: any) => void>();
  socket.onmessage = (e) => {
    const m = JSON.parse(String(e.data));
    if (m.id !== undefined) waiting.get(m.id)?.(m), waiting.delete(m.id);
  };
  const send = (method: string, params: object) => new Promise<any>((resolve, reject) => {
    const id = ++next;
    const timer = setTimeout(() => (waiting.delete(id), reject(new Error(`Chrome did not answer ${method} within 30 s.`))), 30_000);
    waiting.set(id, (m) => (clearTimeout(timer), resolve(m)));
    socket.send(JSON.stringify({ id, method, params }));
  });
  return {
    async value<T>(expression: string): Promise<T> {
      const m = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
      if (m.error || m.result?.exceptionDetails) throw new Error(`In the page: ${JSON.stringify(m.error ?? m.result.exceptionDetails.exception?.description ?? m.result.exceptionDetails.text)}`);
      return m.result.result.value as T;
    },
    async close() {
      socket.close();
      await release();
    },
  };
}
