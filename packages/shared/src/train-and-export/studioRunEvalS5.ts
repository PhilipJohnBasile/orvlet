import { z } from "zod";
import { overlapReward } from "./studioAsyncRlRow2821.js";

/** Evals tied to runs (Studio S-5, specs/studio.md): the base model against a run's adapter on held-out examples. Pure. */
export const RUN_EVAL_MAX_ROWS = 40;
const adapterId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/u);

export const runEvalRequestSchemas = [
  z.strictObject({
    op: z.literal("evaluateAgainstBase"),
    adapterId,
    rowsPath: z.string().min(1).max(4096).startsWith("/"),
    count: z.number().int().min(2).max(RUN_EVAL_MAX_ROWS).default(12),
    maxTokens: z.number().int().min(8).max(256).default(96),
  }),
  z.strictObject({ op: z.literal("listRunEvals"), adapterId: adapterId.optional() }),
] as const;
export type EvaluateAgainstBaseRequest = z.infer<(typeof runEvalRequestSchemas)[0]>;

const example = z.object({ prompt: z.string(), reference: z.string(), base: z.string(), adapter: z.string(), baseScore: z.number(), adapterScore: z.number() });
export const runEvalRecordSchema = z.object({
  id: z.string().uuid(),
  at: z.number(),
  adapterId,
  baseModel: z.string(),
  rowsSHA256: z.string().regex(/^[0-9a-f]{64}$/u),
  rows: z.number().int(),
  baseScore: z.number(),
  adapterScore: z.number(),
  /** adapter minus base, in points of token-overlap F1 (0 to 100). */
  deltaPoints: z.number(),
  /** Standard error of the paired difference, in points. */
  noisePoints: z.number(),
  verdict: z.enum(["better", "worse", "not-clear"]),
  examples: z.array(example).max(5),
});
export type RunEvalRecord = z.infer<typeof runEvalRecordSchema>;

/** Scores one pair of answers against the reference, in [0, 1]. */
export const scoreAnswer = (answer: string, reference: string): number => overlapReward(answer, reference);

/** Paired comparison: the mean difference, its standard error, and a verdict that needs more than two standard errors. */
export function compareRunScores(pairs: ReadonlyArray<{ base: number; adapter: number }>): Pick<RunEvalRecord, "baseScore" | "adapterScore" | "deltaPoints" | "noisePoints" | "verdict"> {
  const n = Math.max(1, pairs.length);
  const base = pairs.reduce((sum, pair) => sum + pair.base, 0) / n;
  const adapter = pairs.reduce((sum, pair) => sum + pair.adapter, 0) / n;
  const diffs = pairs.map((pair) => pair.adapter - pair.base);
  const mean = diffs.reduce((sum, value) => sum + value, 0) / n;
  const variance = pairs.length > 1 ? diffs.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (pairs.length - 1) : 0;
  const delta = Math.round((adapter - base) * 1000) / 10;
  const noise = Math.round(Math.sqrt(variance / n) * 1000) / 10;
  const verdict = delta > 2 * noise && delta > 0 ? "better" : delta < -2 * noise && delta < 0 ? "worse" : "not-clear";
  return { baseScore: base, adapterScore: adapter, deltaPoints: delta, noisePoints: noise, verdict };
}

export function describeRunEval(record: RunEvalRecord): string[] {
  const word = { better: "The adapter is better than the base model on these examples.", worse: "The adapter is worse than the base model on these examples.", "not-clear": "The adapter is not clearly different from the base model on these examples." }[record.verdict];
  return [
    `Base model ${(record.baseScore * 100).toFixed(1)}, adapter ${(record.adapterScore * 100).toFixed(1)} (token overlap with your reference answers, out of 100, on ${record.rows} examples).`,
    `Difference ${record.deltaPoints >= 0 ? "+" : ""}${record.deltaPoints.toFixed(1)} points, give or take ${record.noisePoints.toFixed(1)}.`,
    word,
  ];
}
