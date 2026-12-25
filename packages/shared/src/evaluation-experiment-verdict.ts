/**
 * Keep-or-revert verdict of a prompt experiment from repeated paired draws, not one draw (row 2744, specs/trace-evaluation-experiments.md
 * "Verdict"): each repetition is one paired draw (the whole suite under baseline and under candidate, same conditions), and a decision needs
 * at least `MIN_PAIRED_DRAWS` repetitions and a 95% interval of the mean difference that excludes zero. Fewer repetitions are a "single_draw".
 */
import type { GradedTrajectory } from "./evaluation-experiment-grading.js";
import { comparePaired, type ComparisonVerdict } from "./measurement-discipline.js";
import { holdsGate, poolSeeds } from "./pooled-operating-point.js";

export interface ExperimentVerdict {
  verdict: ComparisonVerdict;
  /** Paired draws behind the verdict: repetitions that ran under both conditions. */
  draws: number;
  /** Mean per-repetition success rate within budget of each condition. */
  baselineRate: number | null;
  candidateRate: number | null;
  meanDifference: number | null;
  /** 95% interval of the mean difference; absent with too few draws. */
  interval?: [number, number];
  note?: string;
  /**
   * Hold gate (row 2733): the lower bound of the 95% interval of the baseline's pooled success rate over its repetitions (each a seed
   * base), clamped to [0, 1]; null with fewer than 3 repetitions, when the baseline is a single draw and no gate exists.
   */
  holdGate: number | null;
  /** Whether the candidate's mean success rate is at or above the gate; null without a gate. */
  candidateHoldsGate: boolean | null;
}

const rate = (entries: readonly GradedTrajectory[]): number => entries.filter((entry) => entry.successWithinBudget).length / entries.length;

export function experimentVerdicts(trajectories: readonly GradedTrajectory[]): Record<string, ExperimentVerdict> {
  const valid = trajectories.filter((entry) => !entry.invalid);
  const result: Record<string, ExperimentVerdict> = {};
  for (const model of new Set(valid.map((entry) => entry.model))) {
    const ofModel = valid.filter((entry) => entry.model === model);
    const repetitions = [...new Set(ofModel.map((entry) => entry.repetition))].sort((left, right) => left - right);
    const baseline: number[] = [];
    const candidate: number[] = [];
    for (const repetition of repetitions) {
      const base = ofModel.filter((entry) => entry.repetition === repetition && entry.condition === "baseline");
      const cand = ofModel.filter((entry) => entry.repetition === repetition && entry.condition === "candidate");
      if (base.length === 0 || cand.length === 0) continue;
      baseline.push(rate(base));
      candidate.push(rate(cand));
    }
    const compared = comparePaired(baseline, candidate);
    const mean = (values: readonly number[]) => (values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length);
    const pooled = poolSeeds(baseline);
    const holdGate = pooled.status === "pooled" ? Math.min(1, Math.max(0, pooled.holdGate)) : null;
    const candidateMean = mean(candidate);
    result[model] = {
      holdGate,
      candidateHoldsGate: holdGate === null || candidateMean === null ? null : holdsGate({ ...(pooled as Extract<typeof pooled, { status: "pooled" }>), holdGate }, candidateMean),
      verdict: compared.verdict,
      draws: baseline.length,
      baselineRate: mean(baseline),
      candidateRate: mean(candidate),
      meanDifference: baseline.length === 0 ? null : compared.differences.mean,
      ...(compared.interval ? { interval: compared.interval } : {}),
      ...(compared.note ? { note: compared.note } : {}),
    };
  }
  return result;
}

/** One report line for a model: the verdict and why it is or is not a decision. */
export function describeExperimentVerdict(model: string, entry: ExperimentVerdict): string {
  const pct = (value: number | null) => (value === null ? "—" : `${Math.round(value * 100)}%`);
  const rates = `baseline ${pct(entry.baselineRate)}, candidate ${pct(entry.candidateRate)} over ${entry.draws} paired draw${entry.draws === 1 ? "" : "s"}`;
  const gate = entry.holdGate === null
    ? " No hold gate: the baseline needs at least 3 repetitions."
    : ` Hold gate ${pct(entry.holdGate)} (lower bound of the baseline's pooled 95% interval): the candidate ${entry.candidateHoldsGate ? "holds" : "is below"} it.`;
  if (entry.verdict === "single_draw") return `${model}: no verdict (${rates}). ${entry.note ?? ""}${gate}`.trim();
  const interval = entry.interval ? ` 95% interval of the difference ${(entry.interval[0] * 100).toFixed(0)} to ${(entry.interval[1] * 100).toFixed(0)} points.` : "";
  return `${model}: ${entry.verdict} (${rates}).${interval}${entry.note ? ` ${entry.note}` : ""}${gate}`;
}
