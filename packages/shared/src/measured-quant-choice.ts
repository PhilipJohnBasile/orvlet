// Measured quantization choice (row 2615, specs/measured-quant-choice.md). Pure: it ranks quantizations
// of one model family from numbers that were measured on a Mac and recorded in a receipt. It never
// estimates a number, and with fewer than two measured runs it recommends nothing.
import { z } from "zod";

export const measuredQuantRunSchema = z
  .object({
    repositoryId: z.string().trim().min(1).max(300),
    /** Label shown to the user, e.g. "4-bit" or "oQ4e". */
    quantization: z.string().trim().min(1).max(40),
    sizeBytes: z.number().int().positive(),
    decodeTokensPerSecond: z.number().positive(),
    codingPassed: z.number().int().nonnegative(),
    codingTotal: z.number().int().positive(),
    /** Receipt file the numbers come from, relative to the repository root. */
    receipt: z.string().trim().min(1).max(300),
  })
  .strict()
  .refine((run) => run.codingPassed <= run.codingTotal, "codingPassed cannot exceed codingTotal");
export type MeasuredQuantRun = z.infer<typeof measuredQuantRunSchema>;

export const measuredQuantFamilySchema = z
  .object({
    family: z.string().trim().min(1).max(120),
    measuredOn: z.object({ chip: z.string().trim().min(1).max(120), ramBytes: z.number().int().positive(), date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u) }).strict(),
    /** Plain statement of what was not measured, shown with the numbers. */
    limits: z.string().trim().min(1).max(600),
    runs: z.array(measuredQuantRunSchema).min(1).max(12),
  })
  .strict();
export type MeasuredQuantFamily = z.infer<typeof measuredQuantFamilySchema>;

export interface MeasuredQuantChoice {
  recommended: MeasuredQuantRun;
  /** Why this run: names the coding bar and the speed it beat. */
  reason: string;
  /** Runs that were fast enough to consider but below the coding bar. */
  belowBar: MeasuredQuantRun[];
}

const codingFraction = (run: MeasuredQuantRun) => run.codingPassed / run.codingTotal;

/**
 * The fastest quantization whose fixed coding check is within one case of the best measured one.
 * Ties on speed (within 2 %) go to the smaller download. Fewer than two runs: no choice.
 */
export function recommendMeasuredQuant(family: MeasuredQuantFamily): MeasuredQuantChoice | undefined {
  const runs = family.runs;
  if (runs.length < 2) return undefined;
  const best = Math.max(...runs.map(codingFraction));
  const slack = 1 / Math.max(...runs.map((run) => run.codingTotal));
  const bar = best - slack;
  const eligible = runs.filter((run) => codingFraction(run) >= bar - 1e-9);
  const fastest = Math.max(...eligible.map((run) => run.decodeTokensPerSecond));
  const near = eligible.filter((run) => run.decodeTokensPerSecond >= fastest * 0.98);
  const recommended = [...near].sort((a, b) => a.sizeBytes - b.sizeBytes)[0]!;
  const belowBar = runs.filter((run) => !eligible.includes(run));
  const percent = (value: number) => `${Math.round(value * 100)}%`;
  const reason =
    `${recommended.quantization} decodes at ${recommended.decodeTokensPerSecond.toFixed(1)} tok/s and passed ` +
    `${recommended.codingPassed} of ${recommended.codingTotal} coding checks; the best measured result was ${percent(best)}, ` +
    `and a quantization is only considered within one check of it.`;
  return { recommended, reason, belowBar };
}

/** The measured family whose runs include this repository, if any. */
export function measuredQuantFamilyForRepository(
  families: readonly MeasuredQuantFamily[],
  repositoryId: string,
): MeasuredQuantFamily | undefined {
  const wanted = repositoryId.toLowerCase();
  return families.find((family) => family.runs.some((run) => run.repositoryId.toLowerCase() === wanted));
}
