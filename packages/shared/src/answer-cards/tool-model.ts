// `tool` answer cards: native primitives composed by the model with shared local state
// (specs/answer-tools.md). The record is data; this module validates it with field paths, gives the
// state defaults, re-validates stored state and runs button actions all-or-nothing. Pure.
import { z } from "zod";
import { answerComponentBase, answerId } from "./primitives.js";
import type { ToolAction } from "./tool-runtime.js";
import {
  TOOL_FUNCTIONS,
  TOOL_MAX_ARGUMENTS,
  TOOL_REFERENCE,
  isToolReference,
  isToolValue,
  toolValueKind,
  type ToolValue,
  type ToolValueKind,
} from "./tool-functions.js";

export * from "./tool-functions.js";
export * from "./tool-runtime.js";

import { TOOL_MAX_STATE_BYTES } from "./tool-runtime.js";
export const TOOL_MAX_STATE_VARIABLES = 16;
export const TOOL_MAX_COMPONENTS = 120;
export const TOOL_MAX_DEPTH = 10;
export const TOOL_MAX_EXPRESSION_NODES = 64;
export const TOOL_MAX_EXPRESSION_DEPTH = 10;
export const TOOL_MAX_ACTIONS = 8;

export const TOOL_COMPONENT_KINDS = [
  "stack", "row", "grid", "card", "text", "metric", "divider", "input", "select", "toggle", "slider",
  "button", "list", "table", "chart", "timer", "celebrate",
] as const;
export type ToolComponentKind = (typeof TOOL_COMPONENT_KINDS)[number];


/** A validated component; expressions stay as data and are evaluated by the renderer. */
export interface ToolComponent {
  kind: ToolComponentKind;
  when?: unknown;
  children?: ToolComponent[];
  columns?: number | Array<{ label: string; value: unknown }>;
  title?: string;
  text?: unknown;
  style?: "body" | "heading" | "muted" | "strong";
  label?: string;
  value?: unknown;
  bind?: string;
  inputType?: "text" | "number" | "date";
  placeholder?: string;
  options?: string[];
  min?: number;
  max?: number;
  step?: number;
  actions?: ToolAction[];
  variant?: "primary" | "secondary";
  items?: unknown;
  detail?: unknown;
  check?: string;
  removable?: boolean;
  empty?: string;
  rows?: unknown;
  mark?: "bar" | "line" | "area" | "point";
  x?: string;
  y?: string;
  xType?: "nominal" | "ordinal" | "quantitative" | "temporal";
  mode?: "countdown" | "stopwatch" | "interval";
  seconds?: number;
  work?: number;
  rest?: number;
  rounds?: number;
  onDone?: ToolAction[];
  message?: string;
}

const label = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0 && value.trim().length <= 120;
const shortText = (value: unknown, max: number): value is string => typeof value === "string" && value.length <= max;

interface Context {
  kinds: Map<string, ToolValueKind>;
  defaults: Record<string, ToolValue>;
  issue: (path: Array<string | number>, message: string) => void;
  count: number;
}

const COMMON = ["kind", "when"];
const FIELDS: Record<ToolComponentKind, { required: string[]; optional: string[] }> = {
  stack: { required: ["children"], optional: [] },
  row: { required: ["children"], optional: [] },
  grid: { required: ["children"], optional: ["columns"] },
  card: { required: ["children"], optional: ["title"] },
  text: { required: ["text"], optional: ["style"] },
  metric: { required: ["label", "value"], optional: [] },
  divider: { required: [], optional: [] },
  input: { required: ["label", "bind"], optional: ["inputType", "placeholder"] },
  select: { required: ["label", "bind", "options"], optional: [] },
  toggle: { required: ["label", "bind"], optional: [] },
  slider: { required: ["label", "bind", "min", "max"], optional: ["step"] },
  button: { required: ["label", "actions"], optional: ["variant"] },
  list: { required: ["text"], optional: ["bind", "items", "detail", "check", "removable", "empty"] },
  table: { required: ["rows", "columns"], optional: [] },
  chart: { required: ["rows", "mark", "x", "y"], optional: ["xType"] },
  timer: { required: ["mode", "label"], optional: ["seconds", "work", "rest", "rounds", "onDone"] },
  celebrate: { required: ["when", "message"], optional: [] },
};

/** The first problem with an expression, or null. `item` allows `$item`/`$index`. */
export function toolExpressionIssue(expression: unknown, kinds: ReadonlyMap<string, ToolValueKind>, item: boolean): string | null {
  let nodes = 0;
  const visit = (node: unknown, depth: number): string | null => {
    if (++nodes > TOOL_MAX_EXPRESSION_NODES) return `an expression has at most ${TOOL_MAX_EXPRESSION_NODES} parts`;
    if (depth > TOOL_MAX_EXPRESSION_DEPTH) return `an expression nests at most ${TOOL_MAX_EXPRESSION_DEPTH} deep`;
    if (node === null || typeof node === "boolean") return null;
    if (typeof node === "number") return Number.isFinite(node) ? null : "a number must be finite";
    if (typeof node === "string") {
      if (node.length > 2_000) return "a text value has at most 2000 characters";
      if (!isToolReference(node)) return null;
      const match = TOOL_REFERENCE.exec(node);
      if (!match) return `${JSON.stringify(node.slice(0, 40))} is not a reference ($name or $name.field)`;
      const name = match[1]!;
      if (name === "item" || name === "index") return item ? null : `$${name} is only available inside a list or table row`;
      if (!kinds.has(name)) return `$${name} names no state variable (declared: ${[...kinds.keys()].join(", ") || "none"})`;
      if (match[2] !== undefined && kinds.get(name) !== "record") return `$${name} is not a record, so it has no field ${match[2]}`;
      return null;
    }
    if (!Array.isArray(node)) return "an expression is a number, text, boolean, null or [function, ...arguments]";
    const [name, ...args] = node as unknown[];
    if (typeof name !== "string" || !Object.hasOwn(TOOL_FUNCTIONS, name))
      return `unknown function ${JSON.stringify(String(name).slice(0, 40))}`;
    if (name === "plugin" && (typeof args[0] !== "string" || args[0].length < 3 || args[0].length > 200)) return "plugin takes a declared function reference (pluginId::function) as its first literal argument";
    const [min, max] = TOOL_FUNCTIONS[name]!;
    if (args.length < min || args.length > max || args.length > TOOL_MAX_ARGUMENTS)
      return `${name} takes ${min === max ? min : `${min} to ${max}`} argument${max === 1 ? "" : "s"}`;
    if (name === "text" && typeof args[0] !== "string") return "text takes one literal string";
    if (name === "text") return null;
    for (const arg of args) {
      const issue = visit(arg, depth + 1);
      if (issue) return issue;
    }
    return null;
  };
  return visit(expression, 0);
}

function validateActions(actions: unknown, path: Array<string | number>, context: Context, max = TOOL_MAX_ACTIONS): ToolAction[] | null {
  if (!Array.isArray(actions) || actions.length < 1 || actions.length > max) {
    context.issue(path, `1 to ${max} actions are required`);
    return null;
  }
  for (const [index, action] of actions.entries()) {
    const at = [...path, index];
    if (typeof action !== "object" || action === null || Array.isArray(action)) {
      context.issue(at, "an action is an object");
      return null;
    }
    const keys = Object.keys(action);
    const record = action as Record<string, unknown>;
    if ("set" in record) {
      if (keys.some((key) => key !== "set" && key !== "to") || !("to" in record)) {
        context.issue(at, 'a set action is {"set": name, "to": expression}');
        return null;
      }
      if (typeof record.set !== "string" || !context.kinds.has(record.set)) {
        context.issue([...at, "set"], `set names no state variable (declared: ${[...context.kinds.keys()].join(", ") || "none"})`);
        return null;
      }
      const issue = toolExpressionIssue(record.to, context.kinds, false);
      if (issue) {
        context.issue([...at, "to"], issue);
        return null;
      }
    } else if ("reset" in record) {
      if (keys.length !== 1 || typeof record.reset !== "string" || (record.reset !== "all" && !context.kinds.has(record.reset))) {
        context.issue(at, 'a reset action is {"reset": name} or {"reset": "all"}');
        return null;
      }
    } else if ("copy" in record || "followUp" in record) {
      const key = "copy" in record ? "copy" : "followUp";
      if (keys.length !== 1) {
        context.issue(at, `a ${key} action has only the ${key} expression`);
        return null;
      }
      const issue = toolExpressionIssue(record[key], context.kinds, false);
      if (issue) {
        context.issue([...at, key], issue);
        return null;
      }
    } else {
      context.issue(at, "an action is set, reset, copy or followUp");
      return null;
    }
  }
  return actions as ToolAction[];
}

function validateComponent(node: unknown, path: Array<string | number>, depth: number, context: Context, item: boolean): boolean {
  if (++context.count > TOOL_MAX_COMPONENTS) {
    context.issue(path, `a tool has at most ${TOOL_MAX_COMPONENTS} components`);
    return false;
  }
  if (depth > TOOL_MAX_DEPTH) {
    context.issue(path, `components nest at most ${TOOL_MAX_DEPTH} deep`);
    return false;
  }
  if (typeof node !== "object" || node === null || Array.isArray(node)) {
    context.issue(path, "a component is an object with a kind");
    return false;
  }
  const record = node as Record<string, unknown>;
  const kind = record.kind;
  if (typeof kind !== "string" || !(TOOL_COMPONENT_KINDS as readonly string[]).includes(kind)) {
    context.issue([...path, "kind"], `unknown component ${JSON.stringify(String(kind).slice(0, 40))}; use one of ${TOOL_COMPONENT_KINDS.join(", ")}`);
    return false;
  }
  const spec = FIELDS[kind as ToolComponentKind];
  const allowed = new Set([...COMMON, ...spec.required, ...spec.optional]);
  const unexpected = Object.keys(record).filter((key) => !allowed.has(key));
  if (unexpected.length) {
    context.issue(path, `unexpected ${unexpected.map((key) => JSON.stringify(key.slice(0, 40))).join(", ")} on ${kind}`);
    return false;
  }
  const missing = spec.required.filter((key) => !(key in record));
  if (missing.length) {
    context.issue(path, `${kind} needs ${missing.join(", ")}`);
    return false;
  }
  const expression = (key: string, scoped = item) => {
    if (!(key in record)) return true;
    const issue = toolExpressionIssue(record[key], context.kinds, scoped);
    if (issue) context.issue([...path, key], issue);
    return !issue;
  };
  const needLabel = (key: string) => {
    if (!(key in record)) return true;
    if (label(record[key])) return true;
    context.issue([...path, key], `${key} is 1 to 120 characters`);
    return false;
  };
  const bindTo = (expected: ToolValueKind[]) => {
    const name = record.bind;
    const actual = typeof name === "string" ? context.kinds.get(name) : undefined;
    if (actual && expected.includes(actual)) return true;
    context.issue([...path, "bind"], actual
      ? `${kind} binds a ${expected.join(" or ")} variable, but ${String(name)} is ${actual}`
      : `bind names no state variable (declared: ${[...context.kinds.keys()].join(", ") || "none"})`);
    return false;
  };
  const oneOf = (key: string, values: readonly string[]) => {
    if (!(key in record) || values.includes(record[key] as string)) return true;
    context.issue([...path, key], `${key} is one of ${values.join(", ")}`);
    return false;
  };
  const integer = (key: string, min: number, max: number, required = false) => {
    if (!(key in record)) {
      if (!required) return true;
      context.issue(path, `${String(record.kind)} needs ${key}`);
      return false;
    }
    const value = record[key];
    if (typeof value === "number" && Number.isInteger(value) && value >= min && value <= max) return true;
    context.issue([...path, key], `${key} is a whole number from ${min} to ${max}`);
    return false;
  };
  if (!expression("when", item)) return false;
  switch (kind as ToolComponentKind) {
    case "stack":
    case "row":
    case "grid":
    case "card": {
      const max = kind === "row" ? 12 : 24;
      if (!Array.isArray(record.children) || record.children.length < 1 || record.children.length > max) {
        context.issue([...path, "children"], `${kind} has 1 to ${max} children`);
        return false;
      }
      if (kind === "grid" && !integer("columns", 1, 4)) return false;
      if (kind === "card" && !needLabel("title")) return false;
      return record.children.every((child, index) => validateComponent(child, [...path, "children", index], depth + 1, context, item));
    }
    case "text":
      return expression("text") && oneOf("style", ["body", "heading", "muted", "strong"]);
    case "metric":
      return needLabel("label") && expression("value");
    case "divider":
      return true;
    case "input": {
      if (!needLabel("label") || !oneOf("inputType", ["text", "number", "date"])) return false;
      if ("placeholder" in record && !shortText(record.placeholder, 120)) {
        context.issue([...path, "placeholder"], "placeholder has at most 120 characters");
        return false;
      }
      return bindTo(record.inputType === "number" ? ["number"] : ["text"]);
    }
    case "select": {
      const options = record.options;
      if (!Array.isArray(options) || options.length < 2 || options.length > 12 || !options.every(label) || new Set(options).size !== options.length) {
        context.issue([...path, "options"], "options are 2 to 12 unique labels");
        return false;
      }
      return needLabel("label") && bindTo(["text"]);
    }
    case "toggle":
      return needLabel("label") && bindTo(["boolean"]);
    case "slider": {
      const { min, max, step } = record;
      if (typeof min !== "number" || typeof max !== "number" || !Number.isFinite(min) || !Number.isFinite(max) || min >= max) {
        context.issue(path, "slider needs finite min < max");
        return false;
      }
      if (step !== undefined && (typeof step !== "number" || !(step > 0) || (max - min) / step > 1_000_000)) {
        context.issue([...path, "step"], "step is positive, with at most 1,000,000 steps");
        return false;
      }
      return needLabel("label") && bindTo(["number"]);
    }
    case "button":
      return needLabel("label") && oneOf("variant", ["primary", "secondary"]) && validateActions(record.actions, [...path, "actions"], context) !== null;
    case "list": {
      if (("bind" in record) === ("items" in record)) {
        context.issue(path, "a list has exactly one of bind (a list variable) or items (a list expression)");
        return false;
      }
      if ("bind" in record && !bindTo(["list"])) return false;
      if (!("bind" in record) && (record.check !== undefined || record.removable !== undefined)) {
        context.issue(path, "check and removable need bind");
        return false;
      }
      if ("check" in record && !(typeof record.check === "string" && /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/u.test(record.check))) {
        context.issue([...path, "check"], "check names a record field");
        return false;
      }
      if ("removable" in record && typeof record.removable !== "boolean") {
        context.issue([...path, "removable"], "removable is true or false");
        return false;
      }
      if ("empty" in record && !label(record.empty)) {
        context.issue([...path, "empty"], "empty is 1 to 120 characters");
        return false;
      }
      return expression("items", item) && expression("text", true) && expression("detail", true);
    }
    case "table": {
      const columns = record.columns;
      if (!Array.isArray(columns) || columns.length < 1 || columns.length > 8) {
        context.issue([...path, "columns"], "a table has 1 to 8 columns");
        return false;
      }
      for (const [index, column] of columns.entries()) {
        const at = [...path, "columns", index];
        if (typeof column !== "object" || column === null || Object.keys(column).some((key) => key !== "label" && key !== "value") || !label((column as { label?: unknown }).label) || !("value" in column)) {
          context.issue(at, "a column is {label, value}");
          return false;
        }
        const issue = toolExpressionIssue((column as { value: unknown }).value, context.kinds, true);
        if (issue) {
          context.issue([...at, "value"], issue);
          return false;
        }
      }
      return expression("rows", item);
    }
    case "chart": {
      const fieldOk = (key: string) => {
        if (typeof record[key] === "string" && /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/u.test(record[key] as string)) return true;
        context.issue([...path, key], `${key} names a record field`);
        return false;
      };
      return oneOf("mark", ["bar", "line", "area", "point"]) && oneOf("xType", ["nominal", "ordinal", "quantitative", "temporal"]) && fieldOk("x") && fieldOk("y") && expression("rows", item);
    }
    case "timer": {
      if (!needLabel("label") || !oneOf("mode", ["countdown", "stopwatch", "interval"])) return false;
      if (record.mode === "countdown" && !integer("seconds", 1, 86_400, true)) return false;
      if (record.mode === "interval" && !(integer("work", 1, 3_600, true) && integer("rest", 0, 3_600, true) && integer("rounds", 1, 50, true))) return false;
      const extra = record.mode === "countdown" ? ["work", "rest", "rounds"] : record.mode === "interval" ? ["seconds"] : ["seconds", "work", "rest", "rounds", "onDone"];
      const wrong = extra.filter((key) => key in record);
      if (wrong.length) {
        context.issue(path, `a ${String(record.mode)} timer has no ${wrong.join(", ")}`);
        return false;
      }
      return !("onDone" in record) || validateActions(record.onDone, [...path, "onDone"], context, 4) !== null;
    }
    case "celebrate": {
      if (!shortText(record.message, 200) || !record.message.trim()) {
        context.issue([...path, "message"], "message is 1 to 200 characters");
        return false;
      }
      return true;
    }
  }
}

const stateEntry = z.strictObject({ name: answerId.refine((name) => name !== "item" && name !== "index", "item and index are reserved"), value: z.unknown() });

export const toolComponentSchema = z
  .strictObject({
    ...answerComponentBase,
    type: z.literal("tool"),
    seed: z.number().int().min(0).max(2_147_483_647).optional(),
    state: z.array(stateEntry).max(TOOL_MAX_STATE_VARIABLES).optional(),
    root: z.unknown(),
  })
  .superRefine((value, ctx) => {
    const issue = (path: Array<string | number>, message: string) => ctx.addIssue({ code: "custom", path, message });
    const kinds = new Map<string, ToolValueKind>();
    const defaults: Record<string, ToolValue> = {};
    for (const [index, entry] of (value.state ?? []).entries()) {
      if (kinds.has(entry.name)) return issue(["state", index, "name"], `${entry.name} is declared twice`);
      const kind = toolValueKind(entry.value);
      if (!kind || kind === "null" || !isToolValue(entry.value))
        return issue(["state", index, "value"], "a state value is a number, text (2000 characters), boolean, list (200 items) or record (12 scalar fields)");
      kinds.set(entry.name, kind);
      defaults[entry.name] = entry.value as ToolValue;
    }
    if (new TextEncoder().encode(JSON.stringify(defaults)).byteLength > TOOL_MAX_STATE_BYTES)
      return issue(["state"], "the state is at most 32 KiB");
    validateComponent(value.root, ["root"], 1, { kinds, defaults, issue, count: 0 }, false);
  });

export type ToolCard = z.infer<typeof toolComponentSchema>;
/** The validated component tree of a parsed card. */
export const toolRoot = (card: ToolCard): ToolComponent => card.root as ToolComponent;

