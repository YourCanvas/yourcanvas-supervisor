import { readdirSync, rmSync } from "node:fs";
import path from "node:path";
import type { Configuration } from "./configuration.ts";
import { homePaths } from "./home.ts";

export const ERASE_WORDS = "erase everything";

export function eraseHost(home: string, configuration: Configuration, data: string | undefined): void {
  const keep = path.basename(homePaths(home).configuration);
  for (const name of readdirSync(home)) if (name !== keep) rmSync(path.join(home, name), { recursive: true, force: true });
  rmSync(configuration.assistantEngine.home, { recursive: true, force: true });
  if (data) rmSync(data, { force: true });
}
