import { z } from "zod";

/**
 * Vision-language adapter training contract (row 1557, specs/train-vision-language-adapters-row1557.md).
 *
 * The Python worker (`orvlet_vlm_training.py`) is the authority at run time; this module is the
 * runtime-validated TypeScript mirror of its request, admission rules and report so Main and the UI
 * reject malformed or unsupported requests before spawning it, and validate what it reports.
 * Inference support is never trainability: only `VLM_QUALIFIED_ARCHITECTURES` are admitted.
 */
export const VLM_QUALIFIED_ARCHITECTURES = ["qwen3_vl"] as const;
export const VLM_ALLOWED_LICENSES = [
  "CC0-1.0",
  "CC-BY-4.0",
  "CC-BY-SA-4.0",
  "MIT",
  "Apache-2.0",
  "BSD-3-Clause",
  "orvlet-generated-fixture",
] as const;
export const VLM_LANGUAGE_LINEAR_TARGETS = ["q_proj", "k_proj", "v_proj", "o_proj", "gate_proj", "up_proj", "down_proj"] as const;
export const VLM_EVALUATION_THRESHOLDS = {
  imageAccuracyGain: 0.25,
  counterfactualGap: 0.25,
  textAccuracyDropMax: 0.1,
  textNllRiseMax: 0.5,
} as const;

export const VLM_REJECTION_CODES = [
  "not-vision-language",
  "unsupported-architecture",
  "missing-processor-assets",
  "unsupported-modality",
  "modality-mismatch",
  "unlicensed-data",
  "unsupported-target-module",
  "invalid-dataset",
  "invalid-hyperparameters",
  "identity-mismatch",
] as const;
export const vlmRejectionCodeSchema = z.enum(VLM_REJECTION_CODES);
export type VlmRejectionCode = z.infer<typeof vlmRejectionCodeSchema>;
export const vlmRejectionSchema = z.strictObject({ code: vlmRejectionCodeSchema, message: z.string().min(1).max(500) });
export type VlmRejection = z.infer<typeof vlmRejectionSchema>;

export const vlmHyperparametersSchema = z.strictObject({
  rank: z.number().int().min(1).max(64),
  alpha: z.number().min(0.1).max(256),
  dropout: z.number().min(0).max(0.5),
  learningRate: z.number().min(1e-7).max(1e-2),
  iterations: z.number().int().min(1).max(5000),
  seed: z.number().int().min(0).max(2 ** 31 - 1),
  maxSequenceLength: z.number().int().min(64).max(4096),
  targetModules: z.array(z.string().min(1).max(64)).min(1).max(16).nullable(),
});
export type VlmHyperparameters = z.infer<typeof vlmHyperparametersSchema>;

/** Frozen defaults of the Train tab; fixed before the multi-seed acceptance (specs/train-vision-language-adapters-row1557.md). */
export const VLM_DEFAULT_HYPERPARAMETERS: VlmHyperparameters = {
  rank: 8,
  alpha: 8,
  dropout: 0,
  learningRate: 0.00005,
  iterations: 120,
  seed: 1557,
  maxSequenceLength: 512,
  targetModules: null,
};

/** Product default: text replay rows keep the base model's own answers (reference replay leaked into held-out text prompts). */
export const VLM_DEFAULT_REPLAY_RESPONSES = "base-model" as const;

const absolutePath = z.string().min(1).max(4096);
/** The `vlm-train` job file the worker reads. */
export const vlmTrainingJobSchema = z.strictObject({
  modelPath: absolutePath,
  datasetDirectory: absolutePath,
  adapterDirectory: absolutePath,
  exportDirectory: absolutePath.optional(),
  /** "base-model" replaces text replay responses with the base model's own greedy answers. */
  replayResponses: z.enum(["reference", "base-model"]).optional(),
  hyperparameters: vlmHyperparametersSchema,
});
export type VlmTrainingJob = z.infer<typeof vlmTrainingJobSchema>;

/** The `vlm-evaluate` file the worker reads. */
export const vlmEvaluationJobSchema = z.strictObject({
  modelPath: absolutePath,
  datasetDirectory: absolutePath,
  adapterDirectory: absolutePath,
  reportPath: absolutePath.optional(),
  maxNewTokens: z.number().int().min(1).max(64).optional(),
});
export type VlmEvaluationJob = z.infer<typeof vlmEvaluationJobSchema>;

const licenseSchema = z.strictObject({ spdx: z.string().min(1).max(64), source: z.string().min(1).max(512) });
const recordId = z.string().min(1).max(256);
export const vlmImageTextRecordSchema = z.strictObject({
  id: recordId,
  modality: z.literal("image-text"),
  image: z.string().min(1).max(512),
  prompt: z.string().min(1).max(8192),
  response: z.string().min(1).max(8192),
  license: licenseSchema,
});
export const vlmTextRecordSchema = z.strictObject({
  id: recordId,
  modality: z.literal("text"),
  prompt: z.string().min(1).max(8192),
  response: z.string().min(1).max(8192),
  license: licenseSchema,
});
export type VlmImageTextRecord = z.infer<typeof vlmImageTextRecordSchema>;
export type VlmTextRecord = z.infer<typeof vlmTextRecordSchema>;

/** What Main can learn about the base model folder without loading weights. */
export interface VlmModelFacts {
  readonly modelType: string | null;
  readonly hasVisionConfig: boolean;
  readonly hasImageToken: boolean;
  readonly presentFiles: readonly string[];
  readonly hasChatTemplate: boolean;
}

export interface VlmAdmissionInput {
  readonly model: VlmModelFacts;
  readonly hyperparameters: unknown;
  readonly trainRecords: readonly unknown[];
  readonly evalImageRecords: readonly unknown[];
  readonly evalTextRecords: readonly unknown[];
}

export interface VlmAdmission {
  readonly admitted: boolean;
  readonly rejections: readonly VlmRejection[];
}

function rejection(code: VlmRejectionCode, message: string): VlmRejection {
  return { code, message: message.slice(0, 500) };
}

function modelRejections(model: VlmModelFacts): VlmRejection[] {
  const out: VlmRejection[] = [];
  const have = new Set(model.presentFiles);
  const missing: string[] = [];
  if (!have.has("config.json")) missing.push("config.json");
  if (!["tokenizer.json", "tokenizer.model", "vocab.json"].some((name) => have.has(name))) missing.push("tokenizer.json");
  if (!have.has("tokenizer_config.json")) missing.push("tokenizer_config.json");
  if (!["preprocessor_config.json", "processor_config.json"].some((name) => have.has(name))) missing.push("preprocessor_config.json");
  if (!model.hasChatTemplate) missing.push("chat_template");
  if (missing.length > 0) out.push(rejection("missing-processor-assets", `Missing processor assets: ${missing.join(", ")}.`));
  if (!model.hasVisionConfig || !model.hasImageToken) {
    out.push(rejection("not-vision-language", "The model has no vision encoder or image token; inference-only or text-only models are not trainable here."));
  } else if (!(VLM_QUALIFIED_ARCHITECTURES as readonly (string | null)[]).includes(model.modelType)) {
    out.push(
      rejection(
        "unsupported-architecture",
        `Model type ${JSON.stringify(model.modelType)} has no adapter-training qualification (qualified: ${VLM_QUALIFIED_ARCHITECTURES.join(", ")}).`,
      ),
    );
  }
  return out;
}

function recordRejections(label: string, records: readonly unknown[], mode: "train" | "image" | "text"): VlmRejection[] {
  const out: VlmRejection[] = [];
  if (records.length === 0) out.push(rejection("invalid-dataset", `${label} has no records.`));
  const licenses = new Set<string>(VLM_ALLOWED_LICENSES);
  records.forEach((value, index) => {
    const where = `${label} record ${index + 1}`;
    const record = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
    const modality = record.modality;
    const allowed = mode === "train" ? ["image-text", "text"] : mode === "image" ? ["image-text"] : ["text"];
    if (modality === "video-text" || modality === "video") {
      out.push(rejection("unsupported-modality", `${where} declares ${modality}; video/text training is not qualified on this route.`));
      return;
    }
    if (typeof modality !== "string" || !["image-text", "text"].includes(modality)) {
      out.push(rejection("unsupported-modality", `${where} has an unsupported modality.`));
      return;
    }
    if (!allowed.includes(modality)) {
      out.push(rejection("modality-mismatch", `${where} declares ${modality} but ${label} requires ${allowed.join(" or ")}.`));
      return;
    }
    const license = record.license as { spdx?: unknown; source?: unknown } | undefined;
    if (typeof license?.spdx !== "string" || license.spdx === "" || typeof license.source !== "string" || license.source.trim() === "") {
      out.push(rejection("unlicensed-data", `${where} has no license.spdx and license.source.`));
    } else if (!licenses.has(license.spdx)) {
      out.push(rejection("unlicensed-data", `${where} uses a license that is not in the allowed set.`));
    }
    if (modality === "image-text" && (typeof record.image !== "string" || record.image === "")) {
      out.push(rejection("modality-mismatch", `${where} is an image-text record without an image.`));
    }
    if (modality === "text" && record.image !== undefined && record.image !== null) {
      out.push(rejection("modality-mismatch", `${where} is a text record that carries an image.`));
    }
    const schema = modality === "image-text" ? vlmImageTextRecordSchema : vlmTextRecordSchema;
    if (!schema.safeParse(value).success && !out.some((r) => r.message.startsWith(where))) {
      out.push(rejection("invalid-dataset", `${where} does not match the record schema.`));
    }
  });
  if (mode === "train" && !records.some((v) => (v as { modality?: unknown } | null)?.modality === "image-text")) {
    out.push(rejection("modality-mismatch", "train has no image-text record; text-only data cannot train a vision-language adapter."));
  }
  return out;
}

/** Pure admission mirroring the worker's checks that need no file system access. */
export function admitVisionLanguageTraining(input: VlmAdmissionInput): VlmAdmission {
  const rejections: VlmRejection[] = [...modelRejections(input.model)];
  const parsed = vlmHyperparametersSchema.safeParse(input.hyperparameters);
  if (!parsed.success) {
    const targets = (input.hyperparameters as { targetModules?: unknown } | null)?.targetModules;
    const badTargets = Array.isArray(targets)
      ? targets.filter((t) => typeof t === "string" && !(VLM_LANGUAGE_LINEAR_TARGETS as readonly string[]).includes(t))
      : [];
    if (badTargets.length > 0) {
      rejections.push(rejection("unsupported-target-module", `Unsupported LoRA targets: ${badTargets.join(", ")}.`));
    }
    if (parsed.error.issues.some((issue) => issue.path[0] !== "targetModules") || badTargets.length === 0) {
      rejections.push(rejection("invalid-hyperparameters", "Hyperparameters are out of range or malformed."));
    }
  } else if (parsed.data.targetModules) {
    const bad = parsed.data.targetModules.filter((t) => !(VLM_LANGUAGE_LINEAR_TARGETS as readonly string[]).includes(t));
    if (bad.length > 0) {
      rejections.push(
        rejection("unsupported-target-module", `Unsupported LoRA targets: ${bad.join(", ")}. The vision encoder and projector stay frozen.`),
      );
    }
  }
  rejections.push(...recordRejections("train", input.trainRecords, "train"));
  rejections.push(...recordRejections("eval-image", input.evalImageRecords, "image"));
  rejections.push(...recordRejections("eval-text", input.evalTextRecords, "text"));
  const seen = new Set<string>();
  for (const record of [...input.trainRecords, ...input.evalImageRecords, ...input.evalTextRecords]) {
    const id = (record as { id?: unknown } | null)?.id;
    if (typeof id !== "string") continue;
    if (seen.has(id)) {
      rejections.push(rejection("invalid-dataset", `Record id ${JSON.stringify(id.slice(0, 64))} repeats; train and evaluation rows must be disjoint.`));
    }
    seen.add(id);
  }
  return { admitted: rejections.length === 0, rejections };
}

const sha256 = z.string().regex(/^[0-9a-f]{64}$/u);
const rate = z.number().min(0).max(1);
export const vlmMeasurementSummarySchema = z.strictObject({
  imageExamples: z.number().int().min(0),
  imageCorrect: z.number().int().min(0),
  imageAccuracy: rate.nullable(),
  controlExamples: z.number().int().min(0),
  controlCorrect: z.number().int().min(0),
  controlAccuracy: rate.nullable(),
  textExamples: z.number().int().min(0),
  textCorrect: z.number().int().min(0),
  textAccuracy: rate.nullable(),
  textMeanNll: z.number().finite().min(0).nullable(),
});
export type VlmMeasurementSummary = z.infer<typeof vlmMeasurementSummarySchema>;

const rowSchema = z.looseObject({ id: z.string(), expected: z.string(), answer: z.string(), correct: z.boolean() });

/** The `vlm-evaluate` report. Rows are optional so a summary-only copy also validates. */
export const vlmEvaluationReportSchema = z.strictObject({
  protocol: z.literal(1),
  modelType: z.string().min(1).max(64),
  adapterSha256: sha256,
  frozenVisionDigest: sha256,
  processorSha256: sha256,
  evaluationDatasetSha256: sha256,
  thresholds: z.strictObject({
    imageAccuracyGain: z.number(),
    counterfactualGap: z.number(),
    textAccuracyDropMax: z.number(),
    textNllRiseMax: z.number(),
  }),
  base: vlmMeasurementSummarySchema,
  adapter: vlmMeasurementSummarySchema,
  deltas: z.strictObject({
    imageAccuracyGain: z.number().finite(),
    counterfactualGap: z.number().finite(),
    textAccuracyDrop: z.number().finite(),
    textNllRise: z.number().finite(),
  }),
  checks: z.strictObject({
    imageAccuracyGain: z.boolean(),
    counterfactualGap: z.boolean(),
    textAccuracyDrop: z.boolean(),
    textNllRise: z.boolean(),
  }),
  training: z.strictObject({ completedIterations: z.number().int().min(1), requestedIterations: z.number().int().min(1) }),
  passed: z.boolean(),
  rows: z
    .strictObject({
      baseImage: z.array(rowSchema),
      adapterImage: z.array(rowSchema),
      baseText: z.array(rowSchema),
      adapterText: z.array(rowSchema),
    })
    .optional(),
  reload: z.strictObject({ adapterTensorsCompared: z.number().int().min(1), visionDigestEqual: z.literal(true) }),
});
export type VlmEvaluationReport = z.infer<typeof vlmEvaluationReportSchema>;

/** Recomputes the pass/fail checks from raw summaries; a report whose checks disagree is not trusted. */
export function vlmReportChecks(base: VlmMeasurementSummary, adapter: VlmMeasurementSummary): VlmEvaluationReport["checks"] & {
  readonly deltas: VlmEvaluationReport["deltas"];
} {
  const gain = (adapter.imageAccuracy ?? 0) - (base.imageAccuracy ?? 0);
  const gap = (adapter.imageAccuracy ?? 0) - (adapter.controlAccuracy ?? 0);
  const textDrop = (base.textAccuracy ?? 0) - (adapter.textAccuracy ?? 0);
  const nllRise = (adapter.textMeanNll ?? 0) - (base.textMeanNll ?? 0);
  return {
    imageAccuracyGain: gain >= VLM_EVALUATION_THRESHOLDS.imageAccuracyGain,
    counterfactualGap: gap >= VLM_EVALUATION_THRESHOLDS.counterfactualGap,
    textAccuracyDrop: textDrop <= VLM_EVALUATION_THRESHOLDS.textAccuracyDropMax,
    textNllRise: nllRise <= VLM_EVALUATION_THRESHOLDS.textNllRiseMax,
    deltas: { imageAccuracyGain: gain, counterfactualGap: gap, textAccuracyDrop: textDrop, textNllRise: nllRise },
  };
}

/** Parses a worker report and rejects one whose recorded checks or `passed` differ from its own numbers. */
export function parseVlmEvaluationReport(value: unknown): VlmEvaluationReport {
  const report = vlmEvaluationReportSchema.parse(value);
  const recomputed = vlmReportChecks(report.base, report.adapter);
  const same =
    recomputed.imageAccuracyGain === report.checks.imageAccuracyGain &&
    recomputed.counterfactualGap === report.checks.counterfactualGap &&
    recomputed.textAccuracyDrop === report.checks.textAccuracyDrop &&
    recomputed.textNllRise === report.checks.textNllRise;
  const passed = Object.values(report.checks).every(Boolean) && report.training.completedIterations === report.training.requestedIterations;
  if (!same || passed !== report.passed) throw new Error("The vision-language evaluation report disagrees with its own measurements.");
  return report;
}

/** What a vision-language job keeps of its independent evaluation (the full report stays on disk). */
export const vlmJobEvaluationSchema = z.strictObject({
  passed: z.boolean(),
  modelType: z.string().min(1).max(64),
  base: vlmMeasurementSummarySchema,
  adapter: vlmMeasurementSummarySchema,
  checks: z.strictObject({
    imageAccuracyGain: z.boolean(),
    counterfactualGap: z.boolean(),
    textAccuracyDrop: z.boolean(),
    textNllRise: z.boolean(),
  }),
  completedIterations: z.number().int().min(1),
  requestedIterations: z.number().int().min(1),
  reportPath: z.string().max(4096),
});
export type VlmJobEvaluation = z.infer<typeof vlmJobEvaluationSchema>;
