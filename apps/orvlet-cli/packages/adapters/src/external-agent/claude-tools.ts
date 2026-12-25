// Maps Claude Code tool_use blocks to the shared tool-call state (specs/external-agents.md).
import type { ExternalAgentToolCallState, ExternalAgentToolKind, ExternalAgentTurnResult } from "@orvlet/contracts";
import { asRecord } from "./acp-wire.js";

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

const KIND_BY_TOOL: Record<string, ExternalAgentToolKind> = {
  Read: "read",
  Glob: "search",
  Grep: "search",
  LS: "read",
  Edit: "edit",
  MultiEdit: "edit",
  Write: "edit",
  NotebookEdit: "edit",
  Bash: "execute",
  WebFetch: "fetch",
  WebSearch: "fetch",
  Task: "other",
  Agent: "other",
  TodoWrite: "think",
};

/** The shared tool-call state of a Claude tool_use block. */
export function claudeToolUseToToolCall(block: Record<string, unknown>): ExternalAgentToolCallState | null {
  const id = text(block.id);
  const name = text(block.name);
  if (!id || !name) return null;
  const input = asRecord(block.input);
  const path = text(input.file_path) ?? text(input.path) ?? text(input.notebook_path);
  const kind = KIND_BY_TOOL[name] ?? "other";
  const title =
    name === "Bash" ? (text(input.command) ?? "Run command") : path ? `${name} ${path}` : text(input.pattern) ? `${name} ${String(input.pattern)}` : name;
  const content: ExternalAgentToolCallState["content"] = [];
  if (kind === "edit" && path) {
    const newText = text(input.new_string) ?? text(input.content);
    if (newText !== undefined) content.push({ type: "diff", path, oldText: text(input.old_string) ?? null, newText });
  }
  return { id, title, kind, status: "in_progress", content, locations: path ? [{ path }] : [], rawInput: block.input };
}

/** Extracts plan entries from a Claude `TodoWrite` tool_use block, or undefined when absent. */
export function claudeTodoWritePlan(block: Record<string, unknown>): Array<{ content: string; priority: "medium"; status: "completed" | "in_progress" | "pending" }> | undefined {
  if (text(block.name) !== "TodoWrite") return undefined;
  const todos = asRecord(block.input).todos;
  if (!Array.isArray(todos)) return [];
  return todos.flatMap((todo) => {
    const t = asRecord(todo);
    const itemContent = text(t.content);
    if (!itemContent) return [];
    const status = t.status === "completed" ? "completed" : t.status === "in_progress" ? "in_progress" : "pending";
    return [{ content: itemContent, priority: "medium" as const, status }];
  });
}

/** Extracts reported token usage from a Claude stream-json `result` frame. */
export function claudeTurnUsage(message: Record<string, unknown>): ExternalAgentTurnResult["usage"] | undefined {
  const usage = asRecord(message.usage);
  const inputTokens = typeof usage.input_tokens === "number" ? usage.input_tokens : undefined;
  const outputTokens = typeof usage.output_tokens === "number" ? usage.output_tokens : undefined;
  const totalTokens = inputTokens !== undefined && outputTokens !== undefined ? inputTokens + outputTokens : undefined;
  const turnUsage = {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  };
  return Object.keys(turnUsage).length > 0 ? turnUsage : undefined;
}

