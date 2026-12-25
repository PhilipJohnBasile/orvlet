// The bounded, deterministic function library of `tool` answer cards (specs/answer-tools.md,
// "Expressions"). Orvlet's own implementation: pure, no I/O, no clock, no eval. Every function either
// returns a value within the size limits or gives `undefined` ("unavailable").
import { answerSeededRandom } from "./primitives.js";

export type ToolScalar = number | string | boolean | null;
export type ToolRecord = { [field: string]: ToolScalar };
export type ToolValue = ToolScalar | ToolRecord | Array<ToolScalar | ToolRecord>;
export type ToolValueKind = "number" | "text" | "boolean" | "list" | "record" | "null";

export const TOOL_MAX_LIST_ITEMS = 200;
export const TOOL_MAX_TEXT_CHARS = 2_000;
export const TOOL_MAX_RECORD_FIELDS = 12;
export const TOOL_EVALUATION_BUDGET = 20_000;
export const TOOL_MAX_ARGUMENTS = 8;

/** Arity of every function: [min, max] arguments. */
export const TOOL_FUNCTIONS: Readonly<Record<string, readonly [number, number]>> = Object.freeze({
  plugin: [1, 5],
  add: [2, 2], sub: [2, 2], mul: [2, 2], div: [2, 2], mod: [2, 2], pow: [2, 2], min: [2, 2], max: [2, 2],
  abs: [1, 1], neg: [1, 1], round: [1, 2], floor: [1, 1], ceil: [1, 1], sqrt: [1, 1], clamp: [3, 3],
  payment: [3, 3],
  eq: [2, 2], ne: [2, 2], lt: [2, 2], le: [2, 2], gt: [2, 2], ge: [2, 2],
  and: [2, 8], or: [2, 8], not: [1, 1], if: [3, 3],
  text: [1, 1], concat: [1, 8], upper: [1, 1], lower: [1, 1], trim: [1, 1], contains: [2, 2],
  format: [1, 2], currency: [2, 2], plural: [3, 3], split: [2, 2], join: [2, 3],
  list: [0, 8], len: [1, 1], append: [2, 2], remove: [2, 2], at: [2, 2], first: [1, 1], last: [1, 1],
  toggle: [3, 3], setField: [4, 4], where: [3, 3], pluck: [2, 2], sum: [1, 2], average: [1, 2],
  count: [1, 2], sort: [1, 3], unique: [1, 1], range: [1, 1], shuffle: [2, 2], group: [2, 2],
  record: [2, 8], get: [2, 2],
  addDays: [2, 2], addMonths: [2, 2], daysBetween: [2, 2], weekday: [1, 1], formatDate: [1, 1],
  random: [1, 1],
});

export type ToolExpression = ToolScalar | [string, ...ToolExpression[]];

/** Resolves a plugin-declared answer function (specs/plugin-answer-functions.md, row 1955). */
export type ToolFunctionResolver = (reference: string, args: readonly ToolValue[]) => ToolValue | undefined;

export interface ToolScope {
  values: Readonly<Record<string, ToolValue>>;
  item?: ToolValue;
  index?: number;
  seed: number;
  /** Enabled plugin functions, when the card is rendered with a plugin table. */
  functions?: ToolFunctionResolver;
}

class Unavailable extends Error {}
const fail = (): never => {
  throw new Unavailable();
};

export function toolValueKind(value: unknown): ToolValueKind | null {
  if (value === null) return "null";
  if (typeof value === "number") return Number.isFinite(value) ? "number" : null;
  if (typeof value === "string") return "text";
  if (typeof value === "boolean") return "boolean";
  if (Array.isArray(value)) return "list";
  if (typeof value === "object") return "record";
  return null;
}

const isRecord = (value: unknown): value is ToolRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const scalar = (value: unknown): value is ToolScalar =>
  value === null || typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value));
const RESERVED = new Set(["__proto__", "constructor", "prototype"]);

/** Whether a value is within the declared shape and size limits (stored state is re-checked with it). */
export function isToolValue(value: unknown): value is ToolValue {
  const record = (entry: unknown) =>
    isRecord(entry) &&
    Object.keys(entry).length <= TOOL_MAX_RECORD_FIELDS &&
    Object.entries(entry).every(([key, field]) => !RESERVED.has(key) && key.length <= 64 && scalar(field) && (typeof field !== "string" || field.length <= TOOL_MAX_TEXT_CHARS));
  if (typeof value === "string") return value.length <= TOOL_MAX_TEXT_CHARS;
  if (scalar(value)) return true;
  if (Array.isArray(value))
    return value.length <= TOOL_MAX_LIST_ITEMS && value.every((entry) => (scalar(entry) && (typeof entry !== "string" || entry.length <= TOOL_MAX_TEXT_CHARS)) || record(entry));
  return record(value);
}

const num = (value: ToolValue | undefined): number => (typeof value === "number" && Number.isFinite(value) ? value : fail());
const str = (value: ToolValue | undefined): string => (typeof value === "string" ? value : fail());
const list = (value: ToolValue | undefined): Array<ToolScalar | ToolRecord> => (Array.isArray(value) ? value : fail());
const int = (value: ToolValue | undefined): number => {
  const n = num(value);
  return Number.isInteger(n) ? n : fail();
};
const truthy = (value: ToolValue | undefined): boolean =>
  value === true || (typeof value === "number" && value !== 0) || (typeof value === "string" && value.length > 0) || (Array.isArray(value) && value.length > 0);
const fieldName = (value: ToolValue | undefined): string => {
  const name = str(value);
  return name && !RESERVED.has(name) && name.length <= 64 ? name : fail();
};
const finite = (value: number): number => (Number.isFinite(value) ? value : fail());
const text = (value: string): string => (value.length <= TOOL_MAX_TEXT_CHARS ? value : fail());
const bounded = <T,>(items: T[]): T[] => (items.length <= TOOL_MAX_LIST_ITEMS ? items : fail());

/** Display text of a value: numbers without float residue, booleans as Yes/No, lists joined. */
export function toolDisplayText(value: ToolValue | undefined): string {
  if (value === undefined) return "—";
  if (value === null) return "";
  if (typeof value === "number") return String(Math.round(value * 1e9) / 1e9);
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map((entry) => toolDisplayText(entry)).join(", ");
  return Object.entries(value).map(([key, field]) => `${key}: ${toolDisplayText(field)}`).join(", ");
}

function equal(a: ToolValue | undefined, b: ToolValue | undefined): boolean {
  if (typeof a === "number" && typeof b === "number") return Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
  return JSON.stringify(a) === JSON.stringify(b);
}

// Dates are YYYY-MM-DD in the proleptic Gregorian calendar, counted in whole UTC days.
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/u;
const DAY_MS = 86_400_000;
export function toolDateDay(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const match = DATE.exec(value);
  if (!match) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const time = Date.UTC(year, month - 1, day);
  const back = new Date(time);
  return back.getUTCFullYear() === year && back.getUTCMonth() === month - 1 && back.getUTCDate() === day ? time / DAY_MS : null;
}
const dayOf = (value: ToolValue | undefined): number => toolDateDay(value) ?? fail();
const dateText = (day: number): string => {
  const date = new Date(day * DAY_MS);
  const year = date.getUTCFullYear();
  if (year < 1 || year > 9999) fail();
  return `${String(year).padStart(4, "0")}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-${String(date.getUTCDate()).padStart(2, "0")}`;
};
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const field = (entry: ToolScalar | ToolRecord, name: string): ToolScalar =>
  isRecord(entry) && Object.hasOwn(entry, name) ? entry[name]! : fail();
const numbersOf = (items: Array<ToolScalar | ToolRecord>, name?: ToolValue): number[] => {
  const key = name === undefined ? undefined : fieldName(name);
  return items.map((entry) => num(key === undefined ? (entry as ToolValue) : field(entry, key)));
};

function formatNumber(value: number, decimals: number): string {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 8) fail();
  return value.toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

/** Reference resolution: `$name`, `$name.field`, `$item`, `$item.field`, `$index`. */
export const TOOL_REFERENCE = /^\$([a-zA-Z][a-zA-Z0-9_-]{0,63})(?:\.([a-zA-Z][a-zA-Z0-9_-]{0,63}))?$/u;
export function isToolReference(value: string): boolean {
  return /^\$[a-zA-Z]/u.test(value);
}

function resolve(reference: string, scope: ToolScope): ToolValue {
  const match = TOOL_REFERENCE.exec(reference);
  if (!match) return fail();
  const [, name, part] = match;
  let base: ToolValue | undefined;
  if (name === "item") base = scope.item;
  else if (name === "index") base = scope.index;
  else base = Object.hasOwn(scope.values, name!) ? scope.values[name!] : undefined;
  if (base === undefined) return fail();
  if (part === undefined) return base;
  return isRecord(base) && Object.hasOwn(base, part) ? base[part]! : fail();
}

/** Evaluates an expression; `undefined` means unavailable (a limit, a type error or a missing value). */
export function evaluateToolExpression(
  expression: unknown,
  scope: ToolScope,
  budget: { remaining: number } = { remaining: TOOL_EVALUATION_BUDGET },
): ToolValue | undefined {
  const charge = (cost: number) => {
    budget.remaining -= cost;
    if (budget.remaining < 0) fail();
  };
  const visit = (node: unknown): ToolValue => {
    charge(1);
    if (node === null || typeof node === "boolean") return node;
    if (typeof node === "number") return finite(node);
    if (typeof node === "string") return isToolReference(node) ? resolve(node, scope) : text(node);
    if (!Array.isArray(node) || typeof node[0] !== "string" || !Object.hasOwn(TOOL_FUNCTIONS, node[0])) return fail();
    const [name, ...args] = node as [string, ...unknown[]];
    const [min, max] = TOOL_FUNCTIONS[name]!;
    if (args.length < min || args.length > max) return fail();
    if (name === "if") return truthy(visit(args[0])) ? visit(args[1]) : visit(args[2]);
    if (name === "and") return args.every((arg) => truthy(visit(arg)));
    if (name === "or") return args.some((arg) => truthy(visit(arg)));
    if (name === "text") return typeof args[0] === "string" ? text(args[0]) : fail();
    const v = args.map(visit);
    const items = () => {
      const result = list(v[0]);
      charge(result.length);
      return result;
    };
    switch (name) {
      case "plugin": {
        // The first argument is a literal reference; the rest are the function's typed arguments.
        // A card without an enabled plugin table has no resolver, so the call is unavailable.
        const reference = text(str(v[0]));
        const resolved = scope.functions?.(reference, v.slice(1));
        return resolved === undefined ? fail() : resolved;
      }
      case "add": return finite(num(v[0]) + num(v[1]));
      case "sub": return finite(num(v[0]) - num(v[1]));
      case "mul": return finite(num(v[0]) * num(v[1]));
      case "div": return num(v[1]) === 0 ? fail() : finite(num(v[0]) / num(v[1]));
      case "mod": return num(v[1]) === 0 ? fail() : finite(((num(v[0]) % num(v[1])) + num(v[1])) % num(v[1]));
      case "pow": return finite(Math.pow(num(v[0]), num(v[1])));
      case "min": return Math.min(num(v[0]), num(v[1]));
      case "max": return Math.max(num(v[0]), num(v[1]));
      case "abs": return Math.abs(num(v[0]));
      case "neg": return -num(v[0]);
      case "round": {
        const digits = v[1] === undefined ? 0 : int(v[1]);
        if (digits < 0 || digits > 8) fail();
        const factor = 10 ** digits;
        return Math.round(num(v[0]) * factor) / factor;
      }
      case "floor": return Math.floor(num(v[0]));
      case "ceil": return Math.ceil(num(v[0]));
      case "sqrt": return num(v[0]) < 0 ? fail() : Math.sqrt(num(v[0]));
      case "clamp": return Math.min(Math.max(num(v[0]), num(v[1])), num(v[2]));
      case "payment": {
        const [principal, rate, months] = [num(v[0]), num(v[1]) / 1200, int(v[2])];
        if (months <= 0) fail();
        return finite(rate === 0 ? principal / months : (principal * rate) / (1 - Math.pow(1 + rate, -months)));
      }
      case "eq": return equal(v[0], v[1]);
      case "ne": return !equal(v[0], v[1]);
      case "lt": return num(v[0]) < num(v[1]) && !equal(v[0], v[1]);
      case "le": return num(v[0]) < num(v[1]) || equal(v[0], v[1]);
      case "gt": return num(v[0]) > num(v[1]) && !equal(v[0], v[1]);
      case "ge": return num(v[0]) > num(v[1]) || equal(v[0], v[1]);
      case "not": return !truthy(v[0]);
      case "concat": return text(v.map((part) => toolDisplayText(part)).join(""));
      case "upper": return str(v[0]).toLocaleUpperCase("en-US");
      case "lower": return str(v[0]).toLocaleLowerCase("en-US");
      case "trim": return str(v[0]).trim();
      case "contains":
        if (typeof v[0] === "string") return v[0].toLocaleLowerCase("en-US").includes(str(v[1]).toLocaleLowerCase("en-US"));
        return items().some((entry) => equal(entry, v[1]));
      case "format": return formatNumber(num(v[0]), v[1] === undefined ? 0 : int(v[1]));
      case "currency": {
        const code = str(v[1]);
        if (!/^[A-Z]{3}$/u.test(code)) fail();
        try {
          return num(v[0]).toLocaleString("en-US", { style: "currency", currency: code });
        } catch {
          return fail();
        }
      }
      case "plural": return num(v[0]) === 1 ? str(v[1]) : str(v[2]);
      case "split": {
        const separator = str(v[1]);
        if (!separator) fail();
        return bounded(str(v[0]).split(separator).map((part) => part.trim()).filter(Boolean));
      }
      case "join": {
        const key = v[2] === undefined ? undefined : fieldName(v[2]);
        return text(items().map((entry) => toolDisplayText(key === undefined ? (entry as ToolValue) : field(entry, key))).join(str(v[1])));
      }
      case "list": return bounded(v.map((entry) => (scalar(entry) || isRecord(entry) ? entry : fail())));
      case "len": return typeof v[0] === "string" ? v[0].length : items().length;
      case "append": {
        const entry = v[1];
        if (!(scalar(entry) || isRecord(entry))) fail();
        return bounded([...items(), entry as ToolScalar | ToolRecord]);
      }
      case "remove": {
        const all = items();
        const index = int(v[1]);
        return index >= 0 && index < all.length ? all.filter((_, at) => at !== index) : fail();
      }
      case "at": {
        const all = items();
        const index = int(v[1]);
        return index >= 0 && index < all.length ? all[index]! : fail();
      }
      case "first": return items()[0] ?? fail();
      case "last": return items().at(-1) ?? fail();
      case "toggle":
      case "setField": {
        const all = items();
        const index = int(v[1]);
        const key = fieldName(v[2]);
        const entry = all[index];
        if (!isRecord(entry)) return fail();
        const next = name === "toggle" ? !(entry[key] === true) : v[3];
        if (!scalar(next)) fail();
        if (!Object.hasOwn(entry, key) && Object.keys(entry).length >= TOOL_MAX_RECORD_FIELDS) fail();
        return all.map((current, at) => (at === index ? { ...entry, [key]: next as ToolScalar } : current));
      }
      case "where": {
        const key = fieldName(v[1]);
        return items().filter((entry) => isRecord(entry) && Object.hasOwn(entry, key) && equal(entry[key]!, v[2]));
      }
      case "pluck": {
        const key = fieldName(v[1]);
        return items().map((entry) => field(entry, key));
      }
      case "sum": return finite(numbersOf(items(), v[1]).reduce((total, value) => total + value, 0));
      case "average": {
        const values = numbersOf(items(), v[1]);
        return values.length ? finite(values.reduce((total, value) => total + value, 0) / values.length) : fail();
      }
      case "count": {
        const key = v[1] === undefined ? undefined : fieldName(v[1]);
        return items().filter((entry) => (key === undefined ? truthy(entry as ToolValue) : isRecord(entry) && truthy(entry[key]))).length;
      }
      case "sort": {
        const key = v[1] === undefined || v[1] === null ? undefined : fieldName(v[1]);
        const direction = v[2] === undefined ? "asc" : str(v[2]);
        if (direction !== "asc" && direction !== "desc") fail();
        const all = items();
        charge(all.length * 8);
        const pick = (entry: ToolScalar | ToolRecord) => (key === undefined ? entry : isRecord(entry) ? entry[key] ?? null : null);
        const sorted = all.toSorted((a, b) => {
          const [left, right] = [pick(a), pick(b)];
          const delta = typeof left === "number" && typeof right === "number" ? left - right : toolDisplayText(left as ToolValue).localeCompare(toolDisplayText(right as ToolValue), "en", { numeric: true });
          return direction === "desc" ? -delta : delta;
        });
        return sorted;
      }
      case "unique": {
        const seen = new Set<string>();
        return items().filter((entry) => {
          const key = JSON.stringify(entry);
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
      }
      case "range": {
        const n = int(v[0]);
        if (n < 0 || n > TOOL_MAX_LIST_ITEMS) fail();
        charge(n);
        return Array.from({ length: n }, (_, index) => index + 1);
      }
      case "shuffle": {
        const all = [...items()];
        const salt = num(v[1]);
        for (let index = all.length - 1; index > 0; index--) {
          const swap = Math.floor(answerSeededRandom(scope.seed * 7_919 + salt * 104_729 + index) * (index + 1));
          [all[index], all[swap]] = [all[swap]!, all[index]!];
        }
        return all;
      }
      case "group": {
        const key = fieldName(v[1]);
        const counts = new Map<string, { key: ToolScalar; count: number }>();
        for (const entry of items()) {
          const value = field(entry, key);
          const id = JSON.stringify(value);
          const current = counts.get(id) ?? { key: value, count: 0 };
          current.count++;
          counts.set(id, current);
        }
        return [...counts.values()].map((entry) => ({ key: entry.key, count: entry.count }));
      }
      case "record": {
        if (v.length % 2 !== 0) fail();
        const out: ToolRecord = {};
        for (let index = 0; index < v.length; index += 2) {
          const key = fieldName(v[index]);
          const value = v[index + 1];
          if (!scalar(value)) fail();
          out[key] = value as ToolScalar;
        }
        return out;
      }
      case "get": {
        const key = fieldName(v[1]);
        return isRecord(v[0]) && Object.hasOwn(v[0], key) ? v[0][key]! : fail();
      }
      case "addDays": return dateText(dayOf(v[0]) + int(v[1]));
      case "addMonths": {
        const date = new Date(dayOf(v[0]) * DAY_MS);
        const months = int(v[1]);
        const target = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + months, 1));
        const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
        target.setUTCDate(Math.min(date.getUTCDate(), lastDay));
        return dateText(target.getTime() / DAY_MS);
      }
      case "daysBetween": return dayOf(v[1]) - dayOf(v[0]);
      case "weekday": return WEEKDAYS[new Date(dayOf(v[0]) * DAY_MS).getUTCDay()]!;
      case "formatDate": {
        const date = new Date(dayOf(v[0]) * DAY_MS);
        return `${WEEKDAYS[date.getUTCDay()]!.slice(0, 3)} ${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
      }
      case "random": return answerSeededRandom(scope.seed * 7_919 + num(v[0]) * 104_729);
      default: return fail();
    }
  };
  try {
    const result = visit(expression);
    return isToolValue(result) ? result : undefined;
  } catch (error) {
    if (error instanceof Unavailable || error instanceof RangeError) return undefined;
    throw error;
  }
}
