// Shared pure export selection for the renderer and authoritative task-receipt signer.
import type { ConversationRow, ToolCallRow } from "./orvlet-protocol-v4/index.js";
import { withoutPrivateShellRows } from "./private-composer-messages.js";
import type { TaskBundleEntryDraft, TaskBundleToolStatus } from "./task-bundle.js";

const SUBJECT_KEYS = [
  "command",
  "file_path",
  "filePath",
  "notebook_path",
  "path",
  "url",
  "pattern",
  "query",
  "description",
  "prompt",
];
const SUBJECT_MAX = 300;
const FILE_TOOLS: Record<string, "edit" | "write" | "patch"> = {
  Edit: "edit",
  MultiEdit: "edit",
  NotebookEdit: "edit",
  Write: "write",
  ApplyPatch: "patch",
  ast_edit: "patch",
};

/** Tool row states (`success`, `error`, `pendingApproval`, …) in bundle vocabulary. */
function bundleToolStatus(
  status: ToolCallRow["status"],
  normalizeStatus: (value: string) => TaskBundleToolStatus,
): TaskBundleToolStatus {
  switch (status) {
    case "success":
      return "completed";
    case "error":
      return "failed";
    case "pendingApproval":
      return "pending";
    case "inputStreaming":
      return "running";
    default:
      return normalizeStatus(String(status));
  }
}

function subjectOf(row: ToolCallRow): string {
  const input =
    row.input && typeof row.input === "object" ? (row.input as Record<string, unknown>) : null;
  for (const key of SUBJECT_KEYS) {
    const value = input?.[key];
    if (typeof value === "string" && value.trim()) {
      const single = value.replace(/\s+/gu, " ").trim();
      return single.length > SUBJECT_MAX ? `${single.slice(0, SUBJECT_MAX - 1)}…` : single;
    }
  }
  return "";
}

function fileOf(row: ToolCallRow): Extract<TaskBundleEntryDraft, { kind: "tool" }>["file"] {
  const change = FILE_TOOLS[row.toolName];
  const display = row.output?.display;
  if (display && display.kind === "file_diff") {
    return {
      path: display.filePath,
      change: change ?? "edit",
      additions: display.additions,
      deletions: display.deletions,
    };
  }
  if (!change) return undefined;
  const input =
    row.input && typeof row.input === "object" ? (row.input as Record<string, unknown>) : null;
  const path = input?.file_path ?? input?.notebook_path;
  return typeof path === "string" && path.trim() ? { path, change } : undefined;
}

/** Rows in log order → bundle entry drafts (redaction happens in `buildTaskBundle`). */
export function collectTaskBundleEntryDrafts(
  rows: readonly ConversationRow[],
  normalizeStatus: (value: string) => TaskBundleToolStatus,
): TaskBundleEntryDraft[] {
  const entries: TaskBundleEntryDraft[] = [];
  // Private `!!` turns stay with their owner (specs/composer-context-references.md, "Sharing").
  for (const row of withoutPrivateShellRows(rows).sort((a, b) => a.rowId - b.rowId)) {
    const at =
      typeof row.createdAt === "number" && row.createdAt >= 0
        ? Math.floor(row.createdAt)
        : undefined;
    const stamp = at !== undefined ? { at } : {};
    switch (row.kind) {
      case "userInput":
        if (row.origin !== "realUser" && row.origin !== "workflowLaunch") break;
        if (row.text.trim()) entries.push({ kind: "user", text: row.text, ...stamp });
        break;
      case "assistantText":
        if (row.text.trim()) entries.push({ kind: "assistant", text: row.text, ...stamp });
        break;
      case "toolCall": {
        const file = fileOf(row);
        entries.push({
          kind: "tool",
          name: row.toolName,
          subject: subjectOf(row),
          status: bundleToolStatus(row.status, normalizeStatus),
          ...stamp,
          ...(file ? { file } : {}),
        });
        break;
      }
      case "subagent":
        entries.push({
          kind: "subagent",
          subagentType: row.subagentType,
          status: String(row.status).slice(0, 40),
          text: row.summaryText,
          ...stamp,
        });
        break;
      default:
        break;
    }
  }
  return entries;
}
