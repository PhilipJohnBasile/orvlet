// Presentation model of Settings → Evaluations (specs/evaluations.md). Pure functions.
import { isRemoteWorkspaceIdentity } from "@orvlet/shared";
import type { EvaluationResult, EvaluationRunDetail } from "@orvlet/shared/evaluations";

export type EvaluationUnavailableReason = "noProject" | "conversation" | "remote";

export function evaluationWorkspaceUnavailableReason(input: {
  workspacePath?: string | null;
  workspaceIdentity?: string | null;
  workspacePurpose?: "project" | "conversation";
}): EvaluationUnavailableReason | null {
  if (!input.workspacePath?.trim()) return "noProject";
  if (input.workspacePurpose === "conversation") return "conversation";
  const identity = input.workspaceIdentity?.trim();
  if (identity && (identity !== input.workspacePath || isRemoteWorkspaceIdentity(identity))) {
    return "remote";
  }
  return null;
}

export interface EvaluationTableCell {
  result: EvaluationResult;
  /** 1-based position of the result in its run (judge scores refer to it). */
  seq: number;
  /** The first failed assertion or the error, for results that did not pass. */
  failure: string | null;
}

export interface EvaluationTable {
  models: string[];
  rows: Array<{ caseName: string; cells: Array<EvaluationTableCell | null> }>;
}

function failureOf(result: EvaluationResult): string | null {
  if (result.status === "passed") return null;
  if (result.error) return result.error;
  const failed = result.assertions.find((assertion) => !assertion.passed);
  if (!failed) return null;
  const detail = failed.detail?.split("\n").find((line) => line.trim().length > 0);
  return detail ? `${failed.description}: ${detail}` : failed.description;
}

/** One row per case, one column per model, in the order the run named them. */
export function buildEvaluationTable(run: EvaluationRunDetail): EvaluationTable {
  const models = [...run.models];
  for (const result of run.results) if (!models.includes(result.model)) models.push(result.model);
  const caseNames = [...run.cases];
  for (const result of run.results) if (!caseNames.includes(result.caseName)) caseNames.push(result.caseName);
  return {
    models,
    rows: caseNames.map((caseName) => ({
      caseName,
      cells: models.map((model) => {
        const index = run.results.findLastIndex(
          (candidate) => candidate.caseName === caseName && candidate.model === model,
        );
        const result = index >= 0 ? run.results[index] : undefined;
        return result ? { result, seq: index + 1, failure: failureOf(result) } : null;
      }),
    })),
  };
}

export function formatEvaluationDuration(ms: number): string {
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return `${minutes} m ${seconds} s`;
}

/** "Clarity 8/10 ✓", "Clarity 3/10 ✗" or "Clarity: error" (specs/post-run-model-scorers.md). */
export function formatJudgeScore(score: {
  scorerName: string;
  status: "scored" | "error";
  score: number | null;
  scaleMax: number;
  passed: boolean | null;
}): string {
  if (score.status !== "scored" || score.score === null) return `${score.scorerName}: error`;
  const value = Number.isInteger(score.score) ? String(score.score) : score.score.toFixed(1);
  return `${score.scorerName} ${value}/${score.scaleMax} ${score.passed ? "✓" : "✗"}`;
}
