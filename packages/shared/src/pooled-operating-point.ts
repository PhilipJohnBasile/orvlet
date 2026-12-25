/** Pooled multi-seed operating point (row 2733): mean over >=3 seed bases with a t-interval; gates from the pooled lower bound. */
export const MIN_SEEDS = 3;
const T975 = [0, 12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228, 2.201, 2.179, 2.16, 2.145, 2.131, 2.12, 2.11, 2.101, 2.093, 2.086];

export type OperatingPoint =
  | { status: "pooled"; seeds: number; mean: number; lower: number; upper: number; holdGate: number }
  | { status: "draw"; seeds: number; value: number; reason: string };

export function poolSeeds(seedMeans: readonly number[]): OperatingPoint {
  const n = seedMeans.length;
  if (n < MIN_SEEDS) {
    return { status: "draw", seeds: n, value: seedMeans[0] ?? Number.NaN, reason: `Only ${n} seed base(s); fewer than ${MIN_SEEDS} is a single draw, not an operating point, and cannot set a gate.` };
  }
  const mean = seedMeans.reduce((s, v) => s + v, 0) / n;
  const sd = Math.sqrt(seedMeans.reduce((s, v) => s + (v - mean) ** 2, 0) / (n - 1));
  const t = T975[n - 1] ?? 1.96;
  const half = t * sd / Math.sqrt(n);
  return { status: "pooled", seeds: n, mean, lower: mean - half, upper: mean + half, holdGate: mean - half };
}

/** A regression hold passes when the new pooled mean is not below the recorded hold gate. */
export function holdsGate(point: OperatingPoint, candidateMean: number): boolean {
  return point.status === "pooled" && candidateMean >= point.holdGate;
}
