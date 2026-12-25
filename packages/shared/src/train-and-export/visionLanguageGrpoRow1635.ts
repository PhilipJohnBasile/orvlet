import { z } from "zod";
import {
  VLM_ALLOWED_LICENSES,
  VLM_LANGUAGE_LINEAR_TARGETS,
  type VlmAdmission,
  type VlmModelFacts,
  type VlmRejection,
  type VlmRejectionCode,
} from "./visionLanguageTrainingV153Row1557.js";

/**
 * GRPO for vision-language models (row 1635, specs/train-vlm-grpo-row-1635.md).
 *
 * The Python worker (`orvlet_vlm_grpo.py`) is the authority at run time; this module is the
 * runtime-validated TypeScript mirror of its request, the pure admission checks Main can run before
 * spawning it, and its evaluation report. GRPO qualification is separate from SFT qualification
 * (row 1557): a model type is admitted only with its own GRPO receipt.
 */
export const VLM_GRPO_QUALIFIED_ARCHITECTURES = ["smolvlm"] as const;
/** Pre-registered pass rule: held-out greedy exact-match reward must rise by at least this much. */
export const VLM_GRPO_HELD_OUT_REWARD_GAIN = 0.1;

export const vlmGrpoHyperparametersSchema = z.strictObject({
  rank: z.number().int().min(1).max(64),
  alpha: z.number().min(0.1).max(256),
  dropout: z.number().min(0).max(0.5),
  learningRate: z.number().min(1e-7).max(1e-2),
  iterations: z.number().int().min(1).max(5000),
  seed: z.number().int().min(0).max(2 ** 31 - 1),
  maxSequenceLength: z.number().int().min(64).max(4096),
  targetModules: z.array(z.string().min(1).max(64)).min(1).max(16).nullable(),
  maxNewTokens: z.number().int().min(1).max(64),
  batchSize: z.number().int().min(1).max(8),
  groupSize: z.number().int().min(2).max(8),
  temperature: z.number().min(0.1).max(2),
  clipEpsilon: z.number().min(0.05).max(0.4),
  klCoefficient: z.number().min(0).max(1),
  epochs: z.number().int().min(1).max(4),
});
export type VlmGrpoHyperparameters = z.infer<typeof vlmGrpoHyperparametersSchema>;

/** The worker's defaults (`orvlet_vlm_grpo.DEFAULT_HYPERPARAMETERS`), fixed before the measured runs. */
export const VLM_GRPO_DEFAULT_HYPERPARAMETERS: VlmGrpoHyperparameters = {
  rank: 8,
  alpha: 16,
  dropout: 0,
  learningRate: 0.00002,
  iterations: 30,
  seed: 1635,
  maxSequenceLength: 2048,
  targetModules: null,
  maxNewTokens: 12,
  batchSize: 2,
  groupSize: 4,
  temperature: 1,
  clipEpsilon: 0.2,
  klCoefficient: 0.04,
  epochs: 1,
};

const absolutePath = z.string().min(1).max(4096);
/** A `.py` user reward function directly inside the dataset folder (specs/train-vlm-grpo-row-1635.md). */
export const vlmGrpoRewardScriptSchema = z
  .string()
  .min(4)
  .max(128)
  .regex(/^[^/\\.][^/\\]*\.py$/u, "The reward script must be a .py file name inside the dataset folder.");
export const VLM_GRPO_MAX_IMAGES = 4;
/** The `vlm-grpo-train` job file the worker reads. */
export const vlmGrpoTrainingJobSchema = z.strictObject({
  modelPath: absolutePath,
  datasetDirectory: absolutePath,
  adapterDirectory: absolutePath,
  hyperparameters: vlmGrpoHyperparametersSchema,
  rewardScript: vlmGrpoRewardScriptSchema.optional(),
});
export type VlmGrpoTrainingJob = z.infer<typeof vlmGrpoTrainingJobSchema>;

/** The `vlm-grpo-evaluate` file the worker reads. */
export const vlmGrpoEvaluationJobSchema = z.strictObject({
  modelPath: absolutePath,
  datasetDirectory: absolutePath,
  adapterDirectory: absolutePath,
  reportPath: absolutePath.optional(),
  rewardScript: vlmGrpoRewardScriptSchema.optional(),
});
export type VlmGrpoEvaluationJob = z.infer<typeof vlmGrpoEvaluationJobSchema>;

const licenseSchema = z.strictObject({ spdx: z.string().min(1).max(64), source: z.string().min(1).max(512) });
/** The record's verifiable reward; absent means an exact answer. */
export const vlmGrpoRewardSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("exact") }),
  z.strictObject({ type: z.literal("regex"), pattern: z.string().min(1).max(512), ignoreCase: z.boolean().optional() }),
  z.strictObject({ type: z.literal("json"), fields: z.array(z.string().min(1).max(128)).min(1).max(16).optional() }),
  z.strictObject({ type: z.literal("script") }),
]);
export type VlmGrpoReward = z.infer<typeof vlmGrpoRewardSchema>;
const imagePath = z.string().min(1).max(512);
export const vlmGrpoRecordSchema = z
  .strictObject({
    id: z.string().min(1).max(256),
    modality: z.literal("image-text"),
    image: imagePath.optional(),
    images: z.array(imagePath).min(1).max(VLM_GRPO_MAX_IMAGES).optional(),
    prompt: z.string().min(1).max(8192),
    answer: z.string().min(1).max(512),
    reward: vlmGrpoRewardSchema.optional(),
    license: licenseSchema,
  })
  .refine((record) => (record.image === undefined) !== (record.images === undefined), "A record names either image or images.");
export type VlmGrpoRecord = z.infer<typeof vlmGrpoRecordSchema>;

export interface VlmGrpoAdmissionInput {
  readonly model: VlmModelFacts;
  readonly hyperparameters: unknown;
  readonly trainRecords: readonly unknown[];
  readonly evalRecords: readonly unknown[];
  /** The job's user reward function, when the user chose one. */
  readonly rewardScript?: string | undefined;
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
    out.push(rejection("not-vision-language", "The model has no vision encoder or image token; text-only models cannot train with image questions."));
  } else if (!(VLM_GRPO_QUALIFIED_ARCHITECTURES as readonly (string | null)[]).includes(model.modelType)) {
    out.push(
      rejection(
        "unsupported-architecture",
        `Model type ${JSON.stringify(model.modelType)} has no GRPO qualification (qualified: ${VLM_GRPO_QUALIFIED_ARCHITECTURES.join(", ")}).`,
      ),
    );
  }
  return out;
}

function normalizeAnswer(value: string): string {
  return value.normalize("NFKC").toLowerCase().split(/\s+/u).filter(Boolean).join(" ");
}

/** The structural reward checks the worker repeats with its own regex engine. */
function rewardProblem(record: Record<string, unknown>, hasScript: boolean): string | null {
  if (record.reward === undefined) return null;
  const parsed = vlmGrpoRewardSchema.safeParse(record.reward);
  if (!parsed.success) return "has a reward that is not exact, regex, json or script with its fields.";
  const answer = typeof record.answer === "string" ? record.answer : "";
  if (parsed.data.type === "json") {
    let expected: unknown;
    try {
      expected = JSON.parse(answer);
    } catch {
      return "needs an answer that is JSON text for a json reward.";
    }
    const fields = parsed.data.fields;
    if (fields && (typeof expected !== "object" || expected === null || Array.isArray(expected) || fields.some((field) => !(field in expected)))) {
      return "needs a JSON object answer holding every key in reward.fields.";
    }
  }
  if (parsed.data.type === "script" && !hasScript) return "asks for a script reward, but no reward script was chosen.";
  return null;
}

function recordRejections(label: string, records: readonly unknown[], hasScript = false): VlmRejection[] {
  const out: VlmRejection[] = [];
  if (records.length === 0) out.push(rejection("invalid-dataset", `${label} has no records.`));
  const licenses = new Set<string>(VLM_ALLOWED_LICENSES);
  records.forEach((value, index) => {
    const where = `${label} record ${index + 1}`;
    const record = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
    if (record.modality !== "image-text") {
      const code = record.modality === "text" ? "modality-mismatch" : "unsupported-modality";
      out.push(rejection(code, `${where} must be an image-text question; GRPO for vision-language models needs an image.`));
      return;
    }
    const license = record.license as { spdx?: unknown; source?: unknown } | undefined;
    if (typeof license?.spdx !== "string" || license.spdx === "" || typeof license.source !== "string" || license.source.trim() === "") {
      out.push(rejection("unlicensed-data", `${where} has no license.spdx and license.source.`));
    } else if (!licenses.has(license.spdx)) {
      out.push(rejection("unlicensed-data", `${where} uses a license that is not in the allowed set.`));
    }
    const images = record.images === undefined ? [record.image] : record.images;
    if (record.image !== undefined && record.images !== undefined) {
      out.push(rejection("invalid-dataset", `${where} names both image and images; use one.`));
    } else if (!Array.isArray(images) || images.length === 0 || images.length > VLM_GRPO_MAX_IMAGES || images.some((image) => typeof image !== "string" || image === "")) {
      out.push(rejection("modality-mismatch", `${where} needs one to ${VLM_GRPO_MAX_IMAGES} images.`));
    }
    const reward = rewardProblem(record, hasScript);
    if (reward) out.push(rejection("invalid-dataset", `${where} ${reward}`));
    if (typeof record.answer !== "string" || normalizeAnswer(record.answer) === "") {
      out.push(rejection("invalid-dataset", `${where} needs a verifiable non-empty answer.`));
    }
    if (!vlmGrpoRecordSchema.safeParse(value).success && !out.some((r) => r.message.startsWith(where))) {
      out.push(rejection("invalid-dataset", `${where} does not match the record schema.`));
    }
  });
  return out;
}

/** Pure admission mirroring the worker's checks that need no file system access. */
export function admitVisionLanguageGrpo(input: VlmGrpoAdmissionInput): VlmAdmission {
  const rejections: VlmRejection[] = [...modelRejections(input.model)];
  const parsed = vlmGrpoHyperparametersSchema.safeParse(input.hyperparameters);
  if (!parsed.success) {
    rejections.push(rejection("invalid-hyperparameters", "Hyperparameters are out of range or malformed."));
  } else {
    const bad = (parsed.data.targetModules ?? []).filter((t) => !(VLM_LANGUAGE_LINEAR_TARGETS as readonly string[]).includes(t));
    if (bad.length > 0) {
      rejections.push(rejection("unsupported-target-module", `Unsupported LoRA targets: ${bad.join(", ")}. The vision encoder and projector stay frozen.`));
    }
    if (input.trainRecords.length > 0 && input.trainRecords.length < parsed.data.batchSize) {
      rejections.push(rejection("invalid-dataset", "train needs at least one full batch of image questions."));
    }
  }
  const hasScript = input.rewardScript !== undefined;
  if (hasScript && !vlmGrpoRewardScriptSchema.safeParse(input.rewardScript).success) {
    rejections.push(rejection("invalid-dataset", "The reward script must be a .py file name inside the dataset folder."));
  }
  rejections.push(...recordRejections("train", input.trainRecords, hasScript));
  rejections.push(...recordRejections("eval", input.evalRecords, hasScript));
  const seen = new Set<string>();
  for (const record of [...input.trainRecords, ...input.evalRecords]) {
    const id = (record as { id?: unknown } | null)?.id;
    if (typeof id !== "string") continue;
    if (seen.has(id)) rejections.push(rejection("invalid-dataset", `Record id ${JSON.stringify(id.slice(0, 64))} repeats; train and evaluation rows must be disjoint.`));
    seen.add(id);
  }
  return { admitted: rejections.length === 0, rejections };
}

const sha256 = z.string().regex(/^[0-9a-f]{64}$/u);
export const vlmGrpoHeldOutSummarySchema = z.strictObject({
  examples: z.number().int().min(0),
  rewardSum: z.number().min(0),
  meanReward: z.number().min(0).max(1).nullable(),
});
export type VlmGrpoHeldOutSummary = z.infer<typeof vlmGrpoHeldOutSummarySchema>;
const rowSchema = z.looseObject({ id: z.string(), expected: z.string(), answer: z.string(), reward: z.number().min(0).max(1) });

export const vlmGrpoEvaluationReportSchema = z.strictObject({
  protocol: z.literal(1),
  method: z.literal("grpo"),
  modelType: z.string().min(1).max(64),
  adapterSha256: sha256,
  frozenVisionDigest: sha256,
  processorSha256: sha256,
  evaluationDatasetSha256: sha256,
  rewardKinds: z.partialRecord(z.enum(["exact", "regex", "json", "script"]), z.number().int().min(0)).optional(),
  imagesPerRecord: z.record(z.string().regex(/^[1-4]$/u), z.number().int().min(0)).optional(),
  thresholds: z.strictObject({ heldOutRewardGain: z.number() }),
  base: vlmGrpoHeldOutSummarySchema,
  adapter: vlmGrpoHeldOutSummarySchema,
  deltas: z.strictObject({ heldOutRewardGain: z.number().finite() }),
  checks: z.strictObject({
    heldOutRewardGain: z.boolean(),
    chatAnswered: z.boolean(),
    allIterationsCompleted: z.boolean(),
    appliedUpdates: z.boolean(),
  }),
  training: z.strictObject({
    completedIterations: z.number().int().min(1),
    requestedIterations: z.number().int().min(1),
    appliedUpdates: z.number().int().min(0).nullable(),
    skippedBatches: z.number().int().min(0).nullable(),
    trainRewardFirst: z.number().min(0).max(1).nullable(),
    trainRewardLast: z.number().min(0).max(1).nullable(),
  }),
  chat: z.strictObject({
    id: z.string(),
    question: z.string(),
    answer: z.string(),
    expected: z.string(),
    correct: z.boolean(),
    images: z.number().int().min(1).max(VLM_GRPO_MAX_IMAGES).optional(),
    rewardType: z.enum(["exact", "regex", "json", "script"]).optional(),
  }),
  passed: z.boolean(),
  rows: z.strictObject({ base: z.array(rowSchema), adapter: z.array(rowSchema) }).optional(),
  reload: z.strictObject({ adapterTensorsCompared: z.number().int().min(1), visionDigestEqual: z.literal(true) }),
});
export type VlmGrpoEvaluationReport = z.infer<typeof vlmGrpoEvaluationReportSchema>;

/** Parses a worker report and rejects one whose checks or `passed` disagree with its own numbers. */
export function parseVlmGrpoEvaluationReport(value: unknown): VlmGrpoEvaluationReport {
  const report = vlmGrpoEvaluationReportSchema.parse(value);
  const gain = (report.adapter.meanReward ?? 0) - (report.base.meanReward ?? 0);
  const sameGain = Math.abs(gain - report.deltas.heldOutRewardGain) < 1e-9;
  const gainCheck = gain >= VLM_GRPO_HELD_OUT_REWARD_GAIN - 1e-9;
  const completed = report.training.completedIterations === report.training.requestedIterations;
  const updates = (report.training.appliedUpdates ?? 0) > 0;
  const consistent =
    sameGain &&
    gainCheck === report.checks.heldOutRewardGain &&
    report.checks.chatAnswered === report.chat.answer.trim().length > 0 &&
    updates === report.checks.appliedUpdates &&
    (completed || !report.checks.allIterationsCompleted);
  const passed = Object.values(report.checks).every(Boolean);
  if (!consistent || passed !== report.passed) throw new Error("The GRPO evaluation report disagrees with its own measurements.");
  return report;
}

/** What a GRPO vision-language job keeps of its independent evaluation (the full report stays on disk). */
export const vlmGrpoJobEvaluationSchema = z.strictObject({
  passed: z.boolean(),
  modelType: z.string().min(1).max(64),
  base: vlmGrpoHeldOutSummarySchema,
  adapter: vlmGrpoHeldOutSummarySchema,
  checks: vlmGrpoEvaluationReportSchema.shape.checks,
  appliedUpdates: z.number().int().min(0).nullable(),
  chatAnswer: z.string().max(512),
  chatCorrect: z.boolean(),
  completedIterations: z.number().int().min(1),
  requestedIterations: z.number().int().min(1),
  reportPath: z.string().max(4096),
});
export type VlmGrpoJobEvaluation = z.infer<typeof vlmGrpoJobEvaluationSchema>;
