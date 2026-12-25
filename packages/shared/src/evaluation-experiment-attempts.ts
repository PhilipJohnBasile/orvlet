/**
 * Attempts, voting and selection for prompt experiments (specs/trace-evaluation-experiments.md,
 * "Attempts, voting and selection"). A condition with `attempts` runs several independent
 * trajectories per case; a deterministic rule picks one WITHOUT looking at verification, and only
 * the picked attempt's verified outcome counts. Agreement between attempts is reported, never used
 * as ground truth; "any attempt verified" is an oracle figure, not a result.
 */
import { checkBudgets, type BudgetOutcome, type GradedTrajectory } from "./evaluation-experiment-grading.js";
import type { EvaluationExperiment, ExperimentCondition } from "./evaluation-experiments.js";

export interface ExperimentUnit extends GradedTrajectory {
  attempts: number;
  selection: "single" | "majority" | "rubric";
  /** 1-based attempt that was selected. */
  selectedAttempt: number;
  selectionDetail: string;
  /** Votes per normalized answer (majority selection only). */
  votes: Record<string, number> | null;
  /** Share of attempts that gave the selected answer (majority) or passed the rubric (rubric). */
  agreement: number | null;
  /** Oracle: some attempt verified. Not a selection result. */
  anyAttemptVerified: boolean;
  attemptTranscripts: (string | null)[];
}

const looseAnswer = (text: string): string => text.toLowerCase().replace(/[^\p{L}\p{N}.-]+/gu, " ").trim();

/** The vote of one attempt: the first capture group (or whole match) of `votePattern`, else the whole response. */
export function voteKey(response: string | null, votePattern?: string): string | null {
  if (response === null) return null;
  if (!votePattern) return looseAnswer(response) || null;
  const match = new RegExp(votePattern, "iu").exec(response);
  if (!match) return null;
  return looseAnswer(match[1] ?? match[0]) || null;
}

function selectAttempt(condition: ExperimentCondition, attempts: readonly GradedTrajectory[]) {
  const rule = condition.attempts!;
  if (rule.select === "rubric") {
    const index = attempts.findIndex((entry) => !entry.invalid && entry.rubricPassed);
    const fallback = attempts.findIndex((entry) => !entry.invalid);
    const chosen = index >= 0 ? index : Math.max(0, fallback);
    return {
      index: chosen,
      votes: null,
      agreement: attempts.filter((entry) => entry.rubricPassed).length / attempts.length,
      detail: index >= 0 ? `First attempt whose rubric passed (${chosen + 1}).` : `No attempt passed the rubric; first valid attempt (${chosen + 1}).`,
    };
  }
  const keys = attempts.map((entry) => (entry.invalid ? null : voteKey(entry.response, rule.votePattern)));
  const votes: Record<string, number> = {};
  for (const key of keys) if (key !== null) votes[key] = (votes[key] ?? 0) + 1;
  let winner: string | null = null;
  for (const key of keys) {
    if (key !== null && (winner === null || votes[key]! > votes[winner]!)) winner = key;
  }
  if (winner === null) return { index: 0, votes, agreement: null, detail: "No attempt gave an answer to vote on; attempt 1." };
  const index = keys.indexOf(winner);
  return { index, votes, agreement: votes[winner]! / attempts.length, detail: `Majority answer “${winner}” (${votes[winner]} of ${attempts.length}); earliest attempt with it (${index + 1}).` };
}

const sumOrNull = (values: readonly (number | null)[]): number | null =>
  values.every((value) => value !== null) ? values.reduce<number>((sum, value) => sum + value!, 0) : null;

/** Groups trajectories into units: one per case × model × condition × repetition. */
export function buildExperimentUnits(experiment: Pick<EvaluationExperiment, "baseline" | "candidate" | "budgets">, trajectories: readonly GradedTrajectory[]): ExperimentUnit[] {
  const groups = new Map<string, GradedTrajectory[]>();
  for (const entry of trajectories) {
    const key = JSON.stringify([entry.caseName, entry.model, entry.condition, entry.repetition]);
    groups.set(key, [...(groups.get(key) ?? []), entry]);
  }
  return [...groups.values()].map((group): ExperimentUnit => {
    const attempts = [...group].sort((left, right) => (left.attempt ?? 1) - (right.attempt ?? 1));
    const condition = attempts[0]!.condition === "baseline" ? experiment.baseline : experiment.candidate;
    if (!condition.attempts || attempts.length === 1) {
      const only = attempts[0]!;
      return { ...only, attempts: 1, selection: "single", selectedAttempt: only.attempt ?? 1, selectionDetail: "Single attempt.", votes: null, agreement: null, anyAttemptVerified: only.verifiedSuccess, attemptTranscripts: [only.transcriptSha256] };
    }
    const chosen = selectAttempt(condition, attempts);
    const selected = attempts[chosen.index]!;
    const totals = {
      totalTokens: sumOrNull(attempts.map((entry) => entry.totalTokens)),
      costUsd: sumOrNull(attempts.map((entry) => entry.costUsd)),
      durationMs: attempts.reduce((sum, entry) => sum + entry.durationMs, 0),
      toolCalls: attempts.reduce((sum, entry) => sum + entry.toolCalls.length, 0),
    };
    const budgets: BudgetOutcome[] = checkBudgets(condition.attempts.budgets ?? experiment.budgets, totals);
    const withinBudget = budgets.every((budget) => budget.result === "within");
    return {
      ...selected,
      totalTokens: totals.totalTokens,
      costUsd: totals.costUsd,
      durationMs: totals.durationMs,
      inputTokens: sumOrNull(attempts.map((entry) => entry.inputTokens)),
      outputTokens: sumOrNull(attempts.map((entry) => entry.outputTokens)),
      invalid: attempts.every((entry) => entry.invalid),
      budgets,
      withinBudget,
      successWithinBudget: selected.verifiedSuccess && withinBudget,
      attempts: attempts.length,
      selection: condition.attempts.select,
      selectedAttempt: selected.attempt ?? chosen.index + 1,
      selectionDetail: chosen.detail,
      votes: chosen.votes,
      agreement: chosen.agreement,
      anyAttemptVerified: attempts.some((entry) => entry.verifiedSuccess),
      attemptTranscripts: attempts.map((entry) => entry.transcriptSha256),
    };
  });
}
