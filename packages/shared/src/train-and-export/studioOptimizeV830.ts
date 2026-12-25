import { z } from "zod";
import { benchmarkIdSchema } from "./studioBenchmarkRow2818.js";

/**
 * One-click Optimize (v830, specs/one-click-optimize-v830.md). Pure: the request, the saved record and the rule that
 * keeps the fastest variant whose benchmark score equals or beats the original's.
 */
export const OPTIMIZE_VARIANTS = {
  uniform8: { label: "8-bit", method: "uniform", bits: 8 },
  uniform6: { label: "6-bit", method: "uniform", bits: 6 },
  uniform4: { label: "4-bit", method: "uniform", bits: 4 },
  oq5: { label: "oQ5", method: "oq", bits: 5, oqLevel: "5" },
  oq4: { label: "oQ4", method: "oq", bits: 4, oqLevel: "4" },
  oq35: { label: "oQ3.5", method: "oq", bits: 3, oqLevel: "3.5" },
} as const;
export type OptimizeVariantId = keyof typeof OPTIMIZE_VARIANTS;
export const optimizeVariantIdSchema = z.enum(Object.keys(OPTIMIZE_VARIANTS) as [OptimizeVariantId, ...OptimizeVariantId[]]);
export const DEFAULT_OPTIMIZE_VARIANTS: readonly OptimizeVariantId[] = ["uniform8", "oq5", "uniform4", "oq4"];
export const ORIGINAL_VARIANT = "original";

export const optimizeRequestSchemas = [
  z.strictObject({
    op: z.literal("runOptimize"),
    model: z.string().min(1).max(2048),
    /** Prefix of the Library folders the variants are built into. */
    name: z.string().min(1).max(60).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/u, "Use letters, digits, '.', '_' and '-'."),
    benchmark: benchmarkIdSchema,
    rowsPath: z.string().min(1).max(4096).startsWith("/"),
    limit: z.number().int().min(1).max(200).default(40),
    variants: z.array(optimizeVariantIdSchema).min(1).max(Object.keys(OPTIMIZE_VARIANTS).length).default([...DEFAULT_OPTIMIZE_VARIANTS]),
    /** How many fewer correct rows than the original a variant may score and still count as equal (default 0). */
    margin: z.number().int().min(0).max(20).default(0),
    keepRejected: z.boolean().default(false),
  }),
  z.strictObject({ op: z.literal("listOptimizeRuns") }),
] as const;

export const optimizeMeasureSchema = z.object({
  variant: z.string().max(40),
  label: z.string().max(80),
  /** Absent for a variant that could not be built. */
  correct: z.number().int().nonnegative().optional(),
  total: z.number().int().nonnegative().optional(),
  tokensPerSecond: z.number().nonnegative().optional(),
  /** Prompt-processing rate on the same fixed prompts (row 2925: Optimize compares prefill as well as decode). */
  prefillTokensPerSecond: z.number().nonnegative().optional(),
  peakMemoryBytes: z.number().int().nonnegative().optional(),
  folderBytes: z.number().int().nonnegative().optional(),
  path: z.string().max(4096).optional(),
  error: z.string().max(2000).optional(),
});
export type OptimizeMeasure = z.infer<typeof optimizeMeasureSchema>;

export const optimizeRecordSchema = z.object({
  id: z.string().uuid(),
  at: z.number(),
  model: z.string().max(2048),
  benchmark: benchmarkIdSchema,
  rows: z.number().int().nonnegative(),
  margin: z.number().int().nonnegative(),
  chip: z.string().max(200),
  measures: z.array(optimizeMeasureSchema.extend({ verdict: z.enum(["kept", "faster-but-worse", "slower", "failed", "original"]), reason: z.string().max(500) })),
  winner: z.string().max(40),
  summary: z.string().max(1000),
  /** Folders this run built and deleted because they lost. */
  removed: z.array(z.string().max(4096)),
  /** Stages beyond quantization that are part of the plan but were not run in this version. */
  notRun: z.array(z.string().max(200)),
});
export type OptimizeRecord = z.infer<typeof optimizeRecordSchema>;

export const OPTIMIZE_NOT_RUN: readonly string[] = [
  "Drafter distillation (row 1690) and the user-session drafter (row 2765) are not chained in yet.",
  "Per-chip kernel tuning (row 2843) and the Tuner v2 quality suite (rows 2306, 2307) are not chained in yet.",
];

type Verdict = OptimizeRecord["measures"][number]["verdict"];

/**
 * Keeps the fastest variant whose score is at least the original's minus `margin` rows. Speeds within 2 % go to the
 * smaller folder. The original wins when nothing faster qualifies; a variant that failed to build never wins.
 */
export function chooseOptimized(measures: readonly OptimizeMeasure[], margin: number): { winner: string; verdicts: Record<string, { verdict: Verdict; reason: string }>; summary: string } {
  const original = measures.find((item) => item.variant === ORIGINAL_VARIANT);
  if (original?.correct === undefined || original.tokensPerSecond === undefined) throw new Error("The original model was not measured, so there is nothing to compare against.");
  const floor = original.correct - margin;
  const verdicts: Record<string, { verdict: Verdict; reason: string }> = { [ORIGINAL_VARIANT]: { verdict: "original", reason: `${original.correct} of ${original.total} correct at ${original.tokensPerSecond.toFixed(1)} tok/s.` } };
  const eligible: OptimizeMeasure[] = [original];
  for (const item of measures) {
    if (item.variant === ORIGINAL_VARIANT) continue;
    if (item.correct === undefined || item.tokensPerSecond === undefined) {
      verdicts[item.variant] = { verdict: "failed", reason: item.error ?? "It was not built or measured." };
    } else if (item.correct < floor) {
      verdicts[item.variant] = { verdict: "faster-but-worse", reason: `${item.correct} of ${item.total} correct is below ${floor} needed to match the original.` };
    } else {
      eligible.push(item);
    }
  }
  const bytes = (item: OptimizeMeasure) => item.folderBytes ?? Number.MAX_SAFE_INTEGER;
  // Row 2925: an optimized build must be faster at prompt processing too, so a decode-only win that loses prefill is not kept.
  const keepsPrefill = (item: OptimizeMeasure) => item.prefillTokensPerSecond === undefined || original.prefillTokensPerSecond === undefined ||
    item.prefillTokensPerSecond >= original.prefillTokensPerSecond * 0.98 - 1e-9;
  const faster = eligible.filter((item) => item.variant === ORIGINAL_VARIANT || (item.tokensPerSecond! > original.tokensPerSecond! && keepsPrefill(item)));
  const best = faster.reduce((a, b) => {
    const ratio = b.tokensPerSecond! / Math.max(a.tokensPerSecond!, 1e-9);
    if (ratio > 1.02) return b;
    if (ratio < 0.98) return a;
    return bytes(b) < bytes(a) ? b : a;
  });
  for (const item of eligible) {
    if (item.variant === ORIGINAL_VARIANT) continue;
    verdicts[item.variant] = item.variant === best.variant
      ? { verdict: "kept", reason: `${item.correct} of ${item.total} correct at ${item.tokensPerSecond!.toFixed(1)} tok/s${item.prefillTokensPerSecond !== undefined ? ` and ${item.prefillTokensPerSecond.toFixed(1)} tok/s prefill` : ""}, the fastest that matches the original.` }
      : !keepsPrefill(item)
        ? { verdict: "slower", reason: `${item.correct} of ${item.total} correct and ${item.tokensPerSecond!.toFixed(1)} tok/s decode, but prompt processing is slower than the original's.` }
        : item.tokensPerSecond! <= original.tokensPerSecond!
          ? { verdict: "slower", reason: `${item.correct} of ${item.total} correct but ${item.tokensPerSecond!.toFixed(1)} tok/s does not beat the original's ${original.tokensPerSecond!.toFixed(1)} tok/s.` }
          : { verdict: "slower", reason: `${item.correct} of ${item.total} correct at ${item.tokensPerSecond!.toFixed(1)} tok/s is not the fastest that qualifies.` };
  }
  const summary = best.variant === ORIGINAL_VARIANT
    ? `No variant matched the original's score (${original.correct} of ${original.total}) and ran faster on decode and prefill, so the original stays.`
    : `${best.label} keeps ${best.correct} of ${best.total} (original ${original.correct}) at ${best.tokensPerSecond!.toFixed(1)} tok/s decode${best.prefillTokensPerSecond !== undefined ? ` and ${best.prefillTokensPerSecond.toFixed(1)} tok/s prefill` : ""}, ${(best.tokensPerSecond! / original.tokensPerSecond).toFixed(2)}x the original.`;
  return { winner: best.variant, verdicts, summary };
}
