// The adoption gate and report of a baseline/candidate evaluation
// (specs/reviewed-agent-improvement.md, "Evaluate").
import type { EvaluationResult } from "@orvlet/shared/evaluations";
import type { ImprovementEvaluation, ImprovementGate } from "./improvement-schema.js";

const DETERMINATE = new Set<EvaluationResult["status"]>(["passed", "failed", "timeout"]);

function key(result: Pick<EvaluationResult, "caseName" | "model">): string {
  return `${result.caseName}\u0000${result.model}`;
}

export function decideImprovementGate(input: {
  regressionCaseName: string;
  heldOutNames: readonly string[];
  models: readonly string[];
  baseline: readonly EvaluationResult[];
  candidate: readonly EvaluationResult[];
}): ImprovementGate {
  const reasons: string[] = [];
  const baseline = new Map(input.baseline.map((result) => [key(result), result]));
  const candidate = new Map(input.candidate.map((result) => [key(result), result]));
  const expected = [input.regressionCaseName, ...input.heldOutNames].flatMap((caseName) =>
    input.models.map((model) => ({ caseName, model })),
  );
  for (const entry of expected) {
    for (const [label, results] of [["baseline", baseline], ["candidate", candidate]] as const) {
      const result = results.get(key(entry));
      if (!result) reasons.push(`No ${label} result for ${entry.caseName} with ${entry.model}.`);
      else if (!DETERMINATE.has(result.status)) {
        reasons.push(`The ${label} result for ${entry.caseName} with ${entry.model} is ${result.status}; the evaluation is inconclusive.`);
      }
    }
  }
  const passed = (results: Map<string, EvaluationResult>, caseName: string, model: string) =>
    results.get(key({ caseName, model }))?.status === "passed";
  let regressionBaseline = 0;
  let regressionCandidate = 0;
  for (const model of input.models) {
    if (passed(baseline, input.regressionCaseName, model)) {
      regressionBaseline += 1;
      reasons.push(`The baseline already passes the regression case with ${model}; the change shows no measured improvement.`);
    }
    if (passed(candidate, input.regressionCaseName, model)) regressionCandidate += 1;
    else reasons.push(`The candidate does not pass the regression case with ${model}.`);
  }
  let heldOutBaseline = 0;
  let heldOutCandidate = 0;
  const regressions: string[] = [];
  for (const caseName of input.heldOutNames) {
    for (const model of input.models) {
      const before = passed(baseline, caseName, model);
      const after = passed(candidate, caseName, model);
      if (before) heldOutBaseline += 1;
      if (after) heldOutCandidate += 1;
      if (before && !after) regressions.push(`${caseName} / ${model}`);
    }
  }
  for (const regression of regressions) reasons.push(`Held-out regression: ${regression} passed in the baseline but not in the candidate.`);
  return {
    passed: reasons.length === 0,
    reasons,
    regression: { baseline: regressionBaseline, candidate: regressionCandidate, total: input.models.length },
    heldOut: {
      baseline: heldOutBaseline,
      candidate: heldOutCandidate,
      total: input.heldOutNames.length * input.models.length,
      regressions,
    },
  };
}

export function conditionTotals(results: readonly EvaluationResult[]): ImprovementEvaluation["totals"]["baseline"] {
  const tokens = results.map((result) => result.totalTokens);
  const priced = results.filter((result) => result.costUsd !== null);
  return {
    passed: results.filter((result) => result.status === "passed").length,
    results: results.length,
    totalTokens: tokens.length > 0 && tokens.every((value) => value !== null) ? tokens.reduce<number>((sum, value) => sum + value!, 0) : null,
    pricedCostUsd: priced.length > 0 ? priced.reduce((sum, result) => sum + result.costUsd!, 0) : null,
    unpricedResults: results.length - priced.length,
    durationMs: results.reduce((sum, result) => sum + result.durationMs, 0),
  };
}

function formatTotals(label: string, totals: ImprovementEvaluation["totals"]["baseline"]): string {
  const cost = totals.pricedCostUsd === null ? "unknown" : `$${totals.pricedCostUsd.toFixed(4)}`;
  const unpriced = totals.unpricedResults > 0 ? ` (${totals.unpricedResults} unpriced)` : "";
  const tokens = totals.totalTokens === null ? "unknown" : String(totals.totalTokens);
  return `${label}: ${totals.passed}/${totals.results} passed, ${tokens} tokens, cost ${cost}${unpriced}, ${(totals.durationMs / 1000).toFixed(1)} s`;
}

export function formatImprovementEvaluation(evaluation: ImprovementEvaluation, regressionCaseName: string): string {
  const baseline = new Map(evaluation.baseline.map((result) => [key(result), result]));
  const rows = evaluation.candidate.map((result) => {
    const before = baseline.get(key(result))?.status ?? "missing";
    const role = result.caseName === regressionCaseName ? "regression" : "held-out";
    const change = before === result.status ? "" : "  (changed)";
    return `  ${role.padEnd(10)}  ${result.caseName} / ${result.model}: baseline ${before}, candidate ${result.status}${change}`;
  });
  const { gate } = evaluation;
  return [
    `Evaluation ${evaluation.sequence} of ${evaluation.id}`,
    ...rows,
    "",
    `Regression case: baseline ${gate.regression.baseline}/${gate.regression.total}, candidate ${gate.regression.candidate}/${gate.regression.total} passed.`,
    `Held-out cases: baseline ${gate.heldOut.baseline}/${gate.heldOut.total}, candidate ${gate.heldOut.candidate}/${gate.heldOut.total} passed.`,
    formatTotals("Baseline", evaluation.totals.baseline),
    formatTotals("Candidate", evaluation.totals.candidate),
    gate.passed ? "Gate: passed. The change may be adopted with: orvlet improve adopt <id> --approve --reviewer <name>" : "Gate: not passed.",
    ...gate.reasons.map((reason) => `  - ${reason}`),
    "",
  ].join("\n");
}
