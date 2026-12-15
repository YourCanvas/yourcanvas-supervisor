export const STOP_GRACE_MS = 60_000;

export interface ConnectionEngineStart {
  hosts: string[];
  logins: string;
  hostKey: string;
}

export interface RunningMachine {
  readonly address: string;
  readonly exited: Promise<string>;
  stop(): Promise<void>;
}

export interface EngineMachine {
  readonly kind: string;
  readonly data?: string;
  readonly fixedAddress?: string;
  start(engine: ConnectionEngineStart, signal: AbortSignal): Promise<RunningMachine>;
}
