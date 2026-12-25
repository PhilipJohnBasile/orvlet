// How an Orvlet tool call is shown to an ACP client: kind, title, locations and content
// (specs/acp.md, "Prompt turn"). Pure; file reads for Write diffs are done by the caller.
import { isAbsolute, relative, resolve } from "node:path";
import type { AcpToolCallContent, AcpToolKind } from "./protocol.js";

export const MAX_TOOL_TEXT_CHARS = 20_000;

const KIND_BY_TOOL: Record<string, AcpToolKind> = {
  Read: "read",
  Edit: "edit",
  MultiEdit: "edit",
  Write: "edit",
  NotebookEdit: "edit",
  Bash: "execute",
  Glob: "search",
  Grep: "search",
  WebFetch: "fetch",
  WebSearch: "fetch",
  EnterPlanMode: "switch_mode",
  ExitPlanMode: "switch_mode",
};

/** Tools whose state the client sees as a plan instead of tool calls. */
export const PLAN_TOOL_NAMES = new Set(["TodoWrite", "TodoRead"]);

export interface ToolPresentation {
  kind: AcpToolKind;
  title: string;
  locations: { path: string; line?: number }[];
}

export function describeToolCall(
  toolName: string,
  input: unknown,
  workingDirectory: string,
): ToolPresentation {
  const record = asRecord(input);
  const filePath = absolutePathOf(record.file_path ?? record.notebook_path ?? record.path, workingDirectory);
  const kind = KIND_BY_TOOL[toolName] ?? "other";
  const shown = filePath ? displayPath(filePath, workingDirectory) : undefined;
  const line = typeof record.offset === "number" && record.offset > 0 ? record.offset : undefined;
  const locations = filePath ? [{ path: filePath, ...(line ? { line } : {}) }] : [];
  return { kind, title: titleFor(toolName, record, shown), locations };
}

function titleFor(toolName: string, input: Record<string, unknown>, shownPath?: string): string {
  switch (toolName) {
    case "Read":
      return shownPath ? `Read ${shownPath}` : "Read a file";
    case "Edit":
    case "MultiEdit":
      return shownPath ? `Edit ${shownPath}` : "Edit a file";
    case "Write":
      return shownPath ? `Write ${shownPath}` : "Write a file";
    case "NotebookEdit":
      return shownPath ? `Edit notebook ${shownPath}` : "Edit a notebook";
    case "Bash": {
      const description = stringOf(input.description);
      const command = stringOf(input.command);
      return truncateLine(description ?? (command ? `Run ${command}` : "Run a shell command"));
    }
    case "Glob":
      return truncateLine(`Find files matching ${stringOf(input.pattern) ?? "a pattern"}`);
    case "Grep":
      return truncateLine(`Search for ${stringOf(input.pattern) ?? "text"}`);
    case "WebFetch":
      return truncateLine(`Fetch ${safeUrl(stringOf(input.url)) ?? "a web page"}`);
    case "WebSearch":
      return truncateLine(`Search the web for ${stringOf(input.query) ?? "a query"}`);
    case "EnterPlanMode":
      return "Enter plan mode";
    case "ExitPlanMode":
      return "Ready to leave plan mode";
    default: {
      const mcp = /^mcp__(.+?)__(.+)$/u.exec(toolName);
      if (mcp) return `Use “${mcp[2]}” from ${mcp[1]}`;
      return toolName;
    }
  }
}

/** Diff content for edit tools, computed from the tool input (old and new text of each change). */
export function editDiffContent(
  toolName: string,
  input: unknown,
  workingDirectory: string,
  currentFileText?: string | null,
): AcpToolCallContent[] {
  const record = asRecord(input);
  const path = absolutePathOf(record.file_path ?? record.path, workingDirectory);
  if (!path) return [];
  if (toolName === "Write" && typeof record.content === "string")
    return [{ type: "diff", path, oldText: currentFileText ?? null, newText: record.content }];
  if (toolName === "Edit" && typeof record.new_string === "string")
    return [
      {
        type: "diff",
        path,
        oldText: typeof record.old_string === "string" ? record.old_string : null,
        newText: record.new_string,
      },
    ];
  if (toolName === "MultiEdit" && Array.isArray(record.edits))
    return record.edits.flatMap((edit) => {
      const change = asRecord(edit);
      return typeof change.new_string === "string"
        ? [
            {
              type: "diff" as const,
              path,
              oldText: typeof change.old_string === "string" ? change.old_string : null,
              newText: change.new_string,
            },
          ]
        : [];
    });
  return [];
}

/** Extra content shown when the tool call is announced (plans to approve, commands to run). */
export function announcementContent(toolName: string, input: unknown): AcpToolCallContent[] {
  const record = asRecord(input);
  if (toolName === "ExitPlanMode" && typeof record.plan === "string") return textContent(record.plan);
  if (toolName === "Bash" && typeof record.command === "string")
    return textContent(fence(record.command, "sh"));
  return [];
}

export function textContent(text: string): AcpToolCallContent[] {
  const trimmed = truncateText(text);
  return trimmed.length > 0 ? [{ type: "content", content: { type: "text", text: trimmed } }] : [];
}

export function fence(text: string, language = ""): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/gu)].map((match) => match[0].length));
  const marker = "`".repeat(longest + 1);
  return `${marker}${language}\n${text.replace(/\n$/u, "")}\n${marker}`;
}

export function truncateText(text: string, limit = MAX_TOOL_TEXT_CHARS): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n… (${text.length - limit} more characters not shown)`;
}

export function absolutePathOf(value: unknown, workingDirectory: string): string | undefined {
  if (typeof value !== "string" || value.trim().length === 0) return undefined;
  return isAbsolute(value) ? value : resolve(workingDirectory, value);
}

function displayPath(path: string, workingDirectory: string): string {
  const rel = relative(workingDirectory, path);
  return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : path;
}

function truncateLine(text: string, limit = 160): string {
  const line = text.replace(/\s+/gu, " ").trim();
  return line.length > limit ? `${line.slice(0, limit - 1)}…` : line;
}

/** Shows a URL without credentials, query or fragment. */
function safeUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return `${url.protocol}//${url.host}${url.pathname}`;
  } catch {
    return undefined;
  }
}

function stringOf(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

export function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
