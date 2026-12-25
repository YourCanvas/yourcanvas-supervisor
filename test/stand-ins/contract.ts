import { appendFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { Ajv, type ValidateFunction } from "ajv";

const require = createRequire(import.meta.url);
const OPENAPI = require("@yourcanvas/protocol/contracts/openapi.json");
const INTERFACE = require("@yourcanvas/protocol/contracts/interface.json");
const CODES = require("@yourcanvas/protocol/contracts/codes.json");

const ajv = new Ajv({ strict: false, validateFormats: false, allErrors: true });
ajv.addSchema({ ...CODES, $id: "codes.json" });
ajv.addSchema({ ...CODES, $id: new URL("codes.json", INTERFACE.$id).href });
ajv.addSchema(require("@yourcanvas/protocol/contracts/task.schema.json"));
ajv.addSchema(require("@yourcanvas/protocol/contracts/widget.schema.json"));
ajv.addSchema(OPENAPI, "openapi");
ajv.addSchema(INTERFACE);
type Check = () => ValidateFunction;
const checks: Check[] = [];
const onFirstUse = (schema: () => object): Check => {
  let compiled: ValidateFunction | undefined;
  const check = () => (compiled ??= ajv.compile(schema()));
  checks.push(check);
  return check;
};
export const compileAll = (): number => checks.map((check) => check()).length;
const ofOpenapi = (schema: object) => onFirstUse(() => JSON.parse(JSON.stringify(schema).replaceAll('"#/components/', '"openapi#/components/')));
const ofInterface = (...pointer: string[]) => onFirstUse(() => ({ $ref: `${INTERFACE.$id}#/${pointer.map(encodeURIComponent).join("/")}` }));
const why = (check: Check, data: unknown) => (check()(data) ? undefined : ajv.errorsText(check().errors));

type Answer = Check | undefined | "not JSON";

const ROUTES = Object.entries(OPENAPI.paths as Record<string, Record<string, any>>).flatMap(([template, ops]) =>
  Object.entries(ops).map(([method, op]) => ({
    key: `${method.toUpperCase()} ${template}`,
    method: method.toUpperCase(),
    re: new RegExp(`^${template.replace(/\{\w+\+\}/g, ".+").replace(/\{\w+\}/g, "[^/]+")}$`),
    answers: Object.fromEntries(Object.entries(op.responses as Record<string, any>).map(([status, response]) => {
      if (response.$ref) response = OPENAPI.components.responses[response.$ref.split("/").at(-1)];
      const json = response.content?.["application/json"];
      return [status, json?.schema ? ofOpenapi(json.schema) : json || !response.content ? undefined : "not JSON"];
    })) as Record<string, Answer>,
    body: op.requestBody?.content?.["application/json"]?.schema && ofOpenapi(op.requestBody.content["application/json"].schema) as Check | undefined,
  })),
);
const ENGINE_EVENTS: Record<string, Check> = Object.fromEntries(
  Object.entries(OPENAPI["x-events"] as Record<string, { schema: object }>).map(([type, e]) => [type, ofOpenapi(e.schema)]),
);

export const drifted = (dir: string, what: string) => appendFileSync(`${dir}.drift`, `${what}\n`);
const shown = (data: unknown) => String(JSON.stringify(data)).slice(0, 200);

const routeOf = (method: string, target: string) => {
  const pathname = new URL(target, "http://engine").pathname;
  return ROUTES.find((r) => r.method === method && r.re.test(pathname));
};

export function engineBodyRefusal(method: string, target: string, body: Buffer): { error: string } | undefined {
  const check = routeOf(method, target)?.body?.();
  if (!check) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString("utf8"));
  } catch {
    return { error: "The request body is not valid JSON." };
  }
  return check(parsed) ? undefined : { error: `The request body does not match its schema: ${ajv.errorsText(check.errors)}.` };
}

export function engineAnswerDrift(method: string, target: string, status: number, data: unknown): string | undefined {
  const route = routeOf(method, target);
  if (!route) return undefined;
  const named = String(status) in route.answers ? String(status) : /^2/.test(String(status)) ? undefined : "default" in route.answers ? "default" : undefined;
  if (named === undefined) return `${route.key} answered ${status}, which its contract does not describe`;
  const check = route.answers[named];
  const wrong = check === "not JSON" ? "its contract gives this answer another type than JSON" : check && why(check, data);
  return wrong && `${route.key} answered ${status} ${shown(data)}: ${wrong}`;
}

export function engineEventDrift(type: string, data: unknown): string | undefined {
  const wrong = ENGINE_EVENTS[type] ? why(ENGINE_EVENTS[type], data) : "no such event type";
  return wrong && `the connection engine's event ${type} ${shown(data)}: ${wrong}`;
}

const COMMANDS = INTERFACE.commands as Record<string, { input: object; output: object }>;
const INPUTS = Object.fromEntries(Object.keys(COMMANDS).map((name) => [name, ofInterface("commands", name, "input")]));
const OUTPUTS = Object.fromEntries(Object.keys(COMMANDS).map((name) => [name, ofInterface("commands", name, "output")]));
const ERROR = ofInterface("$defs", "error");
const EVENT = ofInterface("event");
const EVENT_DATA = Object.fromEntries(Object.keys(INTERFACE.events).map((type) => [type, ofInterface("events", type, "data")]));

export function commandRefusal(command: unknown, input: unknown): { kind: "bad request"; message: string } | undefined {
  if (typeof command !== "string" || !(command in COMMANDS)) {
    return { kind: "bad request", message: `There is no command ${JSON.stringify(command ?? "")}. The commands are: ${Object.keys(COMMANDS).join(", ")}.` };
  }
  const check = INPUTS[command]!();
  if (check(input)) return undefined;
  const error = check.errors![0]!;
  return { kind: "bad request", message: `The input of ${command} does not match its schema: ${error.instancePath || "the input"} ${error.message}.` };
}

export function commandAnswerDrift(command: string, answer: { ok: boolean; data?: unknown; error?: unknown }): string | undefined {
  const wrong = answer.ok ? (OUTPUTS[command] ? why(OUTPUTS[command], answer.data) : "no such command") : why(ERROR, answer.error);
  return wrong && `the assistant engine answered ${command} with ${shown(answer)}: ${wrong}`;
}

export function commandEventDrift(event: { type: string; data: unknown }): string | undefined {
  const wrong = why(EVENT, event) ?? (EVENT_DATA[event.type] ? why(EVENT_DATA[event.type], event.data) : "no such event type");
  return wrong && `the assistant engine's event ${shown(event)}: ${wrong}`;
}
