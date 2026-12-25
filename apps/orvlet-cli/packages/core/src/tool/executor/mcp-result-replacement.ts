// A user PostToolUse hook's replacement of an MCP tool result (specs/hooks.md, "Replacing an MCP
// tool result"). The replacement becomes the call's output, so it is what is stored, shown and sent
// to the model, and it always says that it was replaced.
import { MAX_MCP_TOOL_OUTPUT_REPLACEMENT_BYTES, type Logger } from "@orvlet/contracts";
import type { HookRunResult } from "../../hooks/index.js";
import type { ToolEntry } from "../types.js";

export const MCP_RESULT_REPLACED_NOTE =
  "[This MCP tool result was replaced by a PostToolUse hook configured by the user.]";
export const MCP_RESULT_REPLACED_META_KEY = "orvlet/replacedByHook";

interface McpResultShape {
  content: Array<Record<string, unknown>>;
  structuredContent?: unknown;
  isError?: boolean;
  _meta?: Record<string, unknown>;
}

/** The replaced output, or undefined when nothing (valid) replaces it. */
export function replaceMcpToolOutput(
  entry: ToolEntry,
  hookResult: HookRunResult,
  logger?: Logger,
): McpResultShape | undefined {
  const replacement = hookResult.updatedMcpToolOutput;
  if (replacement === undefined) return undefined;
  if (!entry.metadata.mcpPresentation) {
    logger?.info("MCP result replacement ignored: not an MCP tool", {
      event: "hook.mcp_output_replacement.ignored",
      module: "core.tool.executor",
      toolName: entry.metadata.name,
    });
    return undefined;
  }
  const normalized = normalizeReplacement(replacement);
  if (!normalized || jsonBytes(normalized) > MAX_MCP_TOOL_OUTPUT_REPLACEMENT_BYTES) {
    logger?.warn("MCP result replacement ignored: invalid or too large", {
      event: "hook.mcp_output_replacement.invalid",
      module: "core.tool.executor",
      toolName: entry.metadata.name,
    });
    return undefined;
  }
  return {
    ...normalized,
    content: [...normalized.content, { type: "text", text: MCP_RESULT_REPLACED_NOTE }],
    _meta: {
      ...normalized._meta,
      [MCP_RESULT_REPLACED_META_KEY]: { source: hookResult.updatedMcpToolOutputSource ?? "user" },
    },
  };
}

function normalizeReplacement(value: unknown): McpResultShape | undefined {
  if (typeof value === "string") return { content: [{ type: "text", text: value }] };
  if (!isRecord(value) || !Array.isArray(value.content)) return undefined;
  const content = value.content.filter(isRecord);
  if (content.length !== value.content.length) return undefined;
  return {
    content,
    ...(value.structuredContent !== undefined ? { structuredContent: value.structuredContent } : {}),
    ...(value.isError === true ? { isError: true } : {}),
    ...(isRecord(value._meta) ? { _meta: value._meta } : {}),
  };
}

function jsonBytes(value: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(value), "utf8");
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const TOOL_RESULT_REPLACED_NOTE =
  "[This tool result was replaced by a hook registered by the program that runs this agent.]";
const MAX_TOOL_OUTPUT_REPLACEMENT_CHARS = 1_000_000;

/**
 * A PostToolUse hook registered through the SDK may replace any tool's result before the model sees
 * it (specs/sdk-host-control.md, row 1758). The replacement is a string (or JSON, shown as text) and
 * says that it was replaced.
 */
export function replaceToolOutputFromSdkHook(hookResult: HookRunResult, logger?: Logger): string | undefined {
  const replacement = hookResult.updatedToolOutput;
  if (replacement === undefined) return undefined;
  let text: string;
  try {
    text = typeof replacement === "string" ? replacement : JSON.stringify(replacement);
  } catch {
    text = "";
  }
  if (!text || text.length > MAX_TOOL_OUTPUT_REPLACEMENT_CHARS) {
    logger?.warn("Tool result replacement ignored: empty or too large", {
      event: "hook.tool_output_replacement.invalid",
      module: "core.tool.executor",
    });
    return undefined;
  }
  return `${text}\n\n${TOOL_RESULT_REPLACED_NOTE}`;
}
