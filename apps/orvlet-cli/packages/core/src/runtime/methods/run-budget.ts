// Goal and automation budgets (specs/model-cost-and-budgets.md "Budgets"). The check runs inside the
// owning runtime after a main-turn request's usage is recorded, and stops the turn through the
// runtime's own turn-failure path; it sends no command and touches no routing or admission state.
import {
  evaluateRunBudget,
  formatRunBudgetExceededMessage,
  type RunBudget,
  type RunBudgetExceeded,
} from "@orvlet/shared/model-cost";
import type { UsageStorePort } from "@orvlet/contracts";
import { traceContextToLogContext } from "../deps.js";
import { createExternalTurnFaultError } from "../helpers/turn-errors.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { RegularTurnLoopState } from "./turn-loop-state.js";

/** `TurnError.error.type` of a turn stopped at its budget. */
export const RUN_BUDGET_EXCEEDED_CODE = "budget_exceeded";

export type RunBudgetScope = "goal" | "automation";

const RUN_BUDGET_SCOPE_MARKER = "orvlet.runBudgetScope";

function hasLimit(budget: RunBudget | null | undefined): budget is RunBudget {
  return Boolean(
    budget &&
      ((budget.tokenBudget !== undefined && budget.tokenBudget > 0) ||
        (budget.costBudgetUsd !== undefined && budget.costBudgetUsd > 0)),
  );
}

export function createRunBudgetExceededError(
  exceeded: RunBudgetExceeded,
  scope: RunBudgetScope,
): Error {
  return Object.assign(
    createExternalTurnFaultError(RUN_BUDGET_EXCEEDED_CODE, formatRunBudgetExceededMessage(exceeded)),
    { [RUN_BUDGET_SCOPE_MARKER]: scope },
  );
}

/** The scope of a budget stop found in an error or its causes, if any. */
export function runBudgetExceededScope(error: unknown): RunBudgetScope | undefined {
  let current = error;
  for (let depth = 0; depth <= 6; depth += 1) {
    if (!current || typeof current !== "object") return undefined;
    const scope = (current as Record<string, unknown>)[RUN_BUDGET_SCOPE_MARKER];
    if (scope === "goal" || scope === "automation") return scope;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

function sessionCostStore(runtime: AgentRuntimeInternal) {
  if (runtime.config.ephemeral === true) return undefined;
  const store = runtime.sessionStore as Partial<UsageStorePort> | undefined;
  return store?.querySessionCostSince ? store : undefined;
}

function descendantUsageStore(runtime: AgentRuntimeInternal) {
  if (runtime.config.ephemeral === true) return undefined;
  const store = runtime.sessionStore as Partial<UsageStorePort> | undefined;
  return store?.queryDescendantUsageSince ? store : undefined;
}

/** Usage of the session's subagents and workflow actors since a time (counted toward budgets). */
async function descendantUsageSince(
  runtime: AgentRuntimeInternal,
  since: number,
): Promise<{ totalTokens: number; costUsd: number | null }> {
  try {
    return (
      (await descendantUsageStore(runtime)?.queryDescendantUsageSince?.({
        sessionID: runtime.sessionId,
        since,
      })) ?? { totalTokens: 0, costUsd: null }
    );
  } catch (error) {
    runtime.logger?.warn("Subagent usage lookup for the budget failed", {
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "budget.descendant_usage.lookup_failed",
      module: "core.runtime",
      status: "failed",
    });
    return { totalTokens: 0, costUsd: null };
  }
}

function addCost(a: number | undefined | null, b: number | undefined | null): number | undefined {
  if ((a === undefined || a === null) && (b === undefined || b === null)) return undefined;
  return (a ?? 0) + (b ?? 0);
}

export const AUTOMATION_BUDGET_UNREADABLE_MESSAGE =
  "Stopped: the automation's budget could not be read, so the run was not continued without it.";
export const COST_BUDGET_UNKNOWN_MESSAGE =
  "Stopped: cost budget cannot be checked because the model reported no token usage for a priced request.";

function createRunBudgetFaultError(message: string, scope: RunBudgetScope): Error {
  return Object.assign(createExternalTurnFaultError(RUN_BUDGET_EXCEEDED_CODE, message), {
    [RUN_BUDGET_SCOPE_MARKER]: scope,
  });
}

/** The automation's budget; null when it has none. Throws when it cannot be read (fail closed). */
async function resolveAutomationBudget(
  runtime: AgentRuntimeInternal,
  automationId: string,
): Promise<RunBudget | null> {
  if (!runtime.automationPort) return null;
  try {
    const automation = (await runtime.automationPort.list()).find(
      (candidate) => candidate.automationId === automationId,
    );
    return automation?.budget ?? null;
  } catch (error) {
    // Fail closed: a budget that may exist is never ignored (the Host refuses the list when it
    // cannot deliver budgets, specs/model-cost-and-budgets.md "Automation budget").
    runtime.logger?.warn("Automation budget lookup failed; stopping the run", {
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "budget.automation.lookup_failed",
      module: "core.runtime",
      status: "failed",
    });
    throw createRunBudgetFaultError(AUTOMATION_BUDGET_UNREADABLE_MESSAGE, "automation");
  }
}

/**
 * Adds the request's cost to the turn and stops the turn when the active goal's or the
 * automation run's budget is reached. Throws the budget fault; returns normally otherwise.
 */
export async function enforceRunBudgetsAfterModelStep(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  requestCostUsd: number | undefined,
  options: { costUnknown?: boolean } = {},
): Promise<void> {
  if (requestCostUsd !== undefined) {
    state.turnCostUsd = (state.turnCostUsd ?? 0) + requestCostUsd;
  }
  // Subagent and workflow actor usage of this run counts from the first budget check on: children
  // only start from tool calls, which run after the first model request.
  state.budgetWindowStartedAt ??= Date.now();

  const goal = state.budgetTarget;
  if (goal && goal.status === "active") {
    const budget: RunBudget = {
      ...(goal.tokenBudget ? { tokenBudget: goal.tokenBudget } : {}),
      ...(goal.costBudgetUsd ? { costBudgetUsd: goal.costBudgetUsd } : {}),
    };
    if (hasLimit(budget)) {
      if (options.costUnknown && budget.costBudgetUsd !== undefined) {
        throw createRunBudgetFaultError(COST_BUDGET_UNKNOWN_MESSAGE, "goal");
      }
      // Goal cost is every priced request of the session since the goal was set, including this
      // turn's requests (recorded before this check), plus its subagents and workflow actors.
      // Tokens add the running turn and the children to the tokens accounted for earlier turns.
      const children = await descendantUsageSince(runtime, goal.time.created);
      const costUsd =
        budget.costBudgetUsd === undefined
          ? undefined
          : addCost(
              await sessionCostStore(runtime)?.querySessionCostSince?.({
                sessionID: runtime.sessionId,
                since: goal.time.created,
              }),
              children.costUsd,
            );
      const exceeded = evaluateRunBudget(budget, {
        totalTokens: goal.tokensUsed + state.tokenCount + children.totalTokens,
        costUsd,
      });
      if (exceeded) {
        runtime.logger?.info("Goal budget reached; stopping turn", {
          ...traceContextToLogContext(state.turnTraceContext),
          event: "budget.goal.exceeded",
          kind: exceeded.kind,
          module: "core.runtime",
          status: "failed",
        });
        throw createRunBudgetExceededError(exceeded, "goal");
      }
    }
  }

  const automationId = state.automationId?.trim();
  if (automationId) {
    if (state.automationBudget === undefined) {
      state.automationBudget = await resolveAutomationBudget(runtime, automationId);
    }
    if (hasLimit(state.automationBudget)) {
      if (options.costUnknown && state.automationBudget.costBudgetUsd !== undefined) {
        throw createRunBudgetFaultError(COST_BUDGET_UNKNOWN_MESSAGE, "automation");
      }
      const children = await descendantUsageSince(runtime, state.budgetWindowStartedAt);
      const exceeded = evaluateRunBudget(state.automationBudget, {
        totalTokens: state.tokenCount + children.totalTokens,
        costUsd: addCost(state.turnCostUsd, children.costUsd),
      });
      if (exceeded) {
        runtime.logger?.info("Automation run budget reached; stopping turn", {
          ...traceContextToLogContext(state.turnTraceContext),
          event: "budget.automation.exceeded",
          kind: exceeded.kind,
          module: "core.runtime",
          status: "failed",
        });
        throw createRunBudgetExceededError(exceeded, "automation");
      }
    }
  }
}
