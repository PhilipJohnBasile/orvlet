// specs/tool-reflection.md: a short structured reflection before the next model call when a tool
// result failed or is noisy. Trusted text only: it never quotes tool output or error messages.
import { CoreErrorType } from "@orvlet/contracts";
import {
  systemReminderAttachmentEntry,
  type RuntimeAttachmentEntry,
} from "../../agent/message-history.js";
import type { ToolExecutionResult } from "../../tool/types.js";
import { isErrorForToolResult, stringifyToolResultOutput } from "../helpers/tool-result.js";

export const TOOL_REFLECTION_MAX_PER_TURN = 3;
const MAX_TOOLS_NAMED = 3;
const SAFE_TOOL_NAME = /^[A-Za-z0-9_.:-]{1,120}$/u;
const MCP_TOOL_PREFIX = "mcp__";
const EMPTY_TEXT = new Set(["", "[]", "{}", "null", "undefined"]);

export type ToolNoiseKind = "error" | "empty" | "malformed" | "contradictory";

const EXCLUDED_ERROR_TYPES: ReadonlySet<string> = new Set([
  CoreErrorType.PermissionDenied,
  CoreErrorType.PermissionEscalation,
  CoreErrorType.PermissionTimeout,
  CoreErrorType.ToolCancelled,
  CoreErrorType.TurnCancelled,
  CoreErrorType.Cancelled,
  CoreErrorType.ToolNotFound,
  CoreErrorType.ToolMaxCalls,
  CoreErrorType.InvalidInput,
  "AbortError",
]);

const GUIDANCE: Record<ToolNoiseKind, { cause: string; next: string }> = {
  error: {
    cause: "the arguments, the target or the tool's state did not fit what the tool needed",
    next: "change at least one argument or check the target first; do not repeat the same call unchanged",
  },
  empty: {
    cause: "the query was too narrow or pointed at the wrong place, so nothing matched",
    next: "broaden or correct the query, or verify the target exists, before concluding there is no result",
  },
  malformed: {
    cause: "the output was cut off or garbled, so it cannot be trusted as complete",
    next: "ask for a smaller or paginated result, or call again with narrower arguments",
  },
  contradictory: {
    cause: "the tool reported success and failure together, so neither claim is reliable",
    next: "verify the outcome with an independent read-only check before relying on it",
  },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** An MCP result whose content blocks are all empty text and which has no structured content. */
function hasOnlyEmptyContent(output: unknown): boolean {
  if (!isRecord(output) || !Array.isArray(output.content)) return false;
  if (output.structuredContent !== undefined && output.structuredContent !== null) return false;
  return output.content.every(
    (block) => isRecord(block) && block.type === "text" && typeof block.text === "string" && block.text.trim() === "",
  );
}

function reportsError(value: Record<string, unknown>): boolean {
  const error = value.error;
  return (
    value.isError === true ||
    value.is_error === true ||
    (typeof error === "string" && error.trim() !== "") ||
    (isRecord(error) && Object.keys(error).length > 0)
  );
}

function reportsSuccess(value: Record<string, unknown>): boolean {
  return value.success === true || value.ok === true || value.status === "success" || value.status === "ok";
}

/** The noise kind of one executed result, or undefined when it is clean or must not be reflected on. */
export function classifyToolNoise(result: ToolExecutionResult): ToolNoiseKind | undefined {
  if (result.executionStarted !== true) return undefined;
  if (EXCLUDED_ERROR_TYPES.has(result.error?.type ?? "") || result.error?.code === "TOOL_CANCELLED") {
    return undefined;
  }
  if (isErrorForToolResult(result)) {
    const output = isRecord(result.output) ? result.output : undefined;
    return result.success && output && reportsSuccess(output) ? "contradictory" : "error";
  }
  if (isRecord(result.output) && reportsSuccess(result.output) && reportsError(result.output)) {
    return "contradictory";
  }
  // Quiet success is normal for shell and file tools; only MCP results are judged on emptiness and shape.
  if (!result.toolName.startsWith(MCP_TOOL_PREFIX)) return undefined;
  if (hasOnlyEmptyContent(result.output)) return "empty";
  const text = stringifyToolResultOutput(result).trim();
  if (EMPTY_TEXT.has(text)) return "empty";
  if (text.startsWith("{") || text.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (isRecord(parsed) && reportsSuccess(parsed) && reportsError(parsed)) return "contradictory";
    } catch {
      return "malformed";
    }
  }
  return undefined;
}

export interface ToolReflectionState {
  reflections: number;
  seenToolCallIds: Set<string>;
}

interface ToolReflectionOwner {
  turnAbortSignal: AbortSignal;
  toolReflection?: ToolReflectionState;
}

function describeNoise(kind: ToolNoiseKind): string {
  return kind === "error" ? "returned an error" : `returned ${kind === "empty" ? "an empty" : kind === "malformed" ? "a malformed" : "a contradictory"} result`;
}

export function buildToolReflection(noisy: ReadonlyArray<{ toolName: string; kind: ToolNoiseKind }>, ordinal: number): string {
  const named = noisy.slice(0, MAX_TOOLS_NAMED).map(({ toolName, kind }) => `${SAFE_TOOL_NAME.test(toolName) ? toolName : "a tool"} ${describeNoise(kind)}`);
  const extra = noisy.length - named.length;
  const kinds = [...new Set(noisy.map((entry) => entry.kind))];
  return [
    `Tool reflection ${ordinal} of ${TOOL_REFLECTION_MAX_PER_TURN} for this turn. Before the next call, take a moment to think it through.`,
    `- What failed: ${named.join("; ")}${extra > 0 ? `; and ${extra} more` : ""}.`,
    `- Likely cause: ${kinds.map((kind) => GUIDANCE[kind].cause).join("; ")}.`,
    `- Next attempt: ${kinds.map((kind) => GUIDANCE[kind].next).join("; ")}.`,
  ].join("\n");
}

/** The turn owns the state; a reflection is produced for a batch with noisy results, at most `TOOL_REFLECTION_MAX_PER_TURN` times. */
export function toolReflectionEntry(
  owner: ToolReflectionOwner,
  results: readonly ToolExecutionResult[],
): RuntimeAttachmentEntry | undefined {
  if (owner.turnAbortSignal.aborted) return undefined;
  const state = (owner.toolReflection ??= { reflections: 0, seenToolCallIds: new Set<string>() });
  const noisy: Array<{ toolName: string; kind: ToolNoiseKind }> = [];
  for (const result of results) {
    if (state.seenToolCallIds.has(result.toolCallId)) continue;
    state.seenToolCallIds.add(result.toolCallId);
    const kind = classifyToolNoise(result);
    if (kind) noisy.push({ toolName: result.toolName, kind });
  }
  if (noisy.length === 0 || state.reflections >= TOOL_REFLECTION_MAX_PER_TURN) return undefined;
  state.reflections += 1;
  return systemReminderAttachmentEntry("tool_reflection", buildToolReflection(noisy, state.reflections));
}
