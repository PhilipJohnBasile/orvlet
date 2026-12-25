// Pure view model of the Session info pane (specs/session-info-panel.md). Every figure comes from
// the runtime's context accounting in the conversation snapshot; nothing here estimates a value the
// runtime did not measure.
import type { ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";

export type SessionContextWindow = NonNullable<ConversationSnapshot["usage"]["contextWindow"]>;

export type SessionContextCategoryId =
  | "messages"
  | "system_prompt"
  | "system_tools"
  | "mcp_tools"
  | "skills"
  | "memory_files"
  | "autocompact_buffer"
  | "free";

export interface SessionContextCategory {
  id: SessionContextCategoryId;
  label: string;
  tokens: number;
  /** Share of the context window, 0..1. */
  percentOfWindow: number;
}

export interface SessionContextDetailItem {
  name: string;
  tokens: number;
  serverName?: string;
  path?: string;
}

export interface SessionContextView {
  usedTokens: number;
  maxTokens: number;
  usedPercent: number;
  /** Measured categories (estimated split of the measured total), then buffer and free space. */
  categories: SessionContextCategory[];
  /** True when the runtime reported a per-category breakdown for the last request. */
  hasBreakdown: boolean;
  autoCompactThresholdTokens: number | null;
  tokensUntilAutoCompact: number | null;
  mcpTools: SessionContextDetailItem[];
  deferredTools: SessionContextDetailItem[];
  memoryFiles: SessionContextDetailItem[];
  /** Skills selected for on-demand loading; their instructions are not in the context. */
  onDemandSkills: SessionContextDetailItem[];
}

const CATEGORY_LABELS: Record<SessionContextCategoryId, string> = {
  messages: "Messages",
  system_prompt: "System prompt",
  system_tools: "System tools",
  mcp_tools: "MCP tools",
  skills: "Skills",
  memory_files: "Memory files",
  autocompact_buffer: "Autocompact buffer",
  free: "Free space",
};

const MEASURED_ORDER: readonly SessionContextCategoryId[] = [
  "messages",
  "system_prompt",
  "system_tools",
  "mcp_tools",
  "skills",
  "memory_files",
];

/** Maps a runtime breakdown source to the pane's category (specs/session-info-panel.md "Context"). */
export function sessionContextCategoryOf(source: string): SessionContextCategoryId | undefined {
  switch (source) {
    case "messages":
      return "messages";
    case "system_prompt":
    case "meta_user_context":
    case "tool_prompt":
      return "system_prompt";
    case "system_tool_schemas":
      return "system_tools";
    case "mcp_tool_schemas":
      return "mcp_tools";
    case "skills":
      return "skills";
    case "instructions":
    case "memory":
      return "memory_files";
    default:
      return undefined;
  }
}

function finiteNonNegative(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null;
}

export function buildSessionContextView(
  contextWindow: SessionContextWindow | null | undefined,
): SessionContextView | null {
  if (!contextWindow) return null;
  const maxTokens = finiteNonNegative(contextWindow.maxTokens) ?? 0;
  const usedTokens = finiteNonNegative(contextWindow.usedTokens) ?? 0;
  if (maxTokens <= 0) return null;

  const chars = new Map<SessionContextCategoryId, number>();
  for (const item of contextWindow.breakdown ?? []) {
    const id = sessionContextCategoryOf(item.source);
    if (!id || !Number.isFinite(item.chars) || item.chars <= 0) continue;
    chars.set(id, (chars.get(id) ?? 0) + item.chars);
  }
  const totalChars = [...chars.values()].reduce((sum, value) => sum + value, 0);
  const measured = new Map<SessionContextCategoryId, number>();
  if (totalChars > 0 && usedTokens > 0) {
    let assigned = 0;
    for (const id of MEASURED_ORDER) {
      const share = Math.floor((usedTokens * (chars.get(id) ?? 0)) / totalChars);
      measured.set(id, share);
      assigned += share;
    }
    // The rounding remainder goes to the largest part so the split adds up to the measured total.
    const largest = [...chars.entries()].sort((left, right) => right[1] - left[1])[0]?.[0];
    if (largest) measured.set(largest, (measured.get(largest) ?? 0) + (usedTokens - assigned));
  }

  const threshold = finiteNonNegative(contextWindow.autoCompactThresholdTokens);
  const thresholdTokens = threshold !== null && threshold > 0 ? threshold : null;
  const room = Math.max(0, maxTokens - usedTokens);
  const buffer = thresholdTokens !== null ? Math.min(Math.max(0, maxTokens - thresholdTokens), room) : 0;
  const free = Math.max(0, room - buffer);

  const categories: SessionContextCategory[] = [];
  const push = (id: SessionContextCategoryId, tokens: number) => {
    if (tokens <= 0) return;
    categories.push({ id, label: CATEGORY_LABELS[id], tokens, percentOfWindow: tokens / maxTokens });
  };
  for (const id of MEASURED_ORDER) push(id, measured.get(id) ?? 0);
  push("autocompact_buffer", buffer);
  push("free", free);

  const detail = contextWindow.detail;
  return {
    usedTokens,
    maxTokens,
    usedPercent: usedTokens / maxTokens,
    categories,
    hasBreakdown: measured.size > 0,
    autoCompactThresholdTokens: thresholdTokens,
    tokensUntilAutoCompact: thresholdTokens !== null ? Math.max(0, thresholdTokens - usedTokens) : null,
    mcpTools: detail?.mcpTools ?? [],
    deferredTools: detail?.deferredTools ?? [],
    memoryFiles: detail?.memoryFiles ?? [],
    onDemandSkills: detail?.onDemandSkills ?? [],
  };
}

/** Fill per category: the usage chart palette for measured parts, neutral tokens for the rest. */
export const SESSION_CONTEXT_CATEGORY_FILL: Record<SessionContextCategoryId, string> = {
  messages: "var(--color-usage-chart-1)",
  system_prompt: "var(--color-usage-chart-2)",
  system_tools: "var(--color-usage-chart-3)",
  mcp_tools: "var(--color-usage-chart-4)",
  skills: "var(--color-usage-chart-5)",
  memory_files: "var(--color-usage-chart-6)",
  autocompact_buffer: "var(--color-foreground-subtlest)",
  free: "var(--color-surface)",
};

export type SessionHostKind = "local" | "ssh" | "wsl" | "docker" | "devcontainer";

const REMOTE_KIND_LABEL: Record<Exclude<SessionHostKind, "local">, string> = {
  ssh: "SSH host",
  wsl: "WSL",
  docker: "Docker",
  devcontainer: "Dev container",
};

/** Host row: "This Mac" / "This computer" locally, the remote host label otherwise. */
export function describeSessionHost(input: {
  remoteKind: Exclude<SessionHostKind, "local"> | null;
  remoteHostLabel?: string;
  isMac: boolean;
}): { label: string; remote: boolean } {
  if (!input.remoteKind) return { label: input.isMac ? "This Mac" : "This computer", remote: false };
  const label = input.remoteHostLabel?.trim();
  return { label: label || REMOTE_KIND_LABEL[input.remoteKind], remote: true };
}

/** Last path segment, for the folder row. */
export function workspaceFolderName(path: string): string {
  const parts = path.replace(/\\/g, "/").split("/").filter(Boolean);
  return parts.at(-1) ?? path;
}

export type ConnectorTone = "green" | "amber" | "red" | "muted";

/** Status dot tone and text for an MCP server status snapshot; text keeps color from being the only signal. */
export function connectorStatusPresentation(
  status: string | undefined,
  enabled: boolean,
  /** Tools of this server the task's own last request carried (offered or deferred). */
  taskToolCount = 0,
): { tone: ConnectorTone; label: string; spinning: boolean } {
  if (!enabled) return { tone: "muted", label: "Off for this task", spinning: false };
  // The task's runtime holds its own MCP connections; its last request is the direct evidence.
  if (taskToolCount > 0) return { tone: "green", label: "Connected for this task", spinning: false };
  switch (status) {
    case "connected":
      return { tone: "green", label: "Connected", spinning: false };
    case "connecting":
      return { tone: "amber", label: "Connecting", spinning: true };
    case "failed":
      return { tone: "red", label: "Failed", spinning: false };
    case "untrusted":
      return { tone: "red", label: "Needs approval", spinning: false };
    case "disabled":
      return { tone: "muted", label: "Disabled", spinning: false };
    case "disconnected":
      return { tone: "muted", label: "Not connected", spinning: false };
    default:
      return { tone: "muted", label: "Status unknown", spinning: false };
  }
}

/** Tools per MCP server in the task's last request (offered and deferred), from the runtime detail. */
export function taskToolCountsByServer(view: SessionContextView | null): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of [...(view?.mcpTools ?? []), ...(view?.deferredTools ?? [])]) {
    if (!item.serverName) continue;
    counts.set(item.serverName, (counts.get(item.serverName) ?? 0) + 1);
  }
  return counts;
}

/** Number of rows a list shows before "Show more". */
export const SESSION_INFO_COLLAPSED_ROWS = 5;

export function visibleRows<T>(items: readonly T[], expanded: boolean): { rows: readonly T[]; hidden: number } {
  if (expanded || items.length <= SESSION_INFO_COLLAPSED_ROWS) return { rows: items, hidden: 0 };
  return { rows: items.slice(0, SESSION_INFO_COLLAPSED_ROWS), hidden: items.length - SESSION_INFO_COLLAPSED_ROWS };
}

const integerFormat = new Intl.NumberFormat("en-US");
export function formatTokenCount(value: number): string {
  return integerFormat.format(Math.round(value));
}

export function formatPercent(fraction: number): string {
  const percent = fraction * 100;
  if (percent > 0 && percent < 1) return "<1%";
  return `${Math.round(percent)}%`;
}
