/**
 * Distributions, not single draws (row 2744). Ported from the owner's earlier project's measurement rule: the
 * composer's quality moved by +-0.02 and a seed base by +-0.6, more than most code changes, and an early
 * "regress" verdict was CPU contention. A comparison of a stochastic pipeline needs repeated paired draws
 * and reports the distribution; one draw cannot keep or revert a change.
 */
export const MIN_PAIRED_DRAWS = 3;

export interface Distribution {
  n: number;
  mean: number;
  sd: number;
  min: number;
  max: number;
}

export function summarizeDraws(draws: readonly number[]): Distribution {
  const n = draws.length;
  if (n === 0) return { n: 0, mean: Number.NaN, sd: Number.NaN, min: Number.NaN, max: Number.NaN };
  const mean = draws.reduce((sum, value) => sum + value, 0) / n;
  const variance = n > 1 ? draws.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (n - 1) : 0;
  return { n, mean, sd: Math.sqrt(variance), min: Math.min(...draws), max: Math.max(...draws) };
}

// Two-sided 95% Student-t critical values for df 1..30 (beyond that, 1.96).
const T95 = [12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228, 2.201, 2.179, 2.16, 2.145, 2.131, 2.12, 2.11, 2.101, 2.093, 2.086, 2.08, 2.074, 2.069, 2.064, 2.06, 2.056, 2.052, 2.048, 2.045, 2.042];

export type ComparisonVerdict = "better" | "worse" | "inconclusive" | "single_draw";

export interface PairedComparison {
  verdict: ComparisonVerdict;
  /** Treatment minus baseline, per pair. */
  differences: Distribution;
  /** 95% interval of the mean difference; absent with fewer than the minimum draws. */
  interval?: [number, number];
  /** Why the verdict is not a decision, when it is not. */
  note?: string;
}

/**
 * Compares paired draws (baseline[i] and treatment[i] measured under the same conditions). A decision
 * ("better" or "worse", for a higher-is-better metric) needs at least `MIN_PAIRED_DRAWS` pairs and a 95%
 * interval of the mean difference that excludes zero; fewer pairs are a "single_draw" and never a decision.
 */
export function comparePaired(baseline: readonly number[], treatment: readonly number[]): PairedComparison {
  if (baseline.length !== treatment.length) throw new Error("Paired draws need the same number of baseline and treatment values.");
  const differences = summarizeDraws(treatment.map((value, index) => value - baseline[index]!));
  if (differences.n < MIN_PAIRED_DRAWS) {
    return { verdict: "single_draw", differences, note: `${differences.n} paired draw${differences.n === 1 ? "" : "s"}: at least ${MIN_PAIRED_DRAWS} are needed before a change is kept or reverted.` };
  }
  const critical = T95[differences.n - 2] ?? 1.96;
  const half = critical * (differences.sd / Math.sqrt(differences.n));
  const interval: [number, number] = [differences.mean - half, differences.mean + half];
  const verdict: ComparisonVerdict = interval[0] > 0 ? "better" : interval[1] < 0 ? "worse" : "inconclusive";
  return { verdict, differences, interval, ...(verdict === "inconclusive" ? { note: "The interval of the difference includes zero." } : {}) };
}
