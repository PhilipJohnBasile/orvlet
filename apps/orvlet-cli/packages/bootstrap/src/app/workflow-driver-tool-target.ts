// ============================================================
// Tool calls → a "target" hint
// ============================================================
// `node-progress`'s `lastTool.target` answers "where it is heading": file-class tools give the path, Bash the command,
// search-related cases use a pattern. It is **not input** — you can put in a whole patch, a base64 blob, a document, and this
// The event will be read by the agent from top to bottom and drawn by the GUI on the card, so only a limited set of keys is taken; the rest are considered "not recognized".
//
// by **key name** rather than by tool name: tool names change, MCP tool names are not in our hands — `file_path` / `command`
// These key names are the standard convention for the repository tools (the contracts of the read/edit/write/bash/glob/grep schemas).
// Neither recognize nor miss it—synthesize an (unknown); "The positioning line only makes the reader think that's the real goal."

import {
  LAST_TOOL_NAME_MAX_CHARS,
  LAST_TOOL_TARGET_MAX_CHARS,
  type AskLastTool,
} from "@orvlet/dynamic-workflow";

/**
 * First-priority detection. The first-priority detector treats **non-empty characters** as the target; the path is the path (the document name is the point of distinction),
 * and the rest of the command, pattern, and url are the beginning of the distinction).
 */
const TARGET_KEYS: readonly { key: string; keep: "head" | "tail" }[] = [
  { key: "file_path", keep: "tail" },
  { key: "notebook_path", keep: "tail" },
  { key: "path", keep: "tail" },
  { key: "command", keep: "head" },
  { key: "pattern", keep: "head" },
  { key: "url", keep: "head" },
  { key: "query", keep: "head" },
];

/** Remove the numeric marker (at the front or end): the reader should be able to see that the clue was removed. */
const ELLIPSIS = "…";

/** A narrow view of a single tool call: name plus arguments, both of which may be absent (legacy events, empty calls). */
interface ToolCallSummaryInput {
  toolName?: string;
  input?: unknown;
}

/**
 * Track a single tool, `lastTool`. The absence of the name means the absence of everything—a "new tool" without a name says nothing.
 */
export function summarizeToolCall(call: ToolCallSummaryInput): AskLastTool | undefined {
  const name = typeof call.toolName === "string" ? call.toolName.trim() : "";
  if (name.length === 0) return undefined;
  const target = deriveToolTarget(call.input);
  return {
    name: name.slice(0, LAST_TOOL_NAME_MAX_CHARS),
    ...(target === undefined ? {} : { target }),
  };
}

/** Get the target clue from the entry; if it is not an object, has no known key, or the key is not a non-empty string, return absent. */
function deriveToolTarget(input: unknown): string | undefined {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined;
  const record = input as Record<string, unknown>;
  for (const { key, keep } of TARGET_KEYS) {
    const value = record[key];
    if (typeof value !== "string") continue;
    // Multi-line commands keep only the first line and discard the rest as empty: the command head is "what is running", not the whole heredoc section.
    const flattened = value.split("\n", 1)[0]!.replace(/\s+/g, " ").trim();
    if (flattened.length === 0) continue;
    return bound(flattened, keep);
  }
  return undefined;
}

/** Exceeds {@link LAST_TOOL_TARGET_MAX_CHARS}: truncate the head directly and keep the tail before the ellipsis. */
function bound(text: string, keep: "head" | "tail"): string {
  if (text.length <= LAST_TOOL_TARGET_MAX_CHARS) return text;
  if (keep === "head") return text.slice(0, LAST_TOOL_TARGET_MAX_CHARS);
  return ELLIPSIS + text.slice(text.length - (LAST_TOOL_TARGET_MAX_CHARS - ELLIPSIS.length));
}
