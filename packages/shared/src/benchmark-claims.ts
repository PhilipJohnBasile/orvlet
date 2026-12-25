/**
 * Preregistered benchmark claims (specs/benchmark-claims.md): the frozen decision rule, its lock,
 * the append-only evidence list and verdict records. Pure: callers hash bytes and do the I/O.
 */
import { z } from "zod";

export const BENCHMARK_CLAIM_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const SHA256 = /^[0-9a-f]{64}$/u;

export const benchmarkClaimMetricSchema = z.enum([
  "promptTokensPerSecond",
  "generationTokensPerSecond",
  "timeToFirstTokenMs",
  "durationMs",
]);
export type BenchmarkClaimMetric = z.infer<typeof benchmarkClaimMetricSchema>;

const direction = z.enum(["atLeast", "atMost"]);
const finite = z.number().finite();
const isoTime = z.string().datetime({ offset: true });

export const benchmarkClaimExclusionRuleSchema = z.discriminatedUnion("kind", [
  z.object({ id: z.string().min(1).max(64), kind: z.literal("followUp") }).strict(),
  z.object({ id: z.string().min(1).max(64), kind: z.literal("leadingRuns"), count: z.number().int().min(1).max(40) }).strict(),
]);
export type BenchmarkClaimExclusionRule = z.infer<typeof benchmarkClaimExclusionRuleSchema>;

export const benchmarkClaimControlSchema = z
  .object({
    id: z.string().min(1).max(64),
    description: z.string().min(1).max(500),
    metric: benchmarkClaimMetricSchema,
    direction,
    threshold: finite,
    modelId: z.string().min(1).max(2048).optional(),
  })
  .strict();
export type BenchmarkClaimControl = z.infer<typeof benchmarkClaimControlSchema>;

export const benchmarkClaimEnvironmentSchema = z
  .object({
    chip: z.string().min(1).max(256),
    modelId: z.string().min(1).max(2048),
    memoryBytes: z.number().int().nonnegative().optional(),
    osVersion: z.string().min(1).max(256).optional(),
    modelFormat: z.string().min(1).max(32).optional(),
    promptTokens: z.number().int().nonnegative().optional(),
    maxTokens: z.number().int().nonnegative().optional(),
    temperature: finite.optional(),
  })
  .strict();
export type BenchmarkClaimEnvironment = z.infer<typeof benchmarkClaimEnvironmentSchema>;

/** A rule as the user writes it, before `claim register` stamps `registeredAt`. */
const ruleShape = {
  object: z.literal("orvlet.benchmark-claim-registration"),
  version: z.literal(1),
  claimId: z.string().regex(BENCHMARK_CLAIM_ID_PATTERN),
  claim: z.string().min(1).max(2000),
  metric: benchmarkClaimMetricSchema,
  statistic: z.literal("median"),
  direction,
  threshold: finite,
  margin: finite.nonnegative(),
  minimumSamples: z.number().int().min(1).max(10_000),
  environment: benchmarkClaimEnvironmentSchema,
  exclusions: z.array(benchmarkClaimExclusionRuleSchema).max(16),
  controls: z.array(benchmarkClaimControlSchema).max(16),
};

function uniqueIds(rule: { exclusions: readonly { id: string }[]; controls: readonly { id: string }[] }, context: z.RefinementCtx): void {
  const ids = [...rule.exclusions.map((entry) => entry.id), ...rule.controls.map((entry) => entry.id)];
  if (new Set(ids).size !== ids.length) context.addIssue({ code: "custom", message: "Exclusion and control ids must be unique." });
}

export const benchmarkClaimRuleSchema = z.object(ruleShape).strict().superRefine(uniqueIds);
export type BenchmarkClaimRule = z.infer<typeof benchmarkClaimRuleSchema>;

export const benchmarkClaimRegistrationSchema = z
  .object({ ...ruleShape, registeredAt: isoTime })
  .strict()
  .superRefine(uniqueIds);
export type BenchmarkClaimRegistration = z.infer<typeof benchmarkClaimRegistrationSchema>;

export const benchmarkClaimLockSchema = z
  .object({ registrationSha256: z.string().regex(SHA256), recordedAt: isoTime })
  .strict();
export type BenchmarkClaimLock = z.infer<typeof benchmarkClaimLockSchema>;

/** One evidence entry. `sha256` is optional in the schema so that a gap is reported, not thrown. */
export const benchmarkClaimEvidenceEntrySchema = z
  .object({
    sha256: z.string().regex(SHA256).optional(),
    role: z.enum(["claim", "control"]),
    controlId: z.string().min(1).max(64).optional(),
    addedAt: isoTime,
  })
  .strict();
export type BenchmarkClaimEvidenceEntry = z.infer<typeof benchmarkClaimEvidenceEntrySchema>;

export const benchmarkClaimExclusionSchema = z
  .object({ sha256: z.string().regex(SHA256), runIndex: z.number().int().nonnegative(), ruleId: z.string().min(1).max(64) })
  .strict();
export type BenchmarkClaimExclusion = z.infer<typeof benchmarkClaimExclusionSchema>;

export const benchmarkClaimEvidenceSchema = z
  .object({
    receipts: z.array(benchmarkClaimEvidenceEntrySchema).max(1000),
    exclusions: z.array(benchmarkClaimExclusionSchema).max(10_000).optional(),
  })
  .strict();
export type BenchmarkClaimEvidence = z.infer<typeof benchmarkClaimEvidenceSchema>;

export const benchmarkClaimVerdictSchema = z.enum(["supported", "refuted", "inconclusive", "invalid"]);
export type BenchmarkClaimVerdict = z.infer<typeof benchmarkClaimVerdictSchema>;

export const benchmarkClaimVerdictRecordSchema = z
  .object({
    object: z.literal("orvlet.benchmark-claim-verdict"),
    version: z.literal(1),
    claimId: z.string().regex(BENCHMARK_CLAIM_ID_PATTERN),
    registrationSha256: z.string().regex(SHA256),
    receiptSha256: z.array(z.string().regex(SHA256)),
    includedSamples: z.number().int().nonnegative(),
    value: finite.nullable(),
    verdict: benchmarkClaimVerdictSchema,
    reasons: z.array(z.string().max(1000)),
    verifiedAt: isoTime,
    verifierVersion: z.string().max(64),
    corrects: z.string().regex(SHA256).optional(),
    previousValue: finite.nullable().optional(),
    previousVerdict: benchmarkClaimVerdictSchema.optional(),
    reason: z.string().min(1).max(2000).optional(),
  })
  .strict();
export type BenchmarkClaimVerdictRecord = z.infer<typeof benchmarkClaimVerdictRecordSchema>;

/** JSON with object keys sorted at every level: the bytes that are hashed and frozen. */
export function canonicalJson(value: unknown): string {
  const sort = (entry: unknown): unknown => {
    if (Array.isArray(entry)) return entry.map(sort);
    if (entry && typeof entry === "object") {
      return Object.fromEntries(
        Object.keys(entry as Record<string, unknown>)
          .sort()
          .map((key) => [key, sort((entry as Record<string, unknown>)[key])]),
      );
    }
    return entry;
  };
  return `${JSON.stringify(sort(value), null, 2)}\n`;
}
