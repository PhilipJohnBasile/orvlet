// Introspection and isolation for SDK hosts (specs/sdk-host-control.md, rows 1910 and 1902):
// the context-usage report with stable row ids, the isolation request of `session/new`, and the
// shapes of the effective-configuration readback. Pure; the runtime facts are passed in.
import { z } from "zod";
import { AcpError, AcpErrorCode, invalidParams } from "./protocol.js";

// ---------------------------------------------------------------------------
// Context usage (row 1910)
// ---------------------------------------------------------------------------

export const CONTEXT_ROW_IDS = [
  "messages",
  "system_prompt",
  "system_tools",
  "mcp_tools",
  "skills",
  "memory_files",
  "autocompact_buffer",
  "free",
] as const;
export type ContextRowId = (typeof CONTEXT_ROW_IDS)[number];

const ROW_LABELS: Record<ContextRowId, string> = {
  messages: "Messages",
  system_prompt: "System prompt",
  system_tools: "System tools",
  mcp_tools: "MCP tools",
  skills: "Skills",
  memory_files: "Memory files",
  autocompact_buffer: "Autocompact buffer",
  free: "Free space",
};

const MEASURED_ORDER: readonly ContextRowId[] = ["messages", "system_prompt", "system_tools", "mcp_tools", "skills", "memory_files"];

/** The same mapping as the desktop session-info pane (specs/session-info-panel.md). */
function rowOfSource(source: string): ContextRowId | undefined {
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

export interface ContextDetailItem {
  name: string;
  tokens: number;
  serverName?: string;
  path?: string;
}

/** What the runtime measured for the last model request of the session. */
export interface MeasuredContext {
  usedTokens: number;
  windowTokens: number;
  breakdown?: ReadonlyArray<{ source: string; chars: number }>;
  autoCompactThresholdTokens?: number | null;
  detail?: {
    mcpTools?: ContextDetailItem[];
    deferredTools?: ContextDetailItem[];
    memoryFiles?: ContextDetailItem[];
  };
}

export interface ContextUsageRow {
  id: ContextRowId;
  label: string;
  tokens: number;
  /** Share of the context window, 0 to 1. */
  percentOfWindow: number;
}

export interface ContextUsageReport {
  mode: "summary" | "full";
  /** False before the first model request: nothing was measured yet. */
  measured: boolean;
  usedTokens: number;
  windowTokens: number;
  usedPercent: number;
  autoCompactThresholdTokens: number | null;
  tokensUntilAutoCompact: number | null;
  rows: ContextUsageRow[];
  /** Only in `full` mode: the items behind the MCP, deferred-tool and memory rows. */
  detail?: { mcpTools: ContextDetailItem[]; deferredTools: ContextDetailItem[]; memoryFiles: ContextDetailItem[] };
}

export function buildContextUsageReport(measured: MeasuredContext | undefined, mode: "summary" | "full", fallbackWindow = 0): ContextUsageReport {
  const windowTokens = Math.max(0, Math.trunc(measured?.windowTokens ?? fallbackWindow));
  const used = Math.max(0, Math.trunc(measured?.usedTokens ?? 0));
  const threshold = measured?.autoCompactThresholdTokens;
  const thresholdTokens = typeof threshold === "number" && threshold > 0 ? Math.trunc(threshold) : null;
  const chars = new Map<ContextRowId, number>();
  for (const item of measured?.breakdown ?? []) {
    const id = rowOfSource(item.source);
    if (id && Number.isFinite(item.chars) && item.chars > 0) chars.set(id, (chars.get(id) ?? 0) + item.chars);
  }
  const totalChars = [...chars.values()].reduce((sum, value) => sum + value, 0);
  const split = new Map<ContextRowId, number>();
  if (totalChars > 0 && used > 0) {
    let assigned = 0;
    for (const id of MEASURED_ORDER) {
      const share = Math.floor((used * (chars.get(id) ?? 0)) / totalChars);
      split.set(id, share);
      assigned += share;
    }
    // The rounding remainder goes to the largest part so the split adds up to the measured total.
    const largest = [...chars.entries()].sort((left, right) => right[1] - left[1])[0]?.[0];
    if (largest) split.set(largest, (split.get(largest) ?? 0) + (used - assigned));
  }
  const room = Math.max(0, windowTokens - used);
  const buffer = thresholdTokens !== null ? Math.min(Math.max(0, windowTokens - thresholdTokens), room) : 0;
  const rows: ContextUsageRow[] = [];
  const push = (id: ContextRowId, tokens: number) => {
    if (tokens <= 0) return;
    rows.push({ id, label: ROW_LABELS[id], tokens, percentOfWindow: windowTokens > 0 ? tokens / windowTokens : 0 });
  };
  for (const id of MEASURED_ORDER) push(id, split.get(id) ?? 0);
  push("autocompact_buffer", buffer);
  push("free", Math.max(0, room - buffer));
  return {
    mode,
    measured: measured !== undefined && used > 0,
    usedTokens: used,
    windowTokens,
    usedPercent: windowTokens > 0 ? used / windowTokens : 0,
    autoCompactThresholdTokens: thresholdTokens,
    tokensUntilAutoCompact: thresholdTokens !== null ? Math.max(0, thresholdTokens - used) : null,
    rows,
    ...(mode === "full"
      ? {
          detail: {
            mcpTools: measured?.detail?.mcpTools ?? [],
            deferredTools: measured?.detail?.deferredTools ?? [],
            memoryFiles: measured?.detail?.memoryFiles ?? [],
          },
        }
      : {}),
  };
}

// ---------------------------------------------------------------------------
// Isolation (row 1902)
// ---------------------------------------------------------------------------

const setting = z.enum(["user", "project"]);
const names = z.array(z.string().min(1).max(128)).max(256);

/** `_meta.orvlet.isolation` of `session/new`: it only removes capability, never grants any. */
export const isolationSchema = z
  .object({
    /** Setting layers that load; an empty list loads none of them. Absent keeps today's behavior. */
    settingSources: z.array(setting).max(2).optional(),
    /** The exact built-in tool names the session offers; MCP and extension tools are removed unless named. */
    tools: names.optional(),
    /** Skills of the main session: `none` or a list of names. */
    skills: z.union([z.literal("none"), names]).optional(),
    /** `only-passed`: only the MCP servers given in `session/new.mcpServers` (and Orvlet's own built-ins). */
    mcp: z.literal("only-passed").optional(),
  })
  .strict();
export type AcpIsolation = z.infer<typeof isolationSchema>;

export function acpIsolation(meta: Record<string, unknown> | null | undefined): AcpIsolation | undefined {
  const orvlet = meta?.orvlet;
  if (orvlet === undefined || orvlet === null || typeof orvlet !== "object" || Array.isArray(orvlet)) return undefined;
  const raw = (orvlet as Record<string, unknown>).isolation;
  if (raw === undefined || raw === null) return undefined;
  const parsed = isolationSchema.safeParse(raw);
  if (!parsed.success) throw invalidParams(parsed.error);
  const value = parsed.data;
  const dup = value.settingSources && new Set(value.settingSources).size !== value.settingSources.length;
  if (dup) throw new AcpError(AcpErrorCode.InvalidParams, "isolation.settingSources must not repeat a layer.");
  return value;
}

/** What an isolated session actually has; read back with `_orvlet/session/effective_configuration`. */
export interface EffectiveConfiguration {
  isolated: boolean;
  settingSources: Array<"user" | "project">;
  tools: string[];
  skills: string[];
  mcpServers: Array<{ name: string; status: string }>;
  mcpOnlyPassed: boolean;
  subagents: Array<{ name: string; skills: "inherit" | "none" | string[]; skipInstructions: boolean }>;
}
