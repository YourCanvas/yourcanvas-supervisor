import { setTimeout as sleep } from "node:timers/promises";
import type { Log } from "./operator-log.ts";

export interface Started {
  readonly exited: Promise<string>;
  stop(): Promise<void>;
}

type State = "starting" | "running" | "waiting to restart" | "stopping" | "stopped";

export interface KeptState {
  state: State;
  since: string;
  restarts: number;
  lastExit: string | null;
}

export const STEADY_MS = 60_000;
const FIRST_PAUSE_MS = 1_000;
const LONGEST_PAUSE_MS = 60_000;

export const restartPause = (n: number) => Math.min(FIRST_PAUSE_MS * 2 ** Math.max(0, n - 1), LONGEST_PAUSE_MS);

const sentence = (error: unknown) => (error instanceof Error ? error.message : String(error));

export class CannotStart extends Error {}

export type Wait = (ms: number, signal: AbortSignal) => Promise<void>;
export const timerWait: Wait = (ms, signal) => sleep(ms, undefined, { signal });

export type HealthCheck<T> = (started: T) => Promise<string | undefined>;
export const HEALTH_EVERY_MS = 30_000;
export const UNHEALTHY_TIMES = 3;

export class Kept<T extends Started> {
  readonly name: string;
  #start: (signal: AbortSignal) => Promise<T>;
  #log: Log;
  #onRunning: (started: T) => void;
  #wait: Wait;
  #health: { check: HealthCheck<T>; everyMs: number; steadyMs: number } | undefined;
  #current: T | undefined;
  #state: KeptState = { state: "stopped", since: new Date().toISOString(), restarts: 0, lastExit: null };
  #stopping = new AbortController();
  #loop: Promise<void> | undefined;

  constructor(name: string, start: (signal: AbortSignal) => Promise<T>, log: Log, onRunning: (started: T) => void = () => {}, wait: Wait = timerWait, health?: { check: HealthCheck<T>; everyMs?: number; steadyMs?: number }) {
    this.name = name;
    this.#start = start;
    this.#log = log;
    this.#onRunning = onRunning;
    this.#wait = wait;
    this.#health = health && { check: health.check, everyMs: health.everyMs ?? HEALTH_EVERY_MS, steadyMs: health.steadyMs ?? STEADY_MS };
  }

  async healthy(): Promise<boolean> {
    const current = this.#current;
    return current !== undefined && (!this.#health || (await this.#health.check(current)) === undefined);
  }

  async #watch(started: T, signal: AbortSignal, note: { onHealthy(): void; onUnhealthy(): void }): Promise<void> {
    if (!this.#health) return;
    const { check, everyMs } = this.#health;
    for (let failed = 0; ;) {
      try {
        await timerWait(everyMs, signal);
      } catch {
        return;
      }
      const wrong = await check(started);
      if (signal.aborted) return;
      if (wrong === undefined) {
        failed = 0;
        note.onHealthy();
        continue;
      }
      failed += 1;
      if (failed < UNHEALTHY_TIMES) continue;
      note.onUnhealthy();
      this.#log(`The ${this.name} ${wrong}, ${UNHEALTHY_TIMES} checks in a row: it stops, and starts again.`);
      await started.stop();
      return;
    }
  }

  get current(): T | undefined {
    return this.#current;
  }

  state(): KeptState {
    return { ...this.#state };
  }

  #set(state: State): void {
    this.#state = { ...this.#state, state, since: new Date().toISOString() };
  }

  keep(): void {
    this.#loop ??= this.#run();
  }

  async #run(): Promise<void> {
    const signal = this.#stopping.signal;
    let quick = 0;
    while (!signal.aborted) {
      this.#set("starting");
      let runningAt: number | undefined;
      let lastHealthyAt: number | undefined;
      let unhealthy = false;
      let reason: string;
      try {
        const started = await this.#start(signal);
        if (signal.aborted) {
          await started.stop();
          break;
        }
        this.#current = started;
        runningAt = Date.now();
        this.#set("running");
        this.#log(`The ${this.name} runs.`);
        this.#onRunning(started);
        const watching = new AbortController();
        void this.#watch(started, watching.signal, {
          onHealthy: () => void (lastHealthyAt = Date.now()),
          onUnhealthy: () => void (unhealthy = true),
        });
        reason = await started.exited;
        watching.abort();
      } catch (error) {
        reason = sentence(error);
        if (error instanceof CannotStart && !signal.aborted) {
          this.#state.lastExit = reason;
          this.#set("stopped");
          this.#log(`The ${this.name} does not start: ${reason} It is not tried again.`);
          break;
        }
      }
      this.#current = undefined;
      if (signal.aborted) break;
      const steadyMs = this.#health?.steadyMs ?? STEADY_MS;
      const steady = runningAt !== undefined && (unhealthy ? lastHealthyAt !== undefined && lastHealthyAt - runningAt >= steadyMs : Date.now() - runningAt >= steadyMs);
      quick = steady ? 1 : quick + 1;
      const pause = restartPause(quick);
      this.#state.lastExit = reason;
      this.#set("waiting to restart");
      this.#log(`The ${this.name} stopped: ${reason} It starts again in ${pause / 1000} s.`);
      try {
        await this.#wait(pause, signal);
      } catch {
        break;
      }
      this.#state.restarts++;
    }
  }

  async stop(): Promise<void> {
    if (this.#state.state === "stopped" && !this.#loop) return;
    this.#stopping.abort();
    this.#set("stopping");
    const current = this.#current;
    if (current) {
      this.#log(`Stopping the ${this.name}.`);
      await current.stop();
    }
    await this.#loop;
    this.#loop = undefined;
    this.#stopping = new AbortController();
    this.#set("stopped");
    this.#log(`The ${this.name} has stopped.`);
  }
}
