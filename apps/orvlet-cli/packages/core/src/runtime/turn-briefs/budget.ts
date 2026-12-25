import type { UsageStorePort } from "@orvlet/contracts";
import { evaluateRunBudget, formatRunBudgetExceededMessage, type RunBudget } from "@orvlet/shared/model-cost";
import { TURN_BRIEF_QUERY_SOURCE } from "@orvlet/shared/turn-briefs";
import type { AgentRuntimeInternal } from "../internal.js";
import { TurnBriefPolicyError } from "./state.js";

export interface BriefAutomationBudget {
  budget: RunBudget | null | undefined;
  startedAt: number;
  mainTokens: number;
  mainCostUsd: number | undefined;
}

/** Existing usage facts remain the accounting owner, including retries and late settlements. */
export async function checkBriefBudget(runtime: AgentRuntimeInternal, automation?: BriefAutomationBudget): Promise<void> {
  const store = runtime.sessionStore as Partial<UsageStorePort> | undefined;
  const target = await runtime.sessionStore?.readTarget({ sessionID: runtime.sessionId });
  const scopes: Array<{ budget: RunBudget; since: number; mainTokens: number; mainCostUsd?: number; goal: boolean }> = [];
  if (target && (target.tokenBudget || target.costBudgetUsd)) scopes.push({
    budget: { tokenBudget: target.tokenBudget ?? undefined, costBudgetUsd: target.costBudgetUsd ?? undefined },
    since: target.time.created, mainTokens: target.tokensUsed, goal: true,
  });
  if (automation?.budget === undefined && automation) throw new TurnBriefPolicyError("The automation budget cannot be checked; the brief was not requested.");
  if (automation?.budget && (automation.budget.tokenBudget || automation.budget.costBudgetUsd)) scopes.push({
    budget: automation.budget, since: automation.startedAt, mainTokens: automation.mainTokens,
    mainCostUsd: automation.mainCostUsd, goal: false,
  });
  for (const scope of scopes) {
    if (!store?.queryModelUsageSince) throw new TurnBriefPolicyError("The task usage budget cannot be checked; the brief was not requested.");
    const children = await store.queryDescendantUsageSince?.({ sessionID: runtime.sessionId, since: scope.since });
    const auxiliary = await store.queryModelUsageSince({ sessionID: runtime.sessionId, since: scope.since, querySource: TURN_BRIEF_QUERY_SOURCE });
    if (!auxiliary.historyComplete) throw new TurnBriefPolicyError("The budget window includes expired usage history; the brief was not requested.");
    if (auxiliary.unknownRequests) throw new TurnBriefPolicyError("A previous brief has unreported usage; the budget cannot be checked.");
    const allCosts = scope.budget.costBudgetUsd ? await store.queryModelUsageSince({ sessionID: runtime.sessionId, since: scope.since }) : undefined;
    if (allCosts?.unknownCostRequests) throw new TurnBriefPolicyError("The task includes unpriced or unreported requests; the cost budget cannot be checked.");
    const ownCost = scope.goal ? allCosts?.costUsd : scope.mainCostUsd === undefined ? undefined : scope.mainCostUsd + (auxiliary.costUsd ?? 0);
    if (scope.budget.costBudgetUsd && ownCost == null) throw new TurnBriefPolicyError("The completed turn has unreported cost; the budget cannot be checked.");
    const exceeded = evaluateRunBudget(scope.budget, {
      totalTokens: scope.mainTokens + auxiliary.totalTokens + (children?.totalTokens ?? 0),
      costUsd: ownCost == null ? undefined : ownCost + (children?.costUsd ?? 0),
    });
    if (exceeded) throw new TurnBriefPolicyError(formatRunBudgetExceededMessage(exceeded));
  }
}
