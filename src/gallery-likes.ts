import type { Coded } from "@yourcanvas/protocol/codes";
import { AccountError, NotSignedIn } from "./account.ts";
import { FETCH_TIMEOUT_MS, MAX_INDEX_BYTES } from "./gallery.ts";
import { httpsRequest, NotTaken } from "./https.ts";
import { Refused } from "./signing.ts";

export const REPORT_REASONS = ["shows-what-it-should-not", "not-what-it-says", "spam-or-misleading", "reads-too-much"];
const WIDGET = /^[a-z0-9-]{1,64}$/;
const KEEP_MS = 60_000;

const SIGN_IN = "This host is not signed in to a Your Canvas account. Sign in under Settings › Account to like or report a widget.";
const SIGN_IN_AGAIN = "The account service no longer knows this host's sign-in. Sign in again under Settings › Account to like or report a widget.";
const NOT_AS_SAID = "The gallery's answer was not as its contract says.";
const OWN: Record<number, [string, Coded]> = {
  400: ["The gallery did not take the request.", { code: "gallery error", status: 400 }],
  404: ["The gallery has no such widget.", { code: "gallery no widget" }],
  429: ["The gallery is asked too often just now. Try again later.", { code: "gallery too often" }],
};
const UNREACHABLE: Coded = { code: "gallery unreachable" };
const NOT_AS_SAID_CODE: Coded = { code: "gallery error" };

interface GalleryLikes {
  likes(): Promise<{ likes: Record<string, number>; mine: string[] | null; problem: Coded | null }>;
  like(widget: unknown, liked: unknown, where: string): Promise<{ widget: string; liked: boolean; count: number }>;
  report(widget: unknown, reason: unknown, where: string): Promise<{ reported: true }>;
}

interface Answer {
  status: number;
  body: any;
  retryAfter?: number;
}

export function galleryLikes({ address, galleryToken, log, ca, timeoutMs = FETCH_TIMEOUT_MS, maxBytes = MAX_INDEX_BYTES, now = Date.now }: {
  address: string;
  galleryToken: (refused?: string) => Promise<string>;
  log: (line: string) => void;
  ca?: string;
  timeoutMs?: number;
  maxBytes?: number;
  now?: () => number;
}): GalleryLikes {
  async function ask(method: string, route: string, bearer?: string, body?: unknown): Promise<Answer> {
    const url = new URL(`api/${route}`, address);
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const headers: Record<string, string> = { accept: "application/json", ...(payload ? { "content-type": "application/json" } : {}) };
    if (bearer) headers.authorization = `Bearer ${bearer}`;
    const signal = AbortSignal.timeout(timeoutMs);
    let answer;
    try {
      answer = await httpsRequest(url, { method, headers, body: payload, ca, max: maxBytes, signal });
    } catch (error) {
      if (error instanceof NotTaken) throw new Refused(502, error.why === "redirect" ? "The gallery sent the request to another address; it was not followed." : "The gallery's answer was larger than allowed.", UNREACHABLE);
      throw new Refused(502, signal.aborted ? "The gallery did not answer in time." : "The gallery could not be reached.", UNREACHABLE);
    }
    const after = String(answer.headers["retry-after"] ?? "");
    const retryAfter = /^\d{1,6}$/.test(after) ? Number(after) : undefined;
    try {
      return { status: answer.status, body: JSON.parse(answer.body.toString("utf8")), retryAfter };
    } catch {
      return { status: answer.status, body: undefined, retryAfter };
    }
  }

  async function jwt(refused?: string): Promise<string> {
    try {
      return await galleryToken(refused);
    } catch (error) {
      if (error instanceof NotSignedIn) throw new Refused(409, error.gone ? SIGN_IN_AGAIN : SIGN_IN, { code: error.gone ? "gallery needs sign-in again" : "gallery needs sign-in" });
      if (error instanceof AccountError) throw new Refused(502, error.message, error.coded);
      throw error;
    }
  }

  async function asAccount(method: string, route: string, body?: unknown): Promise<Answer> {
    const first = await jwt();
    const answer = await ask(method, route, first, body);
    return answer.status === 401 ? ask(method, route, await jwt(first), body) : answer;
  }

  function refusal({ status, retryAfter }: Answer): Refused {
    if (status === 401) return new Refused(502, "The gallery did not accept this host's Your Canvas account.", { code: "gallery error", status: 401 });
    if (!(status in OWN)) return new Refused(502, `The gallery answered with an error (${status}).`, { code: "gallery error", status });
    const [said, coded] = OWN[status]!;
    return new Refused(status, said, status === 429 && retryAfter !== undefined ? { code: "gallery too often", retryAfter } : coded);
  }

  function widgetId(widget: unknown): string {
    if (typeof widget !== "string" || !WIDGET.test(widget)) throw new Refused(400, "widget must be a widget's id: at most 64 characters of a-z, 0-9 and -.");
    return widget;
  }

  let kept: { likes: Record<string, number>; at: number } | undefined;
  let running: { problem: Promise<Coded | null>; meanwhile: Map<string, number> } | undefined;

  const withCount = (likes: Record<string, number>, widget: string, count: number) => {
    const next = { ...likes, [widget]: count };
    if (!count) delete next[widget];
    return next;
  };

  function countsOf(body: any): Record<string, number> {
    const likes = body?.likes;
    if (typeof likes !== "object" || likes === null || Array.isArray(likes)
      || !Object.entries(likes).every(([w, n]) => WIDGET.test(w) && Number.isSafeInteger(n) && (n as number) > 0)) {
      throw new Refused(502, NOT_AS_SAID, NOT_AS_SAID_CODE);
    }
    return { ...likes };
  }

  function fetchCounts(): NonNullable<typeof running> {
    const run = { meanwhile: new Map<string, number>(), problem: Promise.resolve<Coded | null>(null) };
    run.problem = (async () => {
      try {
        const answer = await ask("GET", "likes");
        if (answer.status !== 200) throw new Refused(502, `The gallery answered with an error (${answer.status}).`, { code: "gallery error", status: answer.status });
        let likes = countsOf(answer.body);
        for (const [widget, count] of run.meanwhile) likes = withCount(likes, widget, count);
        kept = { likes, at: now() };
        return null;
      } catch (error) {
        if (!(error instanceof Refused)) throw error;
        log(`The likes were not fetched from the gallery: ${error.message}`);
        return error.coded ?? { code: "gallery error" };
      } finally {
        running = undefined;
      }
    })();
    return run;
  }

  async function counts(): Promise<{ likes: Record<string, number>; problem: Coded | null }> {
    if (kept && now() - kept.at < KEEP_MS) return { likes: kept.likes, problem: null };
    const problem = await (running ??= fetchCounts()).problem;
    return { likes: kept?.likes ?? {}, problem };
  }

  async function mine(): Promise<{ mine: string[] | null; problem: Coded | null }> {
    try {
      const answer = await asAccount("GET", "likes/mine");
      if (answer.status !== 200) throw refusal(answer);
      const widgets = answer.body?.widgets;
      if (!Array.isArray(widgets) || !widgets.every((w) => typeof w === "string" && WIDGET.test(w))) throw new Refused(502, NOT_AS_SAID, NOT_AS_SAID_CODE);
      return { mine: widgets, problem: null };
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      if (error.status === 409 || error.status === 423) return { mine: null, problem: null };
      return { mine: null, problem: error.coded ?? { code: "gallery error" } };
    }
  }

  return {
    async likes() {
      const [c, m] = await Promise.all([counts(), mine()]);
      return { likes: c.likes, mine: m.mine, problem: c.problem ?? m.problem };
    },

    async like(widget, liked, where) {
      const id = widgetId(widget);
      if (typeof liked !== "boolean") throw new Refused(400, "liked must be true or false.");
      const answer = await asAccount(liked ? "PUT" : "DELETE", `likes/${id}`);
      if (answer.status !== 200) throw refusal(answer);
      const { body } = answer;
      if (body?.widget !== id || body?.liked !== liked || !Number.isSafeInteger(body?.count) || body.count < 0) throw new Refused(502, NOT_AS_SAID, NOT_AS_SAID_CODE);
      if (kept) kept = { ...kept, likes: withCount(kept.likes, id, body.count) };
      running?.meanwhile.set(id, body.count);
      log(`The widget ${id} was ${liked ? "liked" : "unliked"} in the gallery ${where}.`);
      return { widget: id, liked, count: body.count };
    },

    async report(widget, reason, where) {
      const id = widgetId(widget);
      if (typeof reason !== "string" || !REPORT_REASONS.includes(reason)) throw new Refused(400, `reason must be one of ${REPORT_REASONS.join(", ")}.`);
      const answer = await asAccount("POST", "reports", { widget: id, reason });
      if (answer.status !== 200) throw refusal(answer);
      if (answer.body?.reported !== true) throw new Refused(502, NOT_AS_SAID, NOT_AS_SAID_CODE);
      log(`The widget ${id} was reported to the gallery ${where}.`);
      return { reported: true };
    },
  };
}
