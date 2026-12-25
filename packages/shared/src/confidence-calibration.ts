// Per-model calibration of the token-probability confidence (specs/confidence-aware-handoff.md,
// "Calibration"): advisor verdicts on answers with a known confidence turn a raw token probability
// into an estimated share of answers the reviewer accepted. Pure: the file lives in
// `confidence-calibration-node.ts`.
import { z } from "zod";

export const CALIBRATION_MIN_EVIDENCE = 20;
export const CALIBRATION_MIN_BIN_EVIDENCE = 5;
export const CALIBRATION_BINS = 10;
export const CALIBRATION_MAX_ENTRIES = 2_000;

export const calibrationEntrySchema = z
  .object({
    at: z.number().int().nonnegative(),
    confidence: z.number().min(0).max(1),
    ok: z.boolean(),
  })
  .strict();
export type CalibrationEntry = z.infer<typeof calibrationEntrySchema>;

/** The provider-metadata key the adapter writes (`providerMetadata.orvletTokenConfidence`). */
export const TOKEN_CONFIDENCE_METADATA_KEY = "orvletTokenConfidence";

export interface TokenConfidenceSummary {
  tokens: number;
  meanLogprob: number;
  /** Geometric mean token probability, 0–1. */
  confidence: number;
  lowTokens: number;
}

const tokenConfidenceSchema = z
  .object({
    tokens: z.number().int().positive(),
    meanLogprob: z.number().finite().max(0),
    confidence: z.number().min(0).max(1),
    lowTokens: z.number().int().nonnegative(),
  })
  .strict();

/** The step's confidence signal from its provider metadata; undefined when absent or malformed. */
export function readTokenConfidenceMetadata(providerMetadata: unknown): TokenConfidenceSummary | undefined {
  if (providerMetadata === null || typeof providerMetadata !== "object") return undefined;
  const parsed = tokenConfidenceSchema.safeParse((providerMetadata as Record<string, unknown>)[TOKEN_CONFIDENCE_METADATA_KEY]);
  return parsed.success ? parsed.data : undefined;
}

export interface ConfidenceEstimate {
  estimate: number;
  calibrated: boolean;
  /** Entries the estimate used: the bin's count when calibrated, else 0. */
  evidence: number;
}

function binOf(confidence: number): number {
  return Math.min(CALIBRATION_BINS - 1, Math.max(0, Math.floor(confidence * CALIBRATION_BINS)));
}

/**
 * The step's estimate: the Laplace-smoothed share of accepted answers in the confidence's bin when
 * the model has enough evidence overall and in that bin; otherwise the raw confidence.
 */
export function estimateConfidence(confidence: number, entries: readonly CalibrationEntry[]): ConfidenceEstimate {
  if (entries.length < CALIBRATION_MIN_EVIDENCE) return { estimate: confidence, calibrated: false, evidence: 0 };
  const bin = binOf(confidence);
  let count = 0;
  let ok = 0;
  for (const entry of entries) {
    if (binOf(entry.confidence) !== bin) continue;
    count += 1;
    if (entry.ok) ok += 1;
  }
  if (count < CALIBRATION_MIN_BIN_EVIDENCE) return { estimate: confidence, calibrated: false, evidence: 0 };
  return { estimate: (ok + 1) / (count + 2), calibrated: true, evidence: count };
}

/** Parses the file's lines; invalid lines are skipped, the newest CALIBRATION_MAX_ENTRIES kept. */
export function parseCalibrationLines(text: string): CalibrationEntry[] {
  const entries: CalibrationEntry[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = calibrationEntrySchema.safeParse(JSON.parse(line));
      if (parsed.success) entries.push(parsed.data);
    } catch {
      // A torn line from a crashed writer.
    }
  }
  return entries.slice(-CALIBRATION_MAX_ENTRIES);
}
