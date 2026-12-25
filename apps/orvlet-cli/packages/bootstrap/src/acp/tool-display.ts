// Display metadata and outcome classification for tool calls in the ACP stream
// (specs/sdk-host-control.md, "Row 1916"). Pure: a host renders tool activity from
// `_meta.orvlet.tool` instead of parsing wire names or result text.
import { isAbsolute, resolve } from "node:path";
import { asRecord } from "./tool-presentation.js";

export const TOOL_ICONS = [
  "file",
  "edit",
  "terminal",
  "search",
  "globe",
  "plug",
  "agent",
  "checklist",
  "mode",
  "tool",
] as const;
export type ToolIcon = (typeof TOOL_ICONS)[number];

export const TOOL_OUTCOMES = ["denied", "user_feedback", "interrupted", "cancelled"] as const;
export type ToolOutcome = (typeof TOOL_OUTCOMES)[number];

export type ToolFileRole = "changed" | "output";
export interface ToolFileReference {
  path: string;
  role: ToolFileRole;
}

export interface ToolDisplayMeta {
  displayName: string;
  icon: ToolIcon;
  outcome?: ToolOutcome;
  files?: ToolFileReference[];
}

const BY_TOOL: Record<string, { displayName: string; icon: ToolIcon }> = {
  Read: { displayName: "Read file", icon: "file" },
  Edit: { displayName: "Edit file", icon: "edit" },
  MultiEdit: { displayName: "Edit file", icon: "edit" },
  Write: { displayName: "Write file", icon: "edit" },
  NotebookEdit: { displayName: "Edit notebook", icon: "edit" },
  ApplyPatch: { displayName: "Apply patch", icon: "edit" },
  Bash: { displayName: "Run command", icon: "terminal" },
  Glob: { displayName: "Find files", icon: "search" },
  Grep: { displayName: "Search files", icon: "search" },
  WebFetch: { displayName: "Fetch web page", icon: "globe" },
  WebSearch: { displayName: "Search the web", icon: "globe" },
  TodoWrite: { displayName: "Update plan", icon: "checklist" },
  TodoRead: { displayName: "Read plan", icon: "checklist" },
  EnterPlanMode: { displayName: "Enter plan mode", icon: "mode" },
  ExitPlanMode: { displayName: "Leave plan mode", icon: "mode" },
  Calculate: { displayName: "Calculate", icon: "checklist" },
  Task: { displayName: "Run subagent", icon: "agent" },
  Agent: { displayName: "Run subagent", icon: "agent" },
};

/** A readable name and icon for a tool, from its wire name alone. */
export function toolDisplayOf(toolName: string): Pick<ToolDisplayMeta, "displayName" | "icon"> {
  const known = BY_TOOL[toolName];
  if (known) return known;
  const mcp = /^mcp__(.+?)__(.+)$/u.exec(toolName);
  if (mcp) return { displayName: `${mcp[2]} (${mcp[1]})`, icon: "plug" };
  const extension = /^ext__(.+?)__(.+)$/u.exec(toolName);
  if (extension) return { displayName: `${extension[2]} (${extension[1]})`, icon: "plug" };
  return { displayName: toolName, icon: "tool" };
}

/** How a permission answer ended the call; undefined when it did not (the call may still run). */
export function outcomeOfPermission(decision: unknown, reason: unknown, deniedByUser: unknown): ToolOutcome | undefined {
  if (decision !== "deny") return undefined;
  // A refusal a person wrote a message for reaches the model as "The user said: ..." (the ACP
  // permission bridge, `orvlet/message`); a bare refusal is a denial.
  void deniedByUser;
  return typeof reason === "string" && /The user said: \S/u.test(reason) ? "user_feedback" : "denied";
}

/**
 * How a tool error ended the call: `interrupted` while the turn was interrupted, `cancelled` for
 * other cancellations, `denied` for a permission error; other failures have no outcome.
 */
export function outcomeOfToolError(error: unknown, turnInterrupted: boolean): ToolOutcome | undefined {
  const type = asRecord(error).type;
  if (type === "tool_cancelled" || type === "turn_cancelled" || type === "cancelled")
    return turnInterrupted ? "interrupted" : "cancelled";
  if (type === "permission_denied" || type === "permission_escalation" || type === "permission_timeout")
    return "denied";
  return undefined;
}

const MAX_FILES = 50;
const EDIT_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

/** Files a result returned by reference: applied diffs, files a command changed, the saved full output. */
export function filesOfToolResult(
  result: unknown,
  workingDirectory: string,
  call?: { toolName: string; input: unknown },
): ToolFileReference[] {
  const record = asRecord(result);
  const files: ToolFileReference[] = [];
  const add = (value: unknown, role: ToolFileRole) => {
    if (typeof value !== "string" || value.trim().length === 0 || files.length >= MAX_FILES) return;
    const path = isAbsolute(value) ? value : resolve(workingDirectory, value);
    if (!files.some((file) => file.path === path && file.role === role)) files.push({ path, role });
  };
  const display = asRecord(record.display);
  if (display.kind === "file_diff") add(display.filePath, "changed");
  if (display.kind === "file_diffs" && Array.isArray(display.files))
    for (const file of display.files) add(asRecord(file).filePath, "changed");
  if (display.kind === "bash_output") {
    add(display.outputPath, "output");
    const observed = asRecord(display.fileObservations).files;
    if (Array.isArray(observed))
      for (const file of observed) if (asRecord(file).status === "changed") add(asRecord(file).path, "changed");
  }
  add(record.artifactPath, "output");
  // A successful edit tool changed the file it was pointed at, even when it reports no diff (a new file).
  if (call && record.success !== false && EDIT_TOOLS.has(call.toolName)) {
    const input = asRecord(call.input);
    add(input.file_path ?? input.notebook_path ?? input.path, "changed");
  }
  return files;
}

/** `_meta.orvlet.tool` of an update. */
export function toolMeta(base: ToolDisplayMeta): { orvlet: { tool: ToolDisplayMeta } } {
  return { orvlet: { tool: base } };
}
