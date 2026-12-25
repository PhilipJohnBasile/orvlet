// SPDX-License-Identifier: Apache-2.0
// Row 2798 (specs/difficulty-banding-row2798.md): band training samples easy/medium/hard by a verifier pass rate.
import { z } from "zod";
import { VerifierAuditReportSchema, VerifierRefusedError, type VerifierAuditReport } from "./verifierAuditRows2796-2797.js";

export type DifficultyBand = "easy" | "medium" | "hard";
export interface BandThresholds { easyMin: number; hardMax: number }
export const DEFAULT_BAND_THRESHOLDS: BandThresholds = { easyMin: 0.8, hardMax: 0.3 };
export interface SampleScore { id: string; attempts: number; passes: number }

export const SampleScoreSchema = z.object({
  id: z.string().min(1), attempts: z.number().int().min(0), passes: z.number().int().min(0),
}).refine((v) => v.passes <= v.attempts, "passes cannot exceed attempts");

const RATE = z.number().min(0).max(1);
export const HeldOutComparisonSchema = z.object({
  name: z.string().min(1), trainSize: z.number().int().min(0),
  heldOutBefore: RATE, heldOutAfter: RATE, delta: z.number(), heldOutSize: z.number().int().min(1),
});
export type HeldOutComparison = z.infer<typeof HeldOutComparisonSchema>;

const BandStatsSchema = z.object({ size: z.number().int().min(0), meanPassRate: RATE.nullable() });
export const DifficultyBandReportSchema = z.object({
  k: z.number().int().min(1).nullable(),
  easyMin: RATE, hardMax: RATE,
  total: z.number().int().min(0), unscored: z.number().int().min(0),
  bands: z.object({ easy: BandStatsSchema, medium: BandStatsSchema, hard: BandStatsSchema }),
  hardWithZeroPasses: z.number().int().min(0),
  verifierAudit: VerifierAuditReportSchema.nullable(),
  heldOut: z.array(HeldOutComparisonSchema),
});
export type DifficultyBandReport = z.infer<typeof DifficultyBandReportSchema>;
export const parseDifficultyBandReport = (value: unknown): DifficultyBandReport => DifficultyBandReportSchema.parse(value);

export interface BandedSample { id: string; attempts: number; passes: number; passRate: number | null; band: DifficultyBand | null }
export interface BandingResult { samples: BandedSample[]; report: DifficultyBandReport }

export function validateThresholds(t: BandThresholds): void {
  if (!(t.hardMax >= 0 && t.easyMin <= 1 && t.hardMax < t.easyMin)) {
    throw new RangeError("thresholds must satisfy 0 <= hardMax < easyMin <= 1");
  }
}

export function bandForRate(rate: number, t: BandThresholds = DEFAULT_BAND_THRESHOLDS): DifficultyBand {
  validateThresholds(t);
  if (rate >= t.easyMin) return "easy";
  if (rate <= t.hardMax) return "hard";
  return "medium";
}

/** Band every scored sample. An unusable audit (row 2796) refuses; no audit is recorded as null. */
export function bandSamples(
  scores: readonly SampleScore[],
  options: { thresholds?: BandThresholds; audit?: VerifierAuditReport | null; heldOut?: readonly HeldOutComparison[] } = {},
): BandingResult {
  const t = options.thresholds ?? DEFAULT_BAND_THRESHOLDS;
  validateThresholds(t);
  const audit = options.audit ?? null;
  if (audit && !audit.usable) throw new VerifierRefusedError(audit);
  const ids = new Set<string>();
  const samples: BandedSample[] = scores.map((raw) => {
    const s = SampleScoreSchema.parse(raw);
    if (ids.has(s.id)) throw new Error(`duplicate sample id ${s.id}`);
    ids.add(s.id);
    if (s.attempts === 0) return { ...s, passRate: null, band: null };
    const passRate = s.passes / s.attempts;
    return { ...s, passRate, band: bandForRate(passRate, t) };
  });
  const stats = (band: DifficultyBand) => {
    const rows = samples.filter((s) => s.band === band);
    const mean = rows.length ? rows.reduce((a, s) => a + (s.passRate ?? 0), 0) / rows.length : null;
    return { size: rows.length, meanPassRate: mean };
  };
  const attemptCounts = [...new Set(samples.filter((s) => s.band).map((s) => s.attempts))];
  const report: DifficultyBandReport = {
    k: attemptCounts.length === 1 ? attemptCounts[0]! : null,
    easyMin: t.easyMin, hardMax: t.hardMax, total: samples.length,
    unscored: samples.filter((s) => s.band === null).length,
    bands: { easy: stats("easy"), medium: stats("medium"), hard: stats("hard") },
    hardWithZeroPasses: samples.filter((s) => s.band === "hard" && s.passes === 0).length,
    verifierAudit: audit, heldOut: [...(options.heldOut ?? [])],
  };
  return { samples, report: DifficultyBandReportSchema.parse(report) };
}

/** Rows whose band is requested, original order. Unscored rows are never selected. */
export function selectBand<R extends { id: string }>(rows: readonly R[], banded: readonly BandedSample[], bands: readonly DifficultyBand[]): R[] {
  const wanted = new Set<DifficultyBand>(bands);
  const keep = new Set(banded.filter((b) => b.band !== null && wanted.has(b.band)).map((b) => b.id));
  return rows.filter((r) => keep.has(r.id));
}

export function heldOutComparison(name: string, trainSize: number, before: number, after: number, heldOutSize: number): HeldOutComparison {
  return HeldOutComparisonSchema.parse({ name, trainSize, heldOutBefore: before, heldOutAfter: after, delta: after - before, heldOutSize });
}
