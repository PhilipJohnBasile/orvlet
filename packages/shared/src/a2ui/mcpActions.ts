// Actions of the A2UI MCP catalog (specs/a2ui-surfaces.md, "MCP catalog"): planning and finishing a
// `callMcpTool` / `updateDataModel` action. Pure: nothing here calls a tool. The renderer asks the
// user's click for the one call and sends it through the task's MCP tool path with its approvals.
import { isA2uiMcpCatalog } from "./types.js";
import {
  a2uiText,
  formatA2uiPointer,
  isA2uiRecord,
  isBoundedA2uiJson,
  parseA2uiPointer,
  resolveA2uiDynamic,
  resolveA2uiPath,
  type A2uiEvalContext,
  type A2uiJson,
} from "./values.js";

export const A2UI_MAX_MCP_ARGUMENTS = 32;
export const A2UI_MAX_MCP_ARGUMENT_BYTES = 16 * 1024;
export const A2UI_MAX_MCP_UPDATES = 16;
export const A2UI_MAX_MCP_RESULT_TEXT = 16_000;
const TOOL_NAME = /^[\w.:-]{1,128}$/u;
const FORBIDDEN = new Set(["__proto__", "constructor", "prototype"]);
const CALL_ARG_KEYS = new Set(["name", "arguments", "targetDataPath", "server"]);

export interface A2uiMcpUpdate {
  pointer: string;
  /** Unresolved dynamic value, evaluated after the result arrives. */
  expression: unknown;
}

export interface A2uiMcpCall {
  tool: string;
  arguments: Record<string, A2uiJson>;
}

export type A2uiMcpPlan =
  | { kind: "mcp"; call: A2uiMcpCall | null; targetPointer: string | null; updates: A2uiMcpUpdate[] }
  | { kind: "refused"; path: string; reason: string };

export interface A2uiMcpPlanOptions {
  /** The surface (or its component) names the mcp catalog. */
  catalogIds: readonly string[];
  /** The MCP server that produced the surface, or null when it did not come from one. */
  boundServer: string | null;
}

/** Whether an action is one of the MCP catalog's (so the plain planner must not handle it). */
export function isA2uiMcpAction(action: unknown): boolean {
  if (!isA2uiRecord(action) || !isA2uiRecord(action.functionCall)) return false;
  return action.functionCall.call === "callMcpTool" || action.functionCall.call === "updateDataModel";
}

const refuse = (path: string, reason: string): A2uiMcpPlan => ({ kind: "refused", path, reason });

function findCalls(value: unknown, path: string, found: Array<{ node: Record<string, unknown>; path: string }>, depth = 0): void {
  if (depth > 8 || found.length >= 64) return;
  if (Array.isArray(value)) return value.forEach((item, index) => findCalls(item, `${path}.${index}`, found, depth + 1));
  if (!isA2uiRecord(value)) return;
  if (value.call === "callMcpTool") {
    found.push({ node: value, path });
    return;
  }
  if (isA2uiRecord(value.args)) for (const [key, item] of Object.entries(value.args)) findCalls(item, `${path}.args.${key}`, found, depth + 1);
}

function planCall(node: Record<string, unknown>, path: string, context: A2uiEvalContext, options: A2uiMcpPlanOptions): { call: A2uiMcpCall; targetPointer: string | null } | Extract<A2uiMcpPlan, { kind: "refused" }> {
  const no = (field: string, reason: string) => ({ kind: "refused" as const, path: `${path}${field}`, reason });
  if (!options.boundServer) return no("", "this surface did not come from an MCP server, so it cannot call tools");
  if (!options.catalogIds.some(isA2uiMcpCatalog) && !(typeof node.catalogId === "string" && isA2uiMcpCatalog(node.catalogId))) return no("", "the surface does not use the mcp catalog");
  const args = isA2uiRecord(node.args) ? node.args : null;
  if (!args) return no(".args", "needs an args object with a tool name");
  for (const key of Object.keys(args)) if (!CALL_ARG_KEYS.has(key)) return no(`.args.${key}`, "is not an argument of callMcpTool");
  if (args.server !== undefined) {
    const server = a2uiText(resolveA2uiDynamic(args.server, context));
    if (server !== options.boundServer) return no(".args.server", `tools can only be called on ${JSON.stringify(options.boundServer)}, the server that produced this surface`);
  }
  const name = a2uiText(resolveA2uiDynamic(args.name, context));
  if (!TOOL_NAME.test(name)) return no(".args.name", "needs a tool name of letters, digits, _ . : or -");
  const values: Record<string, A2uiJson> = {};
  if (args.arguments !== undefined) {
    if (!isA2uiRecord(args.arguments) || typeof args.arguments.call === "string") return no(".args.arguments", "must be an object of values");
    const entries = Object.entries(args.arguments);
    if (entries.length > A2UI_MAX_MCP_ARGUMENTS) return no(".args.arguments", `has more than ${A2UI_MAX_MCP_ARGUMENTS} entries`);
    for (const [key, raw] of entries) {
      if (FORBIDDEN.has(key)) return no(`.args.arguments.${key}`, "key not allowed");
      const resolved = resolveA2uiDynamic(raw, context);
      if (resolved === undefined) continue;
      if (!isBoundedA2uiJson(resolved)) return no(`.args.arguments.${key}`, "is not bounded JSON");
      values[key] = resolved;
    }
    if (new TextEncoder().encode(JSON.stringify(values)).byteLength > A2UI_MAX_MCP_ARGUMENT_BYTES) return no(".args.arguments", "is larger than 16 KiB");
  }
  let targetPointer: string | null = null;
  if (args.targetDataPath !== undefined) {
    const segments = resolveA2uiPath(a2uiText(resolveA2uiDynamic(args.targetDataPath, context)), context.base);
    if (!segments || segments.length === 0) return no(".args.targetDataPath", "is not a valid JSON Pointer");
    targetPointer = formatA2uiPointer(segments);
  }
  return { call: { tool: name, arguments: values }, targetPointer };
}

/**
 * The plan for an action whose function is `callMcpTool` or `updateDataModel`; null for any other action.
 * At most one `callMcpTool` per action (each is a separate approval the user asked for with one click).
 */
export function planA2uiMcpAction(action: unknown, context: A2uiEvalContext, options: A2uiMcpPlanOptions): A2uiMcpPlan | null {
  if (!isA2uiMcpAction(action)) return null;
  const root = (action as { functionCall: Record<string, unknown> }).functionCall;
  const base = "action.functionCall";
  if (root.call === "callMcpTool") {
    const planned = planCall(root, base, context, options);
    return "kind" in planned ? planned : { kind: "mcp", call: planned.call, targetPointer: planned.targetPointer, updates: [] };
  }
  const args = isA2uiRecord(root.args) ? root.args : {};
  const raw = Array.isArray(args.updates) ? args.updates : args.path !== undefined ? [{ path: args.path, value: args.value }] : null;
  if (!raw || raw.length === 0) return refuse(`${base}.args.updates`, "needs a list of {path, value} updates");
  if (raw.length > A2UI_MAX_MCP_UPDATES) return refuse(`${base}.args.updates`, `has more than ${A2UI_MAX_MCP_UPDATES} updates`);
  const updates: A2uiMcpUpdate[] = [];
  const calls: Array<{ node: Record<string, unknown>; path: string }> = [];
  for (const [index, update] of raw.entries()) {
    const at = Array.isArray(args.updates) ? `${base}.args.updates.${index}` : `${base}.args`;
    if (!isA2uiRecord(update) || typeof update.path !== "string") return refuse(`${at}.path`, "needs a JSON Pointer path");
    const segments = resolveA2uiPath(update.path, context.base);
    if (!segments || segments.length === 0 || segments.some((segment) => FORBIDDEN.has(segment))) return refuse(`${at}.path`, "is not a writable JSON Pointer");
    findCalls(update.value, `${at}.value`, calls);
    updates.push({ pointer: formatA2uiPointer(segments), expression: update.value });
  }
  // Identical nodes are one call whose result several updates read; a different call is refused.
  const different = calls.find((entry) => JSON.stringify(entry.node) !== JSON.stringify(calls[0]!.node));
  if (different) return refuse(different.path, "only one callMcpTool per action");
  if (calls.length === 0) return { kind: "mcp", call: null, targetPointer: null, updates };
  const planned = planCall(calls[0]!.node, calls[0]!.path, context, options);
  return "kind" in planned ? planned : { kind: "mcp", call: planned.call, targetPointer: null, updates };
}

/** The value a tool result becomes in expressions: `{isError, text, structuredContent?}`, bounded. */
export function a2uiMcpResultValue(result: { content?: ReadonlyArray<Record<string, unknown>>; structuredContent?: unknown; isError?: boolean }): A2uiJson {
  const text = (result.content ?? [])
    .map((part) => (part.type === "text" && typeof part.text === "string" ? part.text : ""))
    .filter(Boolean)
    .join("\n")
    .slice(0, A2UI_MAX_MCP_RESULT_TEXT);
  const value: { [key: string]: A2uiJson } = { isError: result.isError === true, text };
  if (result.structuredContent !== undefined && result.structuredContent !== null) {
    if (isBoundedA2uiJson(result.structuredContent)) value.structuredContent = result.structuredContent;
    else value.structuredContentOmitted = true;
  }
  return value;
}

export interface A2uiMcpFinish {
  writes: Array<{ pointer: string; value: A2uiJson }>;
  skipped: string[];
}

/** The data-model writes after the result arrived. An error result writes nothing. */
export function finishA2uiMcpAction(plan: Extract<A2uiMcpPlan, { kind: "mcp" }>, result: A2uiJson | null, context: A2uiEvalContext): A2uiMcpFinish {
  const writes: A2uiMcpFinish["writes"] = [];
  const skipped: string[] = [];
  const evalContext: A2uiEvalContext = { ...context, mcp: { results: result === null ? [] : [result] } };
  if (plan.targetPointer && result !== null && parseA2uiPointer(plan.targetPointer)) writes.push({ pointer: plan.targetPointer, value: result });
  for (const [index, update] of plan.updates.entries()) {
    const value = resolveA2uiDynamic(update.expression, evalContext);
    if (value === undefined || !isBoundedA2uiJson(value)) skipped.push(`Update ${index + 1} (${update.pointer}) produced no value, so it was not written.`);
    else writes.push({ pointer: update.pointer, value });
  }
  return { writes, skipped };
}
