/**
 * GGUF calibration rows 2803 and 2805 (specs/orvlet-engine-imatrix-quantization-row-2805.md): gather the project's own agent
 * traces, measure quantization presets against a reference model with KL divergence and a next-token task score, and rank
 * per-tensor bit choices from an importance matrix. Pure schemas and display rules shared by Main, the UI and the receipt.
 */
import { z } from "zod";

const absolutePath = z.string().min(1).max(4096).startsWith("/");
const count = z.number().int().nonnegative().max(1_000_000_000);

/** The presets the export surface offers; F16 is the unquantized source, not a calibration target. */
export const ggufCalibrationPresetSchema = z.enum(["Q2_K", "Q3_K_M", "Q4_K_M", "Q5_K_M", "Q6_K"]);
export type GgufCalibrationPreset = z.infer<typeof ggufCalibrationPresetSchema>;

/** The ggml block type a preset quantizes the block weight matrices to (k-quants used by the ranking). */
export const GGUF_PRESET_BLOCK_TYPE: Record<GgufCalibrationPreset, string> = {
  Q2_K: "q2_k",
  Q3_K_M: "q3_k",
  Q4_K_M: "q4_k",
  Q5_K_M: "q5_k",
  Q6_K: "q6_k",
};

/** The importance-matrix source of a measurement or an export (row 2805). */
export const ggufCalibrationSourceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("none") }).strict(),
  z.object({ kind: z.literal("text"), path: absolutePath }).strict(),
  /** A JSON Lines trace file, rendered with the model's own chat template by the engine (row 2803). */
  z.object({ kind: z.literal("traces"), path: absolutePath }).strict(),
]);
export type GgufCalibrationSource = z.infer<typeof ggufCalibrationSourceSchema>;

export const ggufTensorTypeOverrideSchema = z
  .object({
    /** A regular expression matched against the tensor name (the ranking emits exact matches). */
    pattern: z.string().min(1).max(256),
    type: z.enum(["f16", "bf16", "q4_0", "q4_1", "q5_0", "q5_1", "q8_0", "q2_k", "q3_k", "q4_k", "q5_k", "q6_k", "iq4_nl", "iq4_xs"]),
  })
  .strict();
export type GgufTensorTypeOverride = z.infer<typeof ggufTensorTypeOverrideSchema>;

export const gatherCalibrationTracesRequestSchema = z
  .object({
    op: z.literal("gatherCalibrationTraces"),
    /** The open project: its own agent transcripts are the default source. */
    workspacePath: absolutePath,
    /** A folder of agent transcript JSONL (or session JSON) chosen by the person; omitted = the project's own folders. */
    sourceDirectory: absolutePath.optional(),
  })
  .strict();

export const calibrationTraceSourceSchema = z
  .object({
    label: z.string().min(1).max(120),
    files: count,
    conversations: count,
  })
  .strict();

/** What a gather wrote: counts only, never the text of a conversation. */
export const gatheredCalibrationTracesSchema = z
  .object({
    path: absolutePath,
    conversations: count,
    skipped: count,
    characters: count,
    heldOut: count,
    sources: z.array(calibrationTraceSourceSchema).max(8),
  })
  .strict();
export type GatheredCalibrationTraces = z.infer<typeof gatheredCalibrationTracesSchema>;

export const measureGgufCalibrationRequestSchema = z
  .object({
    op: z.literal("measureGgufCalibration"),
    model: z.string().min(1).max(2048),
    calibration: ggufCalibrationSourceSchema,
    presets: z.array(ggufCalibrationPresetSchema).min(1).max(5),
    /** Row 2803: rank the per-tensor bit choices from the trace matrix and measure the ranked build too. */
    rank: z.boolean().optional(),
    /** Extra bytes the ranked upgrades may add, as a percentage of the base quantization (default 5). */
    budgetPercent: z.number().int().min(0).max(50).optional(),
    /** Extra `pattern=type` overrides applied to the ranked build on top of the ranking's own selection. */
    overrides: z.array(ggufTensorTypeOverrideSchema).max(512).optional(),
    context: z.number().int().min(128).max(4096).optional(),
  })
  .strict();
export type MeasureGgufCalibrationRequest = z.infer<typeof measureGgufCalibrationRequestSchema>;

export const ggufCalibrationRowSchema = z
  .object({
    preset: ggufCalibrationPresetSchema,
    /** `none` has no matrix, `generic` a matrix from the built-in generic corpus, `traces` one from the project traces,
     * `ranked` the trace matrix plus the ranked per-tensor overrides. */
    calibration: z.enum(["none", "generic", "calibration", "traces", "ranked"]),
    bytes: count,
    /** Bytes divided by the reference model's bytes. */
    ratio: z.number().positive(),
    kl: z.number().nonnegative(),
    taskScore: z.number().min(0).max(1),
    referenceTaskScore: z.number().min(0).max(1),
    perplexity: z.number().positive(),
    referencePerplexity: z.number().positive(),
    top1Agreement: z.number().min(0).max(1),
    /** The overrides the build applied, as `pattern=type`. */
    tensorTypes: z.array(z.string()).max(512),
    milliseconds: count,
  })
  .strict();
export type GgufCalibrationRow = z.infer<typeof ggufCalibrationRowSchema>;

export const ggufTensorRankSchema = z
  .object({
    name: z.string().min(1).max(256),
    rank: z.number().int().positive(),
    bytesBase: count,
    bytesUpgrade: count,
    errorBase: z.number().nonnegative(),
    errorUpgrade: z.number().nonnegative(),
    gainPerByte: z.number(),
    importance: z.number().nonnegative(),
    type: z.string().min(1).max(16),
    pattern: z.string().min(1).max(512),
    selected: z.boolean(),
  })
  .strict();
export type GgufTensorRank = z.infer<typeof ggufTensorRankSchema>;

export const ggufCalibrationRankingSchema = z
  .object({
    baseType: z.string().min(1).max(16),
    upgradeType: z.string().min(1).max(16),
    baseBytes: count,
    sourceBytes: count,
    selectedBytes: count,
    selectedCount: count,
    budgetPercent: z.number().int().min(0).max(50),
    tensors: z.array(ggufTensorRankSchema).max(4000),
  })
  .strict();
export type GgufCalibrationRanking = z.infer<typeof ggufCalibrationRankingSchema>;

export const ggufCalibrationReportSchema = z
  .object({
    modelId: z.string().min(1).max(2048),
    context: z.number().int().positive(),
    sourceBytes: count,
    calibration: z
      .object({
        kind: z.enum(["none", "text", "traces"]),
        /** Trace conversations used to build the matrix and held out from it; only for traces. */
        conversations: count.optional(),
        heldOut: count.optional(),
        characters: count.optional(),
        /** The built-in generic corpus used as the comparison baseline (row 2803). */
        genericCharacters: count.optional(),
      })
      .strict(),
    rows: z.array(ggufCalibrationRowSchema).min(1).max(24),
    rankings: z.array(ggufCalibrationRankingSchema).max(5),
    reportPath: absolutePath.optional(),
    milliseconds: count,
  })
  .strict();
export type GgufCalibrationReport = z.infer<typeof ggufCalibrationReportSchema>;

declare module "./protocol.js" {
  interface TrainingResult {
    /** Row 2803: traces gathered from the project's own agent transcripts. */
    readonly calibrationTraces?: GatheredCalibrationTraces;
    /** Rows 2803/2805: size, KL divergence and task score for each preset and calibration. */
    readonly ggufCalibration?: GgufCalibrationReport;
  }
}

/** The rows of the measurement table in display order: preset, then calibration. */
export function ggufCalibrationTable(report: GgufCalibrationReport) {
  return report.rows.map((row) => ({
    key: `${row.preset}-${row.calibration}`,
    preset: row.preset,
    calibration: row.calibration,
    megabytes: row.bytes / (1024 * 1024),
    ratio: row.ratio,
    kl: row.kl,
    taskScore: row.taskScore,
    perplexity: row.perplexity,
  }));
}

/** One sentence per measured row: `Q4_K_M from traces: 1,107 MB (+0.0%), KL 0.0312, task score 61.2%.` */
export function describeGgufCalibrationRow(row: GgufCalibrationRow): string {
  const size = `${(row.bytes / (1024 * 1024)).toFixed(0)} MB`;
  const delta = `${(row.ratio - 1) * 100 >= 0 ? "+" : ""}${((row.ratio - 1) * 100).toFixed(1)}%`;
  return `${row.preset} from ${row.calibration}: ${size} (${delta}), KL ${row.kl.toFixed(4)}, task score ${(row.taskScore * 100).toFixed(1)}% (reference ${(row.referenceTaskScore * 100).toFixed(1)}%).`;
}

/** The best row of a preset by task score, then KL: what the panel recommends. */
export function bestCalibrationRow(rows: readonly GgufCalibrationRow[], preset: GgufCalibrationPreset): GgufCalibrationRow | undefined {
  return rows
    .filter((row) => row.preset === preset)
    .sort((a, b) => b.taskScore - a.taskScore || a.kl - b.kl)[0];
}

/** Overrides for the export from a ranking: only the tensors the budget promoted. */
export function rankingOverrides(ranking: GgufCalibrationRanking): GgufTensorTypeOverride[] {
  return ranking.tensors.filter((tensor) => tensor.selected).map((tensor) => ({ pattern: tensor.pattern, type: tensor.type as GgufTensorTypeOverride["type"] }));
}
