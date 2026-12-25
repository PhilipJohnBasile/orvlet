// Plugin answer-card functions (specs/plugin-answer-functions.md, row 1955). A plugin declares a
// typed table of pure functions as data; the body is the bounded answer-tool expression language,
// never JavaScript. This module is pure: no I/O, clock or randomness beyond the card seed.
import { z } from "zod";
import {
  TOOL_FUNCTIONS,
  TOOL_MAX_ARGUMENTS,
  evaluateToolExpression,
  toolDisplayText,
  toolValueKind,
  type ToolScope,
  type ToolValue,
  type ToolValueKind,
} from "./answer-cards/tool-functions.js";
import {
  TOOL_MAX_EXPRESSION_DEPTH,
  TOOL_MAX_EXPRESSION_NODES,
  toolExpressionIssue,
} from "./answer-cards/tool-model.js";

export const PLUGIN_ANSWER_FUNCTIONS_MAX = 16;
export const PLUGIN_ANSWER_ARGUMENTS_MAX = 4;
export const PLUGIN_ANSWER_FUNCTION_NAME = /^[a-z][a-z0-9_]{0,31}$/u;
export const PLUGIN_ANSWER_REFERENCE_SEPARATOR = "::";
/** The expression argument limit (`plugin` = reference + arguments). */
export const PLUGIN_ANSWER_CALL_MAX_ELEMENTS = PLUGIN_ANSWER_ARGUMENTS_MAX + 2;

export type PluginAnswerValueKind = "number" | "text" | "boolean";
export type PluginAnswerFormat = "plain" | "currency" | "percent" | "date";

export interface PluginAnswerArgument {
  name: string;
  type: PluginAnswerValueKind;
}

export interface PluginAnswerFunction {
  name: string;
  description: string;
  arguments: PluginAnswerArgument[];
  returns: PluginAnswerValueKind;
  format?: PluginAnswerFormat;
  body: unknown;
}

export interface PluginAnswerFunctionProblem {
  name?: string;
  error: string;
}

export interface PluginAnswerFunctionTable {
  functions: PluginAnswerFunction[];
  problems: PluginAnswerFunctionProblem[];
}

const kindSchema = z.enum(["number", "text", "boolean"]);
const argumentSchema = z
  .object({
    name: z.string().regex(PLUGIN_ANSWER_FUNCTION_NAME),
    type: kindSchema,
  })
  .strict();

const functionSchema = z
  .object({
    name: z.string().regex(PLUGIN_ANSWER_FUNCTION_NAME),
    description: z.string().trim().min(1).max(200),
    arguments: z.array(argumentSchema).max(PLUGIN_ANSWER_ARGUMENTS_MAX),
    returns: kindSchema,
    format: z.enum(["plain", "currency", "percent", "date"]).optional(),
    body: z.unknown(),
  })
  .strict();

export const pluginAnswerFunctionSchema = functionSchema;
export const pluginAnswerFunctionTableSchema = z.array(functionSchema).max(PLUGIN_ANSWER_FUNCTIONS_MAX);

export interface PluginAnswerFunctionEntry {
  pluginId: string;
  pluginName: string;
  reference: string;
  name: string;
  description: string;
  arguments: PluginAnswerArgument[];
  returns: PluginAnswerValueKind;
  format?: PluginAnswerFormat;
  /** The bounded expression body (valid functions only); it is data the renderer evaluates. */
  body?: unknown;
  error?: string;
}

/** The reference a `tool` card passes to the `plugin` function. */
export function pluginAnswerFunctionReference(pluginId: string, name: string): string {
  return `${pluginId}${PLUGIN_ANSWER_REFERENCE_SEPARATOR}${name}`;
}

function bodyContainsPluginCall(node: unknown): boolean {
  if (!Array.isArray(node)) return false;
  if (node[0] === "plugin") return true;
  return node.some((part) => bodyContainsPluginCall(part));
}

/** The first static problem with one function, or null. Uses the card expression rules. */
export function pluginAnswerFunctionIssue(entry: PluginAnswerFunction): string | null {
  const names = new Set<string>();
  for (const argument of entry.arguments) {
    if (names.has(argument.name)) return `argument ${JSON.stringify(argument.name)} is declared twice`;
    names.add(argument.name);
  }
  if (entry.format === "currency" || entry.format === "percent") {
    if (entry.returns !== "number") return `${entry.format} needs a number result`;
  }
  if (entry.format === "date" && entry.returns !== "text") return "date needs a text result";
  const kinds = new Map(entry.arguments.map((argument) => [argument.name, argument.type as ToolValueKind]));
  if (bodyContainsPluginCall(entry.body)) return "a plugin function cannot call another plugin function";
  const issue = toolExpressionIssue(entry.body, kinds, false);
  if (issue) return issue;
  return null;
}

function entryName(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const name = (value as { name?: unknown }).name;
  return typeof name === "string" ? name : undefined;
}

/**
 * Validates a manifest's `answerCardFunctions` value. Every invalid entry is reported with its
 * first error and left out of `functions`; nothing is repaired.
 */
export function readPluginAnswerFunctionTable(value: unknown): PluginAnswerFunctionTable {
  if (value === undefined) return { functions: [], problems: [] };
  if (!Array.isArray(value)) {
    return { functions: [], problems: [{ error: "answerCardFunctions must be an array." }] };
  }
  const functions: PluginAnswerFunction[] = [];
  const problems: PluginAnswerFunctionProblem[] = [];
  const names = new Set<string>();
  for (const [index, raw] of value.entries()) {
    const name = entryName(raw);
    const parsed = functionSchema.safeParse(raw);
    if (!parsed.success) {
      problems.push({
        ...(name ? { name } : {}),
        error: `answerCardFunctions.${index}: ${parsed.error.issues[0]?.message ?? "unknown error"}`,
      });
      continue;
    }
    if (names.has(parsed.data.name)) {
      problems.push({ name: parsed.data.name, error: `answerCardFunctions.${index}: the name ${JSON.stringify(parsed.data.name)} is declared twice` });
      continue;
    }
    const issue = pluginAnswerFunctionIssue(parsed.data);
    if (issue) {
      problems.push({ name: parsed.data.name, error: `answerCardFunctions.${index}: ${issue}` });
      continue;
    }
    names.add(parsed.data.name);
    functions.push(parsed.data);
  }
  if (value.length > PLUGIN_ANSWER_FUNCTIONS_MAX) {
    problems.push({ error: `answerCardFunctions holds ${value.length} entries; at most ${PLUGIN_ANSWER_FUNCTIONS_MAX} are allowed.` });
  }
  return { functions: functions.slice(0, PLUGIN_ANSWER_FUNCTIONS_MAX), problems };
}

export interface PluginAnswerCallResult {
  value: ToolValue;
  text: string;
}

/**
 * Runs one declared function with typed arguments. Returns a readable reason instead of throwing
 * when the call is unavailable (specs/plugin-answer-functions.md).
 */
export function callPluginAnswerFunction(
  entry: PluginAnswerFunction,
  args: readonly unknown[],
): { ok: true; result: PluginAnswerCallResult } | { ok: false; reason: string } {
  if (args.length !== entry.arguments.length) {
    return { ok: false, reason: `${entry.name} takes ${entry.arguments.length} argument${entry.arguments.length === 1 ? "" : "s"}.` };
  }
  const values: Record<string, ToolValue> = {};
  for (const [index, argument] of entry.arguments.entries()) {
    const value = args[index];
    if (toolValueKind(value) !== argument.type) {
      return { ok: false, reason: `${entry.name} expects a ${argument.type} for ${argument.name}.` };
    }
    values[argument.name] = value as ToolValue;
  }
  const scope: ToolScope = { values, seed: 1 };
  const result = evaluateToolExpression(entry.body, scope);
  if (result === undefined) return { ok: false, reason: `${entry.name} could not run with these values.` };
  if (toolValueKind(result) !== entry.returns) {
    return { ok: false, reason: `${entry.name} returned ${toolValueKind(result) ?? "nothing"}, not ${entry.returns}.` };
  }
  return { ok: true, result: { value: result, text: pluginAnswerFunctionText(entry, result) } };
}

/** The display text of a result in its declared format. */
export function pluginAnswerFunctionText(entry: Pick<PluginAnswerFunction, "format">, value: ToolValue): string {
  if (entry.format === "percent" && typeof value === "number") {
    const percent = value * 100;
    return `${String(Math.round(percent * 100) / 100)}%`;
  }
  return toolDisplayText(value);
}

/** The resolver a `tool` card's scope receives; only enabled, valid functions are present. */
export function pluginAnswerFunctionResolver(
  entries: readonly { pluginId: string; functions: readonly PluginAnswerFunction[] }[],
): (reference: string, args: readonly ToolValue[]) => ToolValue | undefined {
  const table = new Map<string, PluginAnswerFunction>();
  for (const plugin of entries) {
    for (const entry of plugin.functions) table.set(pluginAnswerFunctionReference(plugin.pluginId, entry.name), entry);
  }
  return (reference, args) => {
    const entry = table.get(reference);
    if (!entry) return undefined;
    const outcome = callPluginAnswerFunction(entry, args);
    return outcome.ok ? outcome.result.value : undefined;
  };
}

/** Whether a body names only the existing answer-tool functions (used by tests and diagnostics). */
export function pluginAnswerBodyUsesOnlyToolFunctions(body: unknown): boolean {
  if (body === null || typeof body === "boolean" || typeof body === "number" || typeof body === "string") return true;
  if (!Array.isArray(body) || typeof body[0] !== "string" || !Object.hasOwn(TOOL_FUNCTIONS, body[0])) return false;
  if (body[0] === "plugin") return false;
  const [min, max] = TOOL_FUNCTIONS[body[0]]!;
  const args = body.slice(1);
  if (args.length < min || args.length > max || args.length > TOOL_MAX_ARGUMENTS) return false;
  return args.every((arg) => pluginAnswerBodyUsesOnlyToolFunctions(arg));
}

/** The limits a declaration is held to; exported for the spec tests. */
export const PLUGIN_ANSWER_BODY_LIMITS = Object.freeze({
  nodes: TOOL_MAX_EXPRESSION_NODES,
  depth: TOOL_MAX_EXPRESSION_DEPTH,
  arguments: PLUGIN_ANSWER_ARGUMENTS_MAX,
});
