import { z } from "zod";

/** Real, bounded MTP depth measurements; source presence is not model qualification. */
export const orvletEngineMtpTuneSettingsSchema = z.object({
  promptTokens: z.number().int().min(32).max(2048).optional(),
  maxTokens: z.number().int().min(16).max(512).optional(),
  runs: z.number().int().min(2).max(8).optional(),
}).strict();
export type OrvletEngineMtpTuneSettings = z.infer<typeof orvletEngineMtpTuneSettingsSchema>;
export const orvletEngineMtpTuneRequestSchema = z.object({
  tuningId: z.string().uuid(), model: z.string().min(1).max(2048),
  settings: orvletEngineMtpTuneSettingsSchema.optional(),
}).strict();
export type OrvletEngineMtpTuneRequest = z.infer<typeof orvletEngineMtpTuneRequestSchema>;
const mtpVerificationSchema = z.object({
  roundCount: z.number().int().positive(),
  draftTokenCount: z.number().int().positive(),
  acceptedDraftTokenCount: z.number().int().nonnegative(),
  rejectedDraftTokenCount: z.number().int().nonnegative(),
  targetModelCallCount: z.number().int().positive(),
  draftModelCallCount: z.number().int().nonnegative(),
  targetVerifiedTokenCount: z.number().int().nonnegative(),
  emittedTokenCount: z.number().int().nonnegative(),
}).strict().refine((value) => value.acceptedDraftTokenCount <= value.draftTokenCount &&
  value.rejectedDraftTokenCount <= value.draftTokenCount, "Invalid MTP verification counts.");
/** Engine power policy and macOS conditions at one instant (row 1115); nothing here is controlled. */
const mtpTuneConditionsSchema = z.object({
  powerMode: z.enum(["performance", "balanced", "quiet"]),
  dutyCycle: z.number().finite().gt(0).max(1),
  thermalState: z.number().int().min(0).max(3),
  lowPowerMode: z.boolean(),
  powerSource: z.enum(["ac", "battery", "unknown"]),
}).strict();
export type OrvletEngineMtpTuneConditions = z.infer<typeof mtpTuneConditionsSchema>;
const mtpWithheldReasonSchema = z.enum(["power-changed", "thermal-critical", "thermal-serious", "throttled"]);
const mtpTuneSampleSchema = z.object({
  outputTokens: z.number().int().min(2).max(512),
  generationTokensPerSecond: z.number().finite().positive(),
  durationMs: z.number().finite().positive(),
  promptTokens: z.number().int().positive(),
  verification: mtpVerificationSchema.optional(),
  /** The output was byte-identical to ordinary decoding's output in the same trial (row 505). */
  matchesBaseline: z.boolean().optional(),
  conditions: z.object({ start: mtpTuneConditionsSchema, end: mtpTuneConditionsSchema }).strict().optional(),
}).strict();
export const orvletEngineMtpTuneReceiptSchema = z.object({
  object: z.literal("orvlet.mtp-depth-autotune"),
  version: z.string().min(1).max(64), createdAt: z.string().min(1).max(64),
  model: z.string().min(1).max(2048), alias: z.string().max(64).optional(),
  loadedAt: z.number().finite().nonnegative(),
  machine: z.object({ chip: z.string().min(1).max(256),
    memoryBytes: z.number().int().positive(), osVersion: z.string().min(1).max(256) }).strict(),
  settings: z.object({ promptTokens: z.number().int().min(32).max(2048),
    maxTokens: z.number().int().min(16).max(512), runs: z.number().int().min(2).max(8),
    includeInexactDepths: z.boolean().optional() }).strict(),
  candidates: z.array(z.object({
    depth: z.number().int().min(1).max(3).nullable(),
    samples: z.array(mtpTuneSampleSchema).min(2).max(8),
    medianGenerationTokensPerSecond: z.number().finite().positive(),
    /** Every sample matched ordinary decoding (false: at least one differed; absent: not measured). */
    outputMatchesBaseline: z.boolean().optional(),
  }).strict()).min(2).max(4),
  bestDepth: z.number().int().min(1).max(3).nullable(),
  receiptPath: z.string().min(1).max(4096).optional(),
  /** The binding a saved winner carries: this Mac, the model's content identity and format (row 505). */
  device: z.string().min(1).max(512).optional(),
  modelIdentity: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
  format: z.enum(["mlx", "gguf"]).optional(),
  /** Conditions across the sweep; a non-empty `recommendationWithheld` forbids applying the winner. */
  conditions: z.object({
    start: mtpTuneConditionsSchema, end: mtpTuneConditionsSchema,
    worstThermalState: z.number().int().min(0).max(3),
    minimumDutyCycle: z.number().finite().gt(0).max(1),
    lowPowerModeObserved: z.boolean(),
    powerSources: z.array(z.enum(["ac", "battery", "unknown"])).min(1).max(3),
    powerModes: z.array(z.enum(["performance", "balanced", "quiet"])).min(1).max(3),
    recommendationWithheld: z.array(mtpWithheldReasonSchema).max(4),
  }).strict().optional(),
  /** Per trial, the candidate depths in measured order (0 is plain decoding). */
  trialOrder: z.array(z.array(z.number().int().min(0).max(3)).min(2).max(4)).min(2).max(8).optional(),
}).strict().superRefine((value, ctx) => {
  const depths = value.candidates.map((candidate) => candidate.depth);
  if (depths[0] !== null || new Set(depths).size !== depths.length || !depths.includes(value.bestDepth))
    ctx.addIssue({ code: "custom", message: "The MTP receipt has invalid baseline/candidate depths." });
  for (const candidate of value.candidates) {
    if (candidate.samples.length !== value.settings.runs || candidate.samples.some((sample) =>
      candidate.depth === null ? sample.verification !== undefined : sample.verification === undefined))
      ctx.addIssue({ code: "custom", message: "MTP samples must contain actual depth-specific verification." });
    const rates = candidate.samples.map((sample) => sample.generationTokensPerSecond).sort((a, b) => a - b);
    const median = rates.length % 2 ? rates[Math.floor(rates.length / 2)]!
      : (rates[rates.length / 2 - 1]! + rates[rates.length / 2]!) / 2;
    if (candidate.medianGenerationTokensPerSecond !== median)
      ctx.addIssue({ code: "custom", message: "The MTP median does not match its measured samples." });
    const matches = candidate.samples.map((sample) => sample.matchesBaseline);
    const expected = matches.includes(undefined) ? undefined : !matches.includes(false);
    if (candidate.outputMatchesBaseline !== expected)
      ctx.addIssue({ code: "custom", message: "The MTP correctness summary does not match its samples." });
  }
  if (value.trialOrder) {
    const expected = value.candidates.map((candidate) => candidate.depth ?? 0).sort().join(",");
    if (value.trialOrder.length !== value.settings.runs ||
        value.trialOrder.some((trial) => [...trial].sort().join(",") !== expected))
      ctx.addIssue({ code: "custom", message: "The MTP trial order does not cover every candidate once per run." });
  }
  if (value.conditions) {
    const readings = value.candidates.flatMap((candidate) => candidate.samples.flatMap((sample) =>
      sample.conditions ? [sample.conditions.start, sample.conditions.end] : []));
    const worst = Math.max(...readings.map((reading) => reading.thermalState));
    const minimum = Math.min(...readings.map((reading) => reading.dutyCycle));
    const reasons = new Set<string>();
    if (worst === 2) reasons.add("thermal-serious");
    if (worst >= 3) reasons.add("thermal-critical");
    if (minimum < 1) reasons.add("throttled");
    if (new Set(readings.map((reading) => reading.powerSource)).size > 1 ||
        new Set(readings.map((reading) => reading.powerMode)).size > 1 ||
        new Set(readings.map((reading) => reading.lowPowerMode)).size > 1) reasons.add("power-changed");
    if (readings.length !== value.candidates.length * value.settings.runs * 2 ||
        value.conditions.worstThermalState !== worst || value.conditions.minimumDutyCycle !== minimum ||
        [...reasons].sort().join(",") !== value.conditions.recommendationWithheld.join(","))
      ctx.addIssue({ code: "custom", message: "The MTP conditions summary does not match its samples." });
  }
  // A depth whose output differed from ordinary decoding is never recommended (row 505).
  const eligible = value.candidates.filter((candidate) => candidate.outputMatchesBaseline !== false);
  const best = eligible.reduce((winner, candidate) =>
    candidate.medianGenerationTokensPerSecond > winner.medianGenerationTokensPerSecond ||
    (candidate.medianGenerationTokensPerSecond === winner.medianGenerationTokensPerSecond &&
     (candidate.depth ?? 0) < (winner.depth ?? 0)) ? candidate : winner, eligible[0]!);
  if (!best || best.depth !== value.bestDepth)
    ctx.addIssue({ code: "custom", message: "The MTP winner does not match the measured median, correctness and tie policy." });
});
export type OrvletEngineMtpTuneReceipt = z.infer<typeof orvletEngineMtpTuneReceiptSchema>;

/** Why a measured winner must not be applied, or an empty list when it may be (row 1115). */
export function mtpTuneWithheldReasons(receipt: Pick<OrvletEngineMtpTuneReceipt, "conditions">): readonly string[] {
  return receipt.conditions?.recommendationWithheld ?? [];
}
