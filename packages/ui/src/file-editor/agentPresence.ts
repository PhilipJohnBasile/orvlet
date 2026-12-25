// Where agents are working in the open file (specs/ghost-caret-indicators.md, "Which tool calls
// count"): pure derivation of one conversation's focus on a file from its live tool-call rows, and
// the label and color rules. The hook and the CodeMirror extension only display the result.
import type { ConversationRow, ToolCallRow } from "@orvlet/shared/orvlet-protocol-v4";

export type AgentAction = "reading" | "editing" | "searching" | "checking" | "linting";

export interface AgentFileFocus {
  toolCallId: string;
  action: AgentAction;
  /** 1-based line, or undefined for a file-level focus. */
  line?: number;
  endLine?: number;
  /** Text to find in the editor to place an edit (Edit's new or old string). */
  locate?: string;
  active: boolean;
  /** When the call ended (recent focus), ms since the epoch. */
  endedAt?: number;
}

export interface AgentPresence extends AgentFileFocus {
  actorId: string;
  label: string;
  colorIndex: number;
}

export const AGENT_FOCUS_RECENT_MS = 20_000;
export const AGENT_CARET_COLOR_COUNT = 6;
const MAX_LABEL_CHARS = 40;
const ACTIVE = new Set(["inputStreaming", "pendingApproval", "running"]);
const READING_LSP = new Set(["lsp_definition", "lsp_references", "lsp_hover", "lsp_symbols"]);
const CHECKING_LSP = new Set(["lsp_diagnostics", "lsp_code_actions"]);
const TARGETED_WORKSPACE_LINT =
  /^(?:pnpm[ \t]+lint|pnpm[ \t]+run[ \t]+lint)[ \t]+--[ \t]+(?:"([^"\n]+)"|'([^'\n]+)'|([^\s;&|<>$`()]+))$/u;

function joinPath(root: string, relative: string): string {
  const parts = `${root.replace(/\/+$/u, "")}/${relative}`.split("/");
  const out: string[] = [];
  for (const part of parts) {
    if (part === "" && out.length > 0) continue;
    if (part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return out.join("/") || "/";
}

/** Whether a tool's path argument names the file (absolute, or relative to the project folder). */
export function pathNamesFile(value: unknown, filePath: string, workspaceRoot: string): boolean {
  if (typeof value !== "string" || !value.trim()) return false;
  const candidate = value.trim();
  const resolved = candidate.startsWith("/") ? joinPath("/", candidate) : joinPath(workspaceRoot, candidate);
  return resolved === joinPath("/", filePath);
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : undefined;
}

function patchNamesFile(patch: unknown, filePath: string, workspaceRoot: string): boolean {
  if (typeof patch !== "string") return false;
  for (const match of patch.matchAll(/^\*\*\* (?:Update|Add) File: (.+)$/gmu)) {
    if (pathNamesFile(match[1], filePath, workspaceRoot)) return true;
  }
  return false;
}

/** The focus one tool call has on the file, or null when it does not touch it. */
export function toolCallFocus(row: ToolCallRow, filePath: string, workspaceRoot: string): Omit<AgentFileFocus, "active" | "endedAt" | "toolCallId"> | null {
  const input = (row.input && typeof row.input === "object" ? row.input : {}) as Record<string, unknown>;
  const names = (key: string) => pathNamesFile(input[key], filePath, workspaceRoot);
  const tool = row.toolName;
  if (
    tool === "Bash" &&
    row.status !== "inputStreaming" &&
    row.status !== "pendingApproval" &&
    typeof input.command === "string"
  ) {
    const match = TARGETED_WORKSPACE_LINT.exec(input.command.trim());
    const target = match?.[1] ?? match?.[2] ?? match?.[3];
    if (target && pathNamesFile(target, filePath, workspaceRoot)) return { action: "linting" };
  }
  if (tool === "Read" && names("file_path")) {
    const start = typeof input.offset === "number" && input.offset >= 1 ? Math.floor(input.offset) : 1;
    const limit = positiveInt(input.limit);
    return { action: "reading", line: start, ...(limit ? { endLine: start + limit - 1 } : {}) };
  }
  if (READING_LSP.has(tool) && names("file_path")) {
    const line = positiveInt(input.line);
    return { action: "reading", ...(line ? { line } : {}) };
  }
  if (tool === "CodeMap" && (input.action === "slice" || input.action === "outline") && names("path")) {
    const line = positiveInt(input.line);
    return { action: "reading", ...(line ? { line } : {}) };
  }
  if (tool === "Edit" && names("file_path")) {
    const text = row.status === "success" ? input.new_string : input.old_string;
    return { action: "editing", ...(typeof text === "string" && text.length > 0 ? { locate: text } : {}) };
  }
  if ((tool === "Write" && names("file_path")) || (tool === "NotebookEdit" && names("notebook_path"))) return { action: "editing", line: 1 };
  if (tool === "ApplyPatch" && patchNamesFile(input.patch_text, filePath, workspaceRoot)) return { action: "editing", line: 1 };
  if (tool === "lsp_rename" && names("file_path")) {
    const line = positiveInt(input.line);
    return { action: "editing", ...(line ? { line } : {}) };
  }
  if ((tool === "Grep" || tool === "ast_grep") && names("path")) return { action: "searching" };
  if (CHECKING_LSP.has(tool) && names("file_path")) {
    const line = positiveInt(input.line);
    return { action: "checking", ...(line ? { line } : {}) };
  }
  return null;
}

/**
 * The newest tool call of the current turn that touches the file and is running or ended less than
 * 20 s ago, or null.
 */
export function deriveAgentFileFocus(rows: readonly ConversationRow[], filePath: string, workspaceRoot: string, now: number): AgentFileFocus | null {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index]!;
    if (row.kind === "turnHeader") return null;
    if (row.kind !== "toolCall") continue;
    const active = ACTIVE.has(row.status);
    const endedAt = active ? undefined : (row.endedAt ?? row.startedAt ?? row.createdAt);
    if (!active && (endedAt === undefined || now - endedAt > AGENT_FOCUS_RECENT_MS)) continue;
    const focus = toolCallFocus(row, filePath, workspaceRoot);
    if (!focus) continue;
    return { ...focus, toolCallId: row.toolCallId, active, ...(endedAt !== undefined ? { endedAt } : {}) };
  }
  return null;
}

/** A stable color slot for an actor (session id). */
export function agentColorIndex(actorId: string): number {
  let hash = 0;
  for (const character of actorId) hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
  return hash % AGENT_CARET_COLOR_COUNT;
}

function bounded(text: string): string {
  const trimmed = text.replace(/\s+/gu, " ").trim();
  return trimmed.length > MAX_LABEL_CHARS ? `${trimmed.slice(0, MAX_LABEL_CHARS - 1)}…` : trimmed;
}

/** "Explore subagent" for a subagent, "<title> task" for a task. */
export function agentActorLabel(actor: { kind: "task"; title: string } | { kind: "subagent"; subagentType: string }): string {
  if (actor.kind === "subagent") return `${bounded(actor.subagentType || "Agent")} subagent`;
  return `${bounded(actor.title || "Untitled")} task`;
}

/** "Explore subagent · reading", with "· 12 s ago" for a recent focus. */
export function agentPresenceText(presence: Pick<AgentPresence, "label" | "action" | "active" | "endedAt">, now: number): string {
  const ago = !presence.active && presence.endedAt !== undefined ? ` · ${Math.max(0, Math.round((now - presence.endedAt) / 1000))} s ago` : "";
  return `${presence.label} · ${presence.action}${ago}`;
}
