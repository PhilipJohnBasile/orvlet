import { formatCostUsd, parseGoalBudgetFlags } from "@orvlet/shared/model-cost";
import type { GoalState } from "@orvlet/shared/orvlet-protocol-v4";
import { formatCompactTokenNumber } from "@/lib/tokenNumberFormat.js";

const INTERNAL_GOAL_VERIFICATION_FALLBACK_NEXT_ACTION =
  "Continue verifying and completing the goal.";

interface ConversationGoalIterationSummary {
  iteration: number;
  title: string | null;
  items: GoalState["iterations"][number]["items"];
  completedCount: number;
  totalCount: number;
  completed: boolean;
  verificationOutcome: GoalState["verifications"][number]["outcome"] | null;
}

function visibleNextAction(value: string | undefined): string | null {
  const nextAction = value?.trim();
  if (!nextAction || nextAction === INTERNAL_GOAL_VERIFICATION_FALLBACK_NEXT_ACTION) {
    return null;
  }
  return nextAction;
}

function requiredIterationCount(goal: GoalState): number {
  const maxTodoIteration = (goal.iterations ?? []).reduce(
    (maximum, entry) => Math.max(maximum, entry.iteration),
    0,
  );
  const maxVerificationIteration = goal.verifications.reduce(
    (maximum, entry) => Math.max(maximum, entry.iteration),
    0,
  );
  const latestVerification = goal.verifications.findLast(
    (entry) => entry.iteration === goal.iteration,
  );
  const continuationIsOpen =
    goal.status === "active" ||
    goal.status === "notSatisfied" ||
    (goal.status === "paused" && latestVerification?.outcome === "notSatisfied");
  const statusIteration = continuationIsOpen ? goal.iteration + 1 : Math.max(1, goal.iteration);
  return Math.max(1, statusIteration, maxTodoIteration, maxVerificationIteration);
}

/** Builds the right-corner round summary from the V4 authority goal projection; not from the renderer timeline reacting to the rounds. */
export function buildConversationGoalIterationSummaries(
  goal: GoalState,
): ConversationGoalIterationSummary[] {
  const todoByIteration = new Map(
    (goal.iterations ?? []).map((entry) => [entry.iteration, entry.items] as const),
  );
  const verificationByIteration = new Map(
    goal.verifications.map((entry) => [entry.iteration, entry] as const),
  );
  const rows: ConversationGoalIterationSummary[] = [];

  for (let iteration = 1; iteration <= requiredIterationCount(goal); iteration += 1) {
    const items = todoByIteration.get(iteration) ?? [];
    const completedCount = items.filter((item) => item.status === "completed").length;
    const previousVerification = verificationByIteration.get(iteration - 1);
    rows.push({
      iteration,
      title:
        iteration === 1
          ? getConversationGoalTitle(goal)
          : visibleNextAction(previousVerification?.nextAction),
      items,
      completedCount,
      totalCount: items.length,
      completed: items.length > 0 && completedCount >= items.length,
      verificationOutcome: verificationByIteration.get(iteration)?.outcome ?? null,
    });
  }

  return rows.sort((left, right) => {
    if (left.completed !== right.completed) return left.completed ? -1 : 1;
    return left.iteration - right.iteration;
  });
}

export function getConversationGoalElapsedSeconds(goal: GoalState, now: number): number {
  const baseSeconds = Math.max(0, Math.floor(goal.timeUsedSeconds ?? 0));
  const isRunning =
    goal.status === "active" || goal.status === "verifying" || goal.status === "notSatisfied";
  if (!isRunning || goal.activeRunStartedAtMs == null) return baseSeconds;
  return baseSeconds + Math.max(0, Math.floor((now - goal.activeRunStartedAtMs) / 1000));
}

/** Text without leading `/goal` budget flags (`--tokens 200k --cost 2.50 Fix it` -> `Fix it`). */
export function stripGoalBudgetFlags(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith("--")) return trimmed;
  const parsed = parseGoalBudgetFlags(trimmed);
  return parsed.ok ? parsed.objective : trimmed;
}

/**
 * Splits the text after a `/goal` command in the user's own message into its budget flags and its
 * objective, so the message can show `Goal · 50K tokens · $0.001` followed by the objective instead
 * of the raw flags. Null when the text has no valid leading budget flags; the message then shows the
 * text as typed.
 */
export function splitGoalCommandBudget(
  trailingText: string,
): { budget: string; flags: string; objective: string; leadingSpace: string } | null {
  const leadingSpace = /^\s*/.exec(trailingText)?.[0] ?? "";
  const trimmed = trailingText.trim();
  if (!trimmed.startsWith("--")) return null;
  const parsed = parseGoalBudgetFlags(trimmed);
  if (!parsed.ok) return null;
  const budget = formatConversationGoalBudget({
    tokenBudget: parsed.tokenBudget ?? null,
    costBudgetUsd: parsed.costBudgetUsd ?? null,
  });
  if (!budget) return null;
  const flags = trimmed.slice(0, trimmed.length - parsed.objective.length).trim();
  return { budget, flags, objective: parsed.objective, leadingSpace };
}

/**
 * The goal's display title: its summary title, else its objective, never with budget flags. Titles
 * of goals created by earlier builds may start with the flags the user typed
 * (specs/model-cost-and-budgets.md "Goal budget").
 */
export function getConversationGoalTitle(goal: GoalState): string | null {
  return (
    stripGoalBudgetFlags(goal.summaryTitle ?? "") || stripGoalBudgetFlags(goal.objective) || null
  );
}

/** The goal's budgets as chip metadata, such as `200K tokens · $2.50`; null without a budget. */
export function formatConversationGoalBudget(
  goal: Pick<GoalState, "tokenBudget" | "costBudgetUsd">,
): string | null {
  const parts: string[] = [];
  if (goal.tokenBudget != null && goal.tokenBudget > 0) {
    parts.push(`${formatCompactTokenNumber("en-US", goal.tokenBudget)} tokens`);
  }
  if (goal.costBudgetUsd != null && goal.costBudgetUsd > 0) {
    parts.push(formatCostUsd(goal.costBudgetUsd));
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}
