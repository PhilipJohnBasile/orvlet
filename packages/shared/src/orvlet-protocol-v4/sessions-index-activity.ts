// ============================================================
// sessions-index activity summary (specs/agent-manager.md)
// ============================================================
// The Agent Manager lists every task of every project in a window with its model, current tool,
// elapsed time, token usage and running subagents. Subscribing to each conversation for that would
// be one subscription per task, so the CLI derives this small, bounded summary from the same
// conversation snapshot as the rest of the session summary. It carries no prompt, tool input,
// tool output or path.

import { z } from "zod";
import { timestampSchema } from "./core.js";
import type { ConversationSnapshot } from "./snapshot.js";

export const SESSION_ACTIVITY_LIMITS = {
  /** Longest tool name, plan step or subagent title carried in the summary. */
  maxText: 120,
  /** Most running subagents listed; the totals still count every one. */
  maxSubagents: 8,
} as const;

export const sessionActivitySubagentSchema = z.object({
  childSessionId: z.string().min(1),
  subagentType: z.string().max(SESSION_ACTIVITY_LIMITS.maxText),
  title: z.string().max(SESSION_ACTIVITY_LIMITS.maxText),
  status: z.enum(["running", "waiting", "blocked"]),
  startedAt: timestampSchema.optional(),
});
export type SessionActivitySubagent = z.infer<typeof sessionActivitySubagentSchema>;

export const sessionActivitySummarySchema = z.object({
  provider: z.string().max(SESSION_ACTIVITY_LIMITS.maxText).optional(),
  model: z.string().max(SESSION_ACTIVITY_LIMITS.maxText).optional(),
  /** Start of the current turn while the session is running. */
  turnStartedAt: timestampSchema.optional(),
  /** Name of the tool call that is running or waiting for approval. */
  currentTool: z.string().max(SESSION_ACTIVITY_LIMITS.maxText).optional(),
  /** The plan item in progress. */
  currentStep: z.string().max(SESSION_ACTIVITY_LIMITS.maxText).optional(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  subagents: z.array(sessionActivitySubagentSchema).max(SESSION_ACTIVITY_LIMITS.maxSubagents),
  subagentsRunning: z.number().int().nonnegative(),
  subagentsEnded: z.number().int().nonnegative(),
});
export type SessionActivitySummary = z.infer<typeof sessionActivitySummarySchema>;

type ActivitySnapshot = Pick<
  ConversationSnapshot,
  "control" | "config" | "usage" | "rows" | "plan" | "subagents"
>;

const ACTIVE_TOOL_STATUSES = new Set(["inputStreaming", "pendingApproval", "running"]);

function bounded(value: string | undefined | null): string | undefined {
  const trimmed = value?.replace(/\s+/g, " ").trim();
  if (!trimmed) return undefined;
  return trimmed.length > SESSION_ACTIVITY_LIMITS.maxText
    ? `${trimmed.slice(0, SESSION_ACTIVITY_LIMITS.maxText - 1)}…`
    : trimmed;
}

function tokenCount(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

function findCurrentTool(snapshot: ActivitySnapshot): string | undefined {
  const rows = snapshot.rows.window;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if (!row) continue;
    // A new turn header ends the search: tool calls before it belong to an earlier turn.
    if (row.kind === "turnHeader") return undefined;
    if (row.kind === "toolCall" && ACTIVE_TOOL_STATUSES.has(row.status)) {
      return bounded(row.toolName);
    }
  }
  return undefined;
}

function findTurnStart(snapshot: ActivitySnapshot): number | undefined {
  let earliest: number | undefined;
  for (const work of snapshot.control.activeWorks) {
    if (earliest === undefined || work.startedAt < earliest) earliest = work.startedAt;
  }
  return earliest;
}

/** Pure: the bounded activity summary of one conversation snapshot. */
export function deriveSessionActivitySummary(snapshot: ActivitySnapshot): SessionActivitySummary {
  const running = snapshot.control.phase === "running" || snapshot.control.phase === "prewarming";
  const provider = bounded(snapshot.config.provider);
  const model = bounded(snapshot.config.model);
  const turnStartedAt = running ? findTurnStart(snapshot) : undefined;
  const currentTool = running ? findCurrentTool(snapshot) : undefined;
  const currentStep = running
    ? bounded(snapshot.plan?.items.find((item) => item.status === "inProgress")?.content)
    : undefined;
  const runningSubagents = snapshot.subagents?.running ?? [];
  const subagents = runningSubagents
    .slice(0, SESSION_ACTIVITY_LIMITS.maxSubagents)
    .map((subagent) => ({
      childSessionId: subagent.childSessionId,
      subagentType: bounded(subagent.subagentType) ?? "",
      title: bounded(subagent.title) ?? "",
      status: subagent.status,
      ...(subagent.startedAt === undefined ? {} : { startedAt: subagent.startedAt }),
    }));
  return {
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(turnStartedAt === undefined ? {} : { turnStartedAt }),
    ...(currentTool ? { currentTool } : {}),
    ...(currentStep ? { currentStep } : {}),
    inputTokens: tokenCount(snapshot.usage.cumulative.inputTokens),
    outputTokens: tokenCount(snapshot.usage.cumulative.outputTokens),
    subagents,
    subagentsRunning: runningSubagents.length,
    subagentsEnded: snapshot.subagents?.endedTotal ?? 0,
  };
}

export function sessionActivitySummariesEqual(
  left: SessionActivitySummary | undefined,
  right: SessionActivitySummary | undefined,
): boolean {
  return JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
}
