// A budget on a task across every AI and child (specs/multi-ai-chat.md, "Usage and budget across AIs", row 3231).
// The limits are a session entry; the check runs before new work starts (a turn of the built-in agent, a turn of an
// external agent, a subagent) and reads the task's recorded runs and usage, so it covers every AI and child.
import { SessionEventType, type TaskBudgetStoppedPayload, type TraceContext, type UsageStorePort } from "@orvlet/contracts";
import { AI_RUN_SESSION_ENTRY_TYPE, aiRunRecordSchema } from "@orvlet/shared/ai-participants";
import {
  AI_TASK_BUDGET_ENTRY_TYPE,
  aiTaskBudgetSchema,
  buildTaskAiUsage,
  evaluateTaskAiBudget,
  type AiTaskBudgetSetting,
} from "@orvlet/shared/ai-usage";
import { AI_SUGGESTIONS_ENTRY_TYPE } from "@orvlet/shared/ai-suggestion";
import { createExternalTurnFaultError } from "./helpers/turn-errors.js";
import type { AgentRuntimeInternal } from "./internal.js";

export const TASK_AI_BUDGET_EXCEEDED_CODE = "budget_exceeded";

export type SetTaskAiBudgetResult = { status: "applied"; budget: AiTaskBudgetSetting | null };

/** The task's saved budget, or null when none is set. */
export async function readTaskAiBudget(runtime: AgentRuntimeInternal): Promise<AiTaskBudgetSetting | null> {
  const store = runtime.sessionStore;
  if (!store?.sessionEntries) return null;
  const entries = await store.sessionEntries({ sessionID: runtime.sessionId, type: AI_TASK_BUDGET_ENTRY_TYPE });
  const parsed = aiTaskBudgetSchema.safeParse((entries.at(-1)?.data as { budget?: unknown } | undefined)?.budget);
  return parsed.success && hasLimit(parsed.data) ? parsed.data : null;
}

const hasLimit = (budget: AiTaskBudgetSetting) =>
  budget.maxTotalTokens !== undefined || budget.maxCostUsd !== undefined || budget.maxDurationMs !== undefined;

/** Saves the task's budget (null removes it). Limits must be positive; the entry is replaced, never merged. */
export async function setTaskAiBudget(runtime: AgentRuntimeInternal, budget: unknown): Promise<SetTaskAiBudgetResult> {
  const parsed = budget === null ? null : aiTaskBudgetSchema.parse(budget);
  const store = runtime.sessionStore;
  if (store?.saveSessionEntry && runtime.sessionPersisted) {
    const now = Date.now();
    await store.saveSessionEntry({
      id: `${runtime.sessionId}:${AI_TASK_BUDGET_ENTRY_TYPE}`,
      sessionID: runtime.sessionId,
      type: AI_TASK_BUDGET_ENTRY_TYPE,
      touchSession: false,
      time: { created: now, updated: now },
      data: { budget: parsed && hasLimit(parsed) ? parsed : null },
    });
  }
  return { status: "applied", budget: parsed && hasLimit(parsed) ? parsed : null };
}

/**
 * Throws, with the reason, when the task's budget is reached: no new work starts. Usage that is unknown for part of the task
 * never counts as zero; a token or cost limit then cannot be proven and work continues (the task view says so).
 */
export async function assertTaskAiBudgetAllowsNewWork(
  runtime: AgentRuntimeInternal,
  blocked: TaskBudgetStoppedPayload["blocked"] = "turn",
  traceContext?: TraceContext,
): Promise<void> {
  const store = runtime.sessionStore;
  if (!store?.sessionEntries || runtime.config.ephemeral === true) return;
  const budget = await readTaskAiBudget(runtime);
  if (!budget) return;
  const entries = await store.sessionEntries({ sessionID: runtime.sessionId, type: AI_RUN_SESSION_ENTRY_TYPE });
  const runs = entries.flatMap((entry) => {
    const parsed = aiRunRecordSchema.safeParse(entry.data);
    return parsed.success ? [parsed.data] : [];
  });
  const usageStore = store as Partial<UsageStorePort>;
  const usage = usageStore.queryTaskUsage ? await usageStore.queryTaskUsage({ sessionID: runtime.sessionId }) : { models: [] };
  const view = buildTaskAiUsage(runs, usage, Date.now());
  if (!view) return;
  const status = evaluateTaskAiBudget(view, budget);
  if (status.state !== "reached") return;
  // A visible notice row in the conversation (not only the tool or turn error), then the stop itself (row 3231).
  const payload: TaskBudgetStoppedPayload = { kind: status.kind, used: status.used, limit: status.limit, reason: `Stopped: ${status.reason}`, blocked };
  const trace = traceContext ?? runtime.rootTraceContext;
  try {
    await runtime.appendEvent(runtime.createEvent(SessionEventType.TaskBudgetStopped, payload, trace), trace);
  } catch (error) {
    runtime.logger?.warn("The budget notice could not be recorded", { event: "task_budget.notice_failed", error: error instanceof Error ? error.message : String(error) });
  }
  throw createExternalTurnFaultError(TASK_AI_BUDGET_EXCEEDED_CODE, payload.reason);
}

/** Whether suggestions of an AI for the next turn are on for this task (row 3233); on unless turned off. */
export async function readTaskAiSuggestionsEnabled(runtime: AgentRuntimeInternal): Promise<boolean> {
  const entries = await runtime.sessionStore?.sessionEntries?.({ sessionID: runtime.sessionId, type: AI_SUGGESTIONS_ENTRY_TYPE });
  return (entries?.at(-1)?.data as { enabled?: unknown } | undefined)?.enabled !== false;
}

export async function setTaskAiSuggestions(runtime: AgentRuntimeInternal, enabled: boolean): Promise<{ status: "applied"; enabled: boolean }> {
  const store = runtime.sessionStore;
  if (store?.saveSessionEntry && runtime.sessionPersisted) {
    const now = Date.now();
    await store.saveSessionEntry({
      id: `${runtime.sessionId}:${AI_SUGGESTIONS_ENTRY_TYPE}`,
      sessionID: runtime.sessionId,
      type: AI_SUGGESTIONS_ENTRY_TYPE,
      touchSession: false,
      time: { created: now, updated: now },
      data: { enabled },
    });
  }
  return { status: "applied", enabled };
}
