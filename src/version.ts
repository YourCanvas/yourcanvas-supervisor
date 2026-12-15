import { readFileSync } from "node:fs";

export const FROM_CHECKOUT = "0.0.0";

export const VERSION: string = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
