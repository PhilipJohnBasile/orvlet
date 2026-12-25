// Usage and budget across the AIs a task used (specs/multi-ai-chat.md, row 3231). Pure functions over
// run records: an AI that reported no usage is `unknown`, never zero, and a budget spans every AI and child.
import { z } from "zod";
import { ORVLET_AI_ID, type AiRunRecord } from "./ai-participants.js";
import type { OrvletTaskAiUsage } from "./orvlet-protocol/index.js";

export interface AiUsageLine {
  aiId: string;
  title: string;
  runs: number;
  /** Tokens summed over runs that reported usage; `undefined` when none did. */
  totalTokens: number | undefined;
  inputTokens: number | undefined;
  outputTokens: number | undefined;
  /** Wall time; a running run is counted up to `now`. */
  durationMs: number;
  /** Known cost only; `undefined` when no run of this AI has a known cost. */
  costUsd: number | undefined;
  /** Runs of this AI that reported no usage. */
  unknownRuns: number;
  usage: "known" | "partial" | "unknown";
}

export interface AiUsageSummary {
  perAi: AiUsageLine[];
  total: { totalTokens: number | undefined; durationMs: number; costUsd: number | undefined; unknownRuns: number };
}

export interface AiRunUsageInput {
  run: AiRunRecord;
  /** Cost in USD when a price is known for the run; never guessed. */
  costUsd?: number;
}

const add = (left: number | undefined, right: number | undefined): number | undefined =>
  right === undefined ? left : (left ?? 0) + right;

export function summarizeAiUsage(inputs: readonly AiRunUsageInput[], now: number): AiUsageSummary {
  const lines = new Map<string, AiUsageLine>();
  for (const { run, costUsd } of inputs) {
    const identifiedModel = run.ai.runner === "orvlet" && run.ai.providerId && run.ai.modelId;
    const aiId = identifiedModel ? `model:${JSON.stringify([run.ai.providerId, run.ai.modelId])}` : run.ai.id;
    const line: AiUsageLine = lines.get(aiId) ?? {
      aiId,
      title: identifiedModel ? `${run.ai.modelId} (${run.ai.providerId})` : run.ai.title,
      runs: 0,
      totalTokens: undefined,
      inputTokens: undefined,
      outputTokens: undefined,
      durationMs: 0,
      costUsd: undefined,
      unknownRuns: 0,
      usage: "unknown",
    };
    line.runs += 1;
    line.durationMs += Math.max(0, (run.endedAt ?? now) - run.startedAt);
    if (run.usage) {
      line.totalTokens = add(line.totalTokens, run.usage.totalTokens);
      line.inputTokens = add(line.inputTokens, run.usage.inputTokens);
      line.outputTokens = add(line.outputTokens, run.usage.outputTokens);
    } else line.unknownRuns += 1;
    line.costUsd = add(line.costUsd, costUsd);
    lines.set(aiId, line);
  }
  const perAi: AiUsageLine[] = [...lines.values()].map((line) => ({
    ...line,
    usage: line.unknownRuns === 0 ? "known" : line.unknownRuns === line.runs ? "unknown" : "partial",
  }));
  let total: AiUsageSummary["total"] = { totalTokens: undefined, durationMs: 0, costUsd: undefined, unknownRuns: 0 };
  for (const line of perAi)
    total = {
      totalTokens: add(total.totalTokens, line.totalTokens),
      durationMs: total.durationMs + line.durationMs,
      costUsd: add(total.costUsd, line.costUsd),
      unknownRuns: total.unknownRuns + line.unknownRuns,
    };
  return { perAi, total };
}

export interface AiTaskBudget {
  maxTotalTokens?: number;
  maxCostUsd?: number;
  maxDurationMs?: number;
}

export type AiBudgetStatus =
  | { state: "ok" }
  | { state: "reached"; reason: string; kind: "tokens" | "cost" | "time"; used: number; limit: number }
  /** Usage is unknown for part of the task, so a token or cost limit cannot be proven; work may continue. */
  | { state: "unverifiable"; reason: string };

/** Reaching any limit stops new work; the reason is shown to the user. Unknown usage is never counted as zero. */
export function evaluateAiBudget(summary: AiUsageSummary, budget: AiTaskBudget): AiBudgetStatus {
  const { total } = summary;
  if (budget.maxTotalTokens !== undefined && total.totalTokens !== undefined && total.totalTokens >= budget.maxTotalTokens)
    return { state: "reached", kind: "tokens", used: total.totalTokens, limit: budget.maxTotalTokens, reason: `Token budget reached: ${total.totalTokens} of ${budget.maxTotalTokens} tokens used across all AIs.` };
  if (budget.maxCostUsd !== undefined && total.costUsd !== undefined && total.costUsd >= budget.maxCostUsd)
    return { state: "reached", kind: "cost", used: total.costUsd, limit: budget.maxCostUsd, reason: `Cost budget reached: $${total.costUsd.toFixed(2)} of $${budget.maxCostUsd.toFixed(2)} spent across all AIs.` };
  if (budget.maxDurationMs !== undefined && total.durationMs >= budget.maxDurationMs)
    return { state: "reached", kind: "time", used: Math.round(total.durationMs / 1000), limit: Math.round(budget.maxDurationMs / 1000), reason: `Time budget reached: ${Math.round(total.durationMs / 1000)}s of ${Math.round(budget.maxDurationMs / 1000)}s used across all AIs.` };
  if (total.unknownRuns > 0 && (budget.maxTotalTokens !== undefined || budget.maxCostUsd !== undefined)) {
    const names = summary.perAi.filter((line) => line.unknownRuns > 0).map((line) => line.title).join(", ");
    return { state: "unverifiable", reason: `${names} reported no usage, so the token and cost budget cannot be checked for those runs.` };
  }
  return { state: "ok" };
}

// ── One task, every AI (row 3231) ────────────────────────────────────────────────────────────────


export interface TaskAiUsageInput {
  /** Usage-store rows: the built-in agent's serving models (priced where a price is known) and the task's agents. */
  models: ReadonlyArray<{ providerId?: string; modelId?: string; costUsd: number | null }>;
  descendantAiUsage?: ReadonlyArray<{ sessionId: string; runs: readonly AiRunRecord[]; models: TaskAiUsageInput["models"] }>;
  agents?: ReadonlyArray<{ sessionId?: string; depth: number; inputTokens: number; outputTokens: number; costUsd: number | null }>;
}

const sumKnown = (values: ReadonlyArray<number | null | undefined>): number | null => {
  const known = values.filter((value): value is number => typeof value === "number");
  return known.length > 0 ? known.reduce((sum, value) => sum + value, 0) : null;
};

/**
 * Usage per AI for the task view and the budget: one line per AI that ran, the task's subagents as one line, and the total
 * across all of them. A run without reported usage is unknown; an AI with no known tokens shows `null`, never zero. Cost is
 * known only where the usage store priced requests (the built-in agent's models and its subagents).
 */
export function buildTaskAiUsage(runs: readonly AiRunRecord[], usage: TaskAiUsageInput, now: number): OrvletTaskAiUsage | undefined {
  const descendants = (usage.descendantAiUsage ?? []).filter(child => child.runs.length > 0);
  const identifiedChildren = new Set(descendants.map(child => child.sessionId));
  const byRunId = new Map<string, AiRunRecord>();
  for (const run of [...runs, ...descendants.flatMap(child => child.runs)]) {
    if (!byRunId.has(run.runId)) byRunId.set(run.runId, run);
  }
  const allRuns = [...byRunId.values()];
  const allModels = [...usage.models, ...descendants.flatMap(child => child.models)];
  if (allRuns.length === 0) return undefined;
  const summary = summarizeAiUsage(allRuns.map((run) => ({ run })), now);
  const modelCosts = new Map<string, number | null>();
  for (const run of allRuns) {
    if (run.ai.runner !== "orvlet" || !run.ai.providerId || !run.ai.modelId) continue;
    const key = `model:${JSON.stringify([run.ai.providerId, run.ai.modelId])}`;
    modelCosts.set(key, sumKnown(allModels
      .filter((model) => model.providerId === run.ai.providerId && model.modelId === run.ai.modelId)
      .map((model) => model.costUsd)));
  }
  const orvletCost = modelCosts.size === 0 ? sumKnown(allModels.map((model) => model.costUsd)) : null;
  const perAi: OrvletTaskAiUsage["perAi"] = summary.perAi.map((line) => ({
    aiId: line.aiId,
    title: line.title,
    runs: line.runs,
    totalTokens: line.totalTokens ?? null,
    durationMs: line.durationMs,
    costUsd: line.aiId === ORVLET_AI_ID ? orvletCost : modelCosts.get(line.aiId) ?? null,
    unknownRuns: line.unknownRuns,
    usage: line.usage,
  }));
  const children = (usage.agents ?? []).filter((agent) => agent.depth > 0 && (!agent.sessionId || !identifiedChildren.has(agent.sessionId)));
  if (children.length > 0) {
    perAi.push({
      aiId: "subagents",
      title: `Subagents (${children.length})`,
      runs: children.length,
      totalTokens: children.reduce((sum, agent) => sum + agent.inputTokens + agent.outputTokens, 0),
      durationMs: null,
      costUsd: sumKnown(children.map((agent) => agent.costUsd)),
      unknownRuns: 0,
      usage: "known",
    });
  }
  return {
    perAi,
    total: {
      totalTokens: sumKnown(perAi.map((line) => line.totalTokens)),
      durationMs: summary.total.durationMs,
      costUsd: sumKnown([...allModels.map((model) => model.costUsd), ...children.map((agent) => agent.costUsd)]),
      unknownRuns: summary.total.unknownRuns,
    },
  };
}

/** A task budget across every AI and child (row 3231): the same limits `evaluateAiBudget` applies, checked on the task view. */
export function evaluateTaskAiBudget(view: OrvletTaskAiUsage, budget: AiTaskBudget): AiBudgetStatus {
  const lines: AiUsageLine[] = view.perAi.map((line) => ({
    aiId: line.aiId,
    title: line.title,
    runs: line.runs,
    totalTokens: line.totalTokens ?? undefined,
    inputTokens: undefined,
    outputTokens: undefined,
    durationMs: line.durationMs ?? 0,
    costUsd: line.costUsd ?? undefined,
    unknownRuns: line.unknownRuns,
    usage: line.usage,
  }));
  return evaluateAiBudget(
    {
      perAi: lines,
      total: {
        totalTokens: view.total.totalTokens ?? undefined,
        durationMs: view.total.durationMs,
        costUsd: view.total.costUsd ?? undefined,
        unknownRuns: view.total.unknownRuns,
      },
    },
    budget,
  );
}

/** The budget saved on a task as a session entry (row 3231); each limit is optional, a limit of zero is not a limit. */
export const AI_TASK_BUDGET_ENTRY_TYPE = "ai_task_budget";
export const aiTaskBudgetSchema = z
  .object({
    version: z.literal(1).default(1),
    maxTotalTokens: z.number().int().positive().optional(),
    maxCostUsd: z.number().positive().optional(),
    maxDurationMs: z.number().int().positive().optional(),
  })
  .strict();
export type AiTaskBudgetSetting = z.infer<typeof aiTaskBudgetSchema>;
