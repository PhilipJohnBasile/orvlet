// A2UI data model values, JSON Pointers, dynamic values and basic-catalog functions
// (specs/a2ui-surfaces.md). Orvlet's own implementation of the public v0.9 specification; pure.

import { A2UI_MCP_PURE_FUNCTIONS, callA2uiMcpFunction } from "./mcpFunctions.js";

export type A2uiJson = null | boolean | number | string | A2uiJson[] | { [key: string]: A2uiJson };

export const A2UI_MAX_STRING_CHARS = 2_000;
export const A2UI_MAX_MODEL_BYTES = 64 * 1024;
export const A2UI_MAX_MODEL_DEPTH = 16;
export const A2UI_MAX_FUNCTION_DEPTH = 8;
export const A2UI_MAX_REGEX_CHARS = 200;

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export const isA2uiRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Segments of a JSON Pointer ("/a/b~1c" → ["a", "b/c"]); null when malformed or unsafe. */
export function parseA2uiPointer(pointer: string): string[] | null {
  if (pointer === "" || pointer === "/") return [];
  if (!pointer.startsWith("/") || pointer.length > 512) return null;
  const segments = pointer
    .slice(1)
    .split("/")
    .map((segment) => segment.replaceAll("~1", "/").replaceAll("~0", "~"));
  if (segments.length > A2UI_MAX_MODEL_DEPTH || segments.some((segment) => FORBIDDEN_KEYS.has(segment))) return null;
  return segments;
}

export function formatA2uiPointer(segments: readonly string[]): string {
  return segments.length === 0 ? "/" : `/${segments.map((segment) => segment.replaceAll("~", "~0").replaceAll("/", "~1")).join("/")}`;
}

/**
 * A data-binding path: absolute ("/items/0") or, inside a template, relative to the current item
 * ("name" or "address/city").
 */
export function resolveA2uiPath(path: string, base: readonly string[]): string[] | null {
  if (path.startsWith("/") || path === "") return parseA2uiPointer(path);
  const relative = parseA2uiPointer(`/${path}`);
  return relative ? [...base, ...relative] : null;
}

export function getA2uiValue(model: A2uiJson | undefined, segments: readonly string[]): A2uiJson | undefined {
  let node: A2uiJson | undefined = model;
  for (const segment of segments) {
    if (Array.isArray(node)) {
      if (!/^(0|[1-9]\d*)$/u.test(segment)) return undefined;
      node = node[Number(segment)];
    } else if (isA2uiRecord(node)) {
      node = Object.hasOwn(node, segment) ? (node as Record<string, A2uiJson>)[segment] : undefined;
    } else return undefined;
  }
  return node;
}

/** A copy of `model` with the value at `segments` replaced (or removed when `value` is undefined). */
export function setA2uiValue(model: A2uiJson | undefined, segments: readonly string[], value: A2uiJson | undefined): A2uiJson | undefined {
  if (segments.length === 0) return value;
  const [head, ...rest] = segments as [string, ...string[]];
  if (FORBIDDEN_KEYS.has(head)) return model;
  if (Array.isArray(model) && (/^(0|[1-9]\d*)$/u.test(head) || head === "-")) {
    const index = head === "-" ? model.length : Number(head);
    if (index > model.length) return model;
    const copy = [...model];
    const next = setA2uiValue(copy[index], rest, value);
    if (next === undefined) copy.splice(index, 1);
    else copy[index] = next;
    return copy;
  }
  const base: Record<string, A2uiJson> = isA2uiRecord(model) ? { ...(model as Record<string, A2uiJson>) } : {};
  const next = setA2uiValue(Object.hasOwn(base, head) ? base[head] : undefined, rest, value);
  if (next === undefined) delete base[head];
  else base[head] = next;
  return base;
}

/** Whether a value is plain JSON within the model bounds. */
export function isBoundedA2uiJson(value: unknown, depth = 0): value is A2uiJson {
  if (depth > A2UI_MAX_MODEL_DEPTH) return false;
  if (value === null || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "string") return value.length <= 16 * 1024;
  if (Array.isArray(value)) return value.length <= 1_000 && value.every((item) => isBoundedA2uiJson(item, depth + 1));
  if (isA2uiRecord(value))
    return Object.keys(value).every((key) => !FORBIDDEN_KEYS.has(key)) && Object.values(value).every((item) => isBoundedA2uiJson(item, depth + 1));
  return false;
}

export interface A2uiEvalContext {
  model: A2uiJson | undefined;
  /** The current template item's pointer segments; [] outside templates. */
  base: readonly string[];
  /** Set only on surfaces that use the mcp catalog: enables its pure functions; `callMcpTool` evaluates to `results[0]`. */
  mcp?: { results: readonly A2uiJson[] };
}

const boundedString = (value: string) => (value.length > A2UI_MAX_STRING_CHARS ? value.slice(0, A2UI_MAX_STRING_CHARS) : value);

/** Text for a resolved value, as Orvlet shows it. */
export function a2uiText(value: A2uiJson | undefined): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return boundedString(value);
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return boundedString(JSON.stringify(value));
}

/** Functions the renderer evaluates; anything else (for example openUrl) is never executed. */
export const A2UI_FUNCTIONS = [
  "required",
  "regex",
  "length",
  "numeric",
  "email",
  "formatString",
  "formatNumber",
  "formatCurrency",
  "formatDate",
  "pluralize",
  "and",
  "or",
  "not",
] as const;
const FUNCTION_SET = new Set<string>([...A2UI_FUNCTIONS, "@index"]);

/** The innermost template index: the last pointer segment of the current item, when it is an array index. */
export function a2uiTemplateIndex(base: readonly string[]): number | undefined {
  const last = base.at(-1);
  return last !== undefined && /^(0|[1-9]\d{0,5})$/u.test(last) ? Number(last) : undefined;
}

export function isA2uiFunctionCall(value: unknown): value is { call: string; args?: Record<string, unknown> } {
  return isA2uiRecord(value) && typeof value.call === "string";
}

/** Resolves a DynamicValue: a literal, `{path}` or a function call. Undefined when it cannot be resolved. */
export function resolveA2uiDynamic(value: unknown, context: A2uiEvalContext, depth = 0): A2uiJson | undefined {
  if (depth > A2UI_MAX_FUNCTION_DEPTH) return undefined;
  if (value === null || typeof value === "boolean" || typeof value === "number") return value as A2uiJson;
  if (typeof value === "string") return boundedString(value);
  if (Array.isArray(value)) return isBoundedA2uiJson(value) ? value : undefined;
  if (!isA2uiRecord(value)) return undefined;
  if (typeof value.path === "string" && Object.keys(value).length === 1) {
    const segments = resolveA2uiPath(value.path, context.base);
    return segments ? getA2uiValue(context.model, segments) : undefined;
  }
  if (isA2uiFunctionCall(value)) return callA2uiFunction(value.call, isA2uiRecord(value.args) ? value.args : {}, context, depth + 1);
  return undefined;
}

export const resolveA2uiString = (value: unknown, context: A2uiEvalContext): string => a2uiText(resolveA2uiDynamic(value, context));

export function resolveA2uiNumber(value: unknown, context: A2uiEvalContext): number | undefined {
  const resolved = resolveA2uiDynamic(value, context);
  if (typeof resolved === "number") return resolved;
  if (typeof resolved === "string" && resolved.trim() && Number.isFinite(Number(resolved))) return Number(resolved);
  return undefined;
}

export function resolveA2uiBoolean(value: unknown, context: A2uiEvalContext): boolean {
  return resolveA2uiDynamic(value, context) === true;
}

/**
 * Whether a regex pattern is safe to run on bounded input: short, compilable, no back-references
 * and no quantified group that itself contains a quantifier (the classic catastrophic shapes).
 */
export function safeA2uiRegex(pattern: string, flags = "u"): RegExp | null {
  if (pattern.length > A2UI_MAX_REGEX_CHARS) return null;
  if (/\\[1-9]|\\k</u.test(pattern)) return null;
  if (/\((?:[^()\\]|\\.)*[+*}](?:[^()\\]|\\.)*\)\s*[+*{]/u.test(pattern)) return null;
  try {
    return new RegExp(pattern, flags);
  } catch {
    return null;
  }
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const pad = (value: number, width = 2) => String(value).padStart(width, "0");

/** Formats an ISO date (date-only values in UTC, date-times in local time) with a small token set. */
export function formatA2uiDate(value: A2uiJson | undefined, format: string): string {
  let date: Date | null = null;
  let utc = false;
  if (typeof value === "number" && Number.isFinite(value)) date = new Date(value);
  else if (typeof value === "string" && value.length <= 64) {
    utc = /^\d{4}-\d{2}-\d{2}$/u.test(value);
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) date = new Date(parsed);
  }
  if (!date || Number.isNaN(date.getTime())) return a2uiText(value);
  const part = {
    y: utc ? date.getUTCFullYear() : date.getFullYear(),
    M: utc ? date.getUTCMonth() : date.getMonth(),
    d: utc ? date.getUTCDate() : date.getDate(),
    H: utc ? date.getUTCHours() : date.getHours(),
    m: utc ? date.getUTCMinutes() : date.getMinutes(),
    w: utc ? date.getUTCDay() : date.getDay(),
  };
  return format
    .slice(0, 100)
    .replace(/yyyy|MMM|MM|dd|HH|mm|EEE/gu, (token) => {
      switch (token) {
        case "yyyy":
          return pad(part.y, 4);
        case "MMM":
          return MONTHS[part.M]!;
        case "MM":
          return pad(part.M + 1);
        case "dd":
          return pad(part.d);
        case "HH":
          return pad(part.H);
        case "mm":
          return pad(part.m);
        default:
          return DAYS[part.w]!;
      }
    });
}

function numberFormat(options: Intl.NumberFormatOptions, value: number): string | undefined {
  try {
    return new Intl.NumberFormat("en-US", options).format(value);
  } catch {
    return undefined;
  }
}

function decimalsOf(value: unknown, context: A2uiEvalContext): number | undefined {
  const decimals = resolveA2uiNumber(value, context);
  return decimals === undefined ? undefined : Math.min(10, Math.max(0, Math.round(decimals)));
}

/**
 * `${/path}` and `${relative/path}` are replaced by their values and `${@index(offset: n)}` by the
 * template index; `\${` is a literal `${`; any other `${…}` stays as written.
 */
export function formatA2uiString(template: string, context: A2uiEvalContext): string {
  const index = a2uiTemplateIndex(context.base);
  const text = template
    .slice(0, A2UI_MAX_STRING_CHARS)
    .replaceAll("\\${", "\u0000")
    .replace(/\$\{@index\((?:\s*offset\s*:\s*(-?\d{1,6})\s*)?\)\}/gu, (whole, offset: string | undefined) =>
      index === undefined ? whole : String(index + Number(offset ?? 0)),
    )
    .replace(/\$\{([^{}()]{0,200})\}/gu, (whole, path: string) => {
      const segments = resolveA2uiPath(path.trim(), context.base);
      return segments && path.trim() ? a2uiText(getA2uiValue(context.model, segments)) : whole;
    })
    .replaceAll("\u0000", "${");
  return boundedString(text);
}

function callA2uiFunction(name: string, args: Record<string, unknown>, context: A2uiEvalContext, depth: number): A2uiJson | undefined {
  // The one tool call of an action evaluates to its awaited result (specs/a2ui-surfaces.md, "MCP catalog").
  if (context.mcp && name === "callMcpTool") return context.mcp.results[0];
  if (context.mcp && (A2UI_MCP_PURE_FUNCTIONS as readonly string[]).includes(name)) {
    const resolved = Object.fromEntries(Object.entries(args).map(([key, value]) => [key, resolveA2uiDynamic(value, context, depth)]));
    const value = callA2uiMcpFunction(name, resolved, safeA2uiRegex);
    return value !== undefined && isBoundedA2uiJson(value) ? value : undefined;
  }
  if (!FUNCTION_SET.has(name)) return undefined;
  const arg = (key: string) => (Object.hasOwn(args, key) ? resolveA2uiDynamic(args[key], context, depth) : undefined);
  switch (name) {
    case "required": {
      const value = arg("value");
      return !(value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0));
    }
    case "regex": {
      const value = a2uiText(arg("value"));
      const regex = typeof args.pattern === "string" ? safeA2uiRegex(args.pattern) : null;
      return regex ? regex.test(value) : false;
    }
    case "length": {
      const value = a2uiText(arg("value"));
      const min = resolveA2uiNumber(args.min, context);
      const max = resolveA2uiNumber(args.max, context);
      if (min === undefined && max === undefined) return false;
      const length = [...value].length;
      return (min === undefined || length >= min) && (max === undefined || length <= max);
    }
    case "numeric": {
      const value = resolveA2uiNumber(args.value, context);
      const min = resolveA2uiNumber(args.min, context);
      const max = resolveA2uiNumber(args.max, context);
      if (value === undefined || (min === undefined && max === undefined)) return false;
      return (min === undefined || value >= min) && (max === undefined || value <= max);
    }
    case "email":
      return /^[^\s@]{1,64}@[^\s@.]{1,63}(?:\.[^\s@.]{1,63})+$/u.test(a2uiText(arg("value")));
    case "formatString":
      return formatA2uiString(a2uiText(arg("value")), context);
    case "formatNumber": {
      const value = resolveA2uiNumber(args.value, context);
      if (value === undefined) return "";
      const decimals = decimalsOf(args.decimals, context);
      const grouping = Object.hasOwn(args, "grouping") ? arg("grouping") !== false : true;
      return (
        numberFormat(
          { useGrouping: grouping, ...(decimals === undefined ? {} : { minimumFractionDigits: decimals, maximumFractionDigits: decimals }) },
          value,
        ) ?? String(value)
      );
    }
    case "formatCurrency": {
      const value = resolveA2uiNumber(args.value, context);
      const currency = a2uiText(arg("currency")).toUpperCase();
      if (value === undefined || !/^[A-Z]{3}$/u.test(currency)) return "";
      const decimals = decimalsOf(args.decimals, context);
      const grouping = Object.hasOwn(args, "grouping") ? arg("grouping") !== false : true;
      return (
        numberFormat(
          {
            style: "currency",
            currency,
            useGrouping: grouping,
            ...(decimals === undefined ? {} : { minimumFractionDigits: decimals, maximumFractionDigits: decimals }),
          },
          value,
        ) ?? `${currency} ${value}`
      );
    }
    case "formatDate":
      return formatA2uiDate(arg("value"), a2uiText(arg("format")) || "yyyy-MM-dd");
    case "pluralize": {
      const value = resolveA2uiNumber(args.value, context);
      if (value === undefined) return a2uiText(arg("other"));
      if (value === 0 && Object.hasOwn(args, "zero")) return a2uiText(arg("zero"));
      const category = new Intl.PluralRules("en-US").select(value);
      return a2uiText(Object.hasOwn(args, category) ? arg(category) : arg("other"));
    }
    case "and":
    case "or": {
      const values = Array.isArray(args.values) ? args.values.slice(0, 32) : null;
      if (!values || values.length < 2) return false;
      const results = values.map((item) => resolveA2uiDynamic(item, context, depth) === true);
      return name === "and" ? results.every(Boolean) : results.some(Boolean);
    }
    case "not":
      return arg("value") !== true;
    case "@index": {
      const index = a2uiTemplateIndex(context.base);
      return index === undefined ? undefined : index + (resolveA2uiNumber(args.offset, context) ?? 0);
    }
    default:
      return undefined;
  }
}
