// How an external agent's ACP tool call appears in Orvlet's timeline (specs/external-agents.md,
// "Updates → timeline"). Pure: only maps the agent's reported state; nothing is executed or read.
import type {
  ExternalAgentToolCallState,
  ExternalAgentToolContent,
  ToolResultDisplayPayload,
} from "@orvlet/contracts";
import { countPatchLines, createStructuredPatch } from "../../tool/diff.js";

const MAX_OUTPUT_CHARS = 20_000;
const MAX_TITLE_CHARS = 120;
const MAX_DIFF_HUNK_LINES = 4_000;

export interface ExternalAgentToolRow {
  toolName: string;
  input: Record<string, unknown>;
}

export interface ExternalAgentToolOutcome {
  success: boolean;
  output: string;
  display?: ToolResultDisplayPayload;
}

function stringOf(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function recordOf(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function commandOf(rawInput: unknown): string | undefined {
  const input = recordOf(rawInput);
  const command = input.command ?? input.cmd;
  const args = input.args ?? input.argv ?? input.arguments;
  const argumentText = Array.isArray(args) && args.every((part) => typeof part === "string") ? args.join(" ") : undefined;
  if (typeof command === "string" && command.trim()) return argumentText ? `${command} ${argumentText}` : command;
  if (Array.isArray(command) && command.every((part) => typeof part === "string") && command.length > 0) {
    return command.join(" ");
  }
  return undefined;
}

function firstDiff(toolCall: ExternalAgentToolCallState) {
  return toolCall.content.find(
    (item): item is Extract<ExternalAgentToolContent, { type: "diff" }> => item.type === "diff",
  );
}

const RESERVED_NATIVE_SUBAGENT_NAMES = new Set(["Agent", "Task", "subagent"]);

function genericName(toolCall: ExternalAgentToolCallState): string {
  const title = toolCall.title.replace(/\s+/gu, " ").trim();
  const base = (title || "Tool call").slice(0, MAX_TITLE_CHARS);
  return RESERVED_NATIVE_SUBAGENT_NAMES.has(base) ? `External ${base}` : base;
}

function genericInput(toolCall: ExternalAgentToolCallState): Record<string, unknown> {
  return {
    title: toolCall.title,
    kind: toolCall.kind,
    ...(toolCall.locations.length > 0 ? { locations: toolCall.locations.map((location) => location.path) } : {}),
    ...(toolCall.rawInput !== undefined ? { rawInput: toolCall.rawInput } : {}),
  };
}

/** The row's tool name and input. Stable for a tool call once its kind and first diff are known. */
export function describeExternalAgentToolRow(toolCall: ExternalAgentToolCallState): ExternalAgentToolRow {
  const raw = recordOf(toolCall.rawInput);
  switch (toolCall.kind) {
    case "execute": {
      const command = commandOf(toolCall.rawInput);
      if (command) return { toolName: "Bash", input: { command, description: toolCall.title } };
      break;
    }
    case "edit": {
      const diff = firstDiff(toolCall);
      if (diff?.oldText === null) return { toolName: "Write", input: { file_path: diff.path, content: diff.newText } };
      if (diff) {
        return {
          toolName: "Edit",
          input: { file_path: diff.path, old_string: diff.oldText ?? "", new_string: diff.newText },
        };
      }
      break;
    }
    case "read": {
      const path = toolCall.locations[0]?.path ?? stringOf(raw.file_path) ?? stringOf(raw.path);
      if (path) return { toolName: "Read", input: { file_path: path } };
      break;
    }
    case "fetch": {
      const url = stringOf(raw.url);
      if (url) return { toolName: "WebFetch", input: { url } };
      break;
    }
    case "search": {
      const pattern = stringOf(raw.pattern) ?? stringOf(raw.query);
      if (pattern) {
        const path = stringOf(raw.path);
        return { toolName: "Grep", input: { pattern, ...(path ? { path } : {}) } };
      }
      break;
    }
    default:
      break;
  }
  return { toolName: genericName(toolCall), input: genericInput(toolCall) };
}

function truncate(text: string): string {
  return text.length > MAX_OUTPUT_CHARS ? `${text.slice(0, MAX_OUTPUT_CHARS)}\n[truncated]` : text;
}

function diffDisplay(diff: Extract<ExternalAgentToolContent, { type: "diff" }>): ToolResultDisplayPayload | undefined {
  const hunks = createStructuredPatch({
    filePath: diff.path,
    oldContent: diff.oldText ?? "",
    newContent: diff.newText,
  });
  if (hunks.length === 0) return undefined;
  let lineBudget = MAX_DIFF_HUNK_LINES;
  const bounded = [];
  for (const hunk of hunks) {
    if (lineBudget <= 0) break;
    bounded.push(hunk);
    lineBudget -= hunk.lines.length;
  }
  const { additions, deletions } = countPatchLines(hunks);
  return {
    kind: "file_diff",
    filePath: diff.path,
    additions,
    deletions,
    structuredPatch: bounded,
    truncated: bounded.length < hunks.length,
  } as ToolResultDisplayPayload;
}

/** The result shown when the tool call reached `completed` or `failed`. */
export function externalAgentToolOutcome(
  toolCall: ExternalAgentToolCallState,
  agentTitle: string,
): ExternalAgentToolOutcome {
  const texts = toolCall.content
    .filter((item): item is Extract<ExternalAgentToolContent, { type: "text" }> => item.type === "text")
    .map((item) => item.text);
  const diffs = toolCall.content.filter(
    (item): item is Extract<ExternalAgentToolContent, { type: "diff" }> => item.type === "diff",
  );
  const diffSummary = diffs.map((diff) => `${diff.oldText === null ? "Created" : "Edited"} ${diff.path}`);
  let output = [...texts, ...diffSummary].join("\n").trim();
  if (!output && toolCall.rawOutput !== undefined) {
    output = typeof toolCall.rawOutput === "string" ? toolCall.rawOutput : safeJson(toolCall.rawOutput);
  }
  const success = toolCall.status === "completed";
  if (!success && !output) output = `${agentTitle} reported that this step failed.`;
  const first = diffs[0];
  const display: ToolResultDisplayPayload | undefined = success && toolCall.externalApp
    ? { kind: "mcp_tool", ...toolCall.externalApp }
    : success && first ? diffDisplay(first) : undefined;
  return { success, output: truncate(output), ...(display ? { display } : {}) };
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? "";
  } catch {
    return "";
  }
}

/** Tool ids are unique within one ACP session; the turn prefix keeps them unique in the task. */
export function externalAgentToolCallId(turnId: string, agentToolCallId: string): string {
  return `ext_${turnId}_${agentToolCallId}`.slice(0, 256);
}
