/** Artifact-bound held-out evaluation reports for local Train → Adapters Fuse exports. */
import { z } from "zod";
import { ggufQuantizationSchema } from "./jobs.js";
import { adapterIdSchema } from "./protocol.js";

const evaluationSHA256 = z.string().regex(/^[0-9a-f]{64}$/u);
const evaluationMeasurementSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("measured"), value: z.number().finite() }),
  z.strictObject({ status: z.literal("missing"), reason: z.string().min(1).max(512) }),
]);
const evaluationArtifactSchema = z.strictObject({
  id: z.string().min(1).max(2048),
  sha256: evaluationSHA256.nullable(),
  reason: z.string().min(1).max(512).nullable(),
});

const componentName = z.string().min(1).max(256);
/** A hashed group of model files; absent groups carry a reason and no hash. */
const evaluationComponentSchema = z.strictObject({
  sha256: evaluationSHA256.nullable(),
  files: z.array(componentName).max(32),
  reason: z.string().min(1).max(512).nullable(),
});
const evaluationModelComponentsSchema = z.strictObject({
  config: evaluationComponentSchema,
  tokenizer: evaluationComponentSchema,
  processor: evaluationComponentSchema,
  generation: evaluationComponentSchema.extend({ temperature: z.number().finite().nullable() }),
  head: z.strictObject({
    sha256: evaluationSHA256.nullable(),
    tensors: z.array(componentName).max(16),
    tied: z.boolean(),
    reason: z.string().min(1).max(512).nullable(),
  }),
});
export type TrainingEvaluationModelComponents = z.infer<typeof evaluationModelComponentsSchema>;

const outputEquivalenceSchema = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("measured"),
    comparedPrompts: z.number().int().min(1).max(4),
    identicalPrompts: z.number().int().min(0).max(4),
    maxNewTokens: z.number().int().min(1).max(64),
    temperature: z.literal(0),
    divergences: z.array(z.strictObject({ prompt: z.number().int().min(0).max(3), position: z.number().int().min(0).max(64) })).max(4),
  }),
  z.strictObject({ status: z.literal("missing"), reason: z.string().min(1).max(512) }),
]);

const supportSchema = z.strictObject({
  modelType: z.string().min(1).max(64).nullable(),
  architecture: z.string().min(1).max(128).nullable(),
  training: z.enum(["supported", "unsupported", "unknown"]),
  trainingRuntime: z.string().min(1).max(64).nullable(),
  inference: z.literal("model-library"),
  ggufConversion: z.enum(["eligible", "ineligible", "unknown"]),
});

const ggufStatisticsSchema = <T extends z.ZodRawShape>(shape: T) =>
  z.discriminatedUnion("status", [
    z.strictObject({ status: z.literal("measured"), ...shape }),
    z.strictObject({ status: z.literal("missing"), reason: z.string().min(1).max(512) }),
  ]);

/**
 * GGUF export of an adapter (specs/training-evaluation-v153-row1423.md, "GGUF conversion check"):
 * the 16-bit GGUF that llama.cpp's converter wrote, reloaded from its own tensors.
 */
const ggufConversionSchema = z.strictObject({
  quantization: ggufQuantizationSchema,
  source: evaluationArtifactSchema,
  tensors: ggufStatisticsSchema({
    compared: z.number().int().min(1).max(1_000_000),
    identical: z.number().int().min(0).max(1_000_000),
    maxAbsDifference: z.number().finite().min(0),
  }),
  tokenizer: ggufStatisticsSchema({
    ggufTokens: z.number().int().min(0).max(10_000_000),
    vocabularyTokens: z.number().int().min(0).max(10_000_000),
    matching: z.number().int().min(0).max(10_000_000),
  }),
  measurement: evaluationMeasurementSchema,
  outputEquivalence: outputEquivalenceSchema,
});
export type TrainingEvaluationGgufConversion = z.infer<typeof ggufConversionSchema>;

/** Local held-out measurements bound to the exact training and exported artifact hashes. */
export const trainingEvaluationReportSchema = z
  .strictObject({
    format: z.literal("orvlet.training-evaluation"),
    version: z.literal(1),
    id: z.string().uuid(),
    createdAt: z.number().int().positive(),
    trainingJobId: adapterIdSchema,
    trainingDatasetSHA256: evaluationSHA256,
    method: z.enum(["sft", "dpo", "grpo", "decision"]),
    metric: z.strictObject({
      name: z.enum(["sft-token-negative-log-likelihood", "dpo-objective-loss", "grpo-exact-match-reward", "decision-candidate-logloss-brier"]),
      label: z.string().min(1).max(100),
      unit: z.enum(["nats/token", "loss", "fraction"]),
    }),
    evaluation: z.strictObject({
      split: z.enum(["test", "validation", "unavailable"]),
      splitSHA256: evaluationSHA256.nullable(),
      splitRows: z.number().int().nonnegative().max(1_000_000),
      evaluatedRows: z.number().int().nonnegative().max(1_000_000),
      evaluatedRowsSHA256: evaluationSHA256.nullable(),
      seed: z.number().int().min(0).max(4_294_967_295).nullable(),
      settings: z.strictObject({
        maxSequenceLength: z.number().int().min(64).max(32_768),
        batchSize: z.number().int().min(1).max(64),
        validationBatches: z.number().int().min(-1).max(10_000),
        dpoBeta: z.number().min(0.01).max(1).nullable(),
        grpoGroupSize: z.number().int().min(2).max(8).nullable(),
        grpoTemperature: z.number().min(0.1).max(2).nullable(),
      }),
      reason: z.string().min(1).max(512).nullable(),
    }),
    artifacts: z.strictObject({
      baseModel: evaluationArtifactSchema,
      adapter: evaluationArtifactSchema,
      fusedModel: evaluationArtifactSchema,
    }),
    measurements: z.strictObject({
      baseModel: evaluationMeasurementSchema,
      trainedAdapter: evaluationMeasurementSchema,
      reloadedFusedModel: evaluationMeasurementSchema,
    }),
    evidenceVerified: z.boolean(),
    /** Additive (row 1423 v300 cases): absent in reports written before these fields. */
    components: z
      .strictObject({
        baseModel: evaluationModelComponentsSchema,
        /** Absent for a GGUF export: its configuration and tokenizer live inside the GGUF file. */
        fusedModel: evaluationModelComponentsSchema.optional(),
        adapterConfig: evaluationComponentSchema,
      })
      .optional(),
    outputEquivalence: outputEquivalenceSchema.optional(),
    support: supportSchema.optional(),
    gguf: ggufConversionSchema.optional(),
  })
  .superRefine((report, context) => {
    const expectedMetric = report.method === "sft"
      ? { name: "sft-token-negative-log-likelihood", unit: "nats/token" }
      : report.method === "dpo"
        ? { name: "dpo-objective-loss", unit: "loss" }
        : { name: "grpo-exact-match-reward", unit: "fraction" };
    if (report.metric.name !== expectedMetric.name || report.metric.unit !== expectedMetric.unit) {
      context.addIssue({ code: "custom", path: ["metric"], message: "The metric does not match the training objective." });
    }
    if ((report.method === "dpo") !== (report.evaluation.settings.dpoBeta !== null)) {
      context.addIssue({ code: "custom", path: ["evaluation", "settings", "dpoBeta"], message: "DPO beta must match the selected method." });
    }
    const hasGrpoGroup = report.evaluation.settings.grpoGroupSize !== null;
    const hasGrpoTemperature = report.evaluation.settings.grpoTemperature !== null;
    if (hasGrpoGroup !== hasGrpoTemperature || (report.method === "grpo") !== hasGrpoGroup) {
      context.addIssue({ code: "custom", path: ["evaluation", "settings"], message: "GRPO sampling settings must match the selected method." });
    }
    if (report.evaluation.evaluatedRows > report.evaluation.splitRows) {
      context.addIssue({ code: "custom", path: ["evaluation", "evaluatedRows"], message: "Measured rows exceed the split size." });
    }
    if (report.evaluation.split === "unavailable") {
      if (report.evaluation.splitSHA256 !== null || report.evaluation.splitRows !== 0 || report.evaluation.evaluatedRows !== 0) {
        context.addIssue({ code: "custom", path: ["evaluation"], message: "An unavailable split cannot include split evidence." });
      }
    } else if (report.evaluation.splitSHA256 === null || report.evaluation.splitRows === 0) {
      context.addIssue({ code: "custom", path: ["evaluation"], message: "A selected split needs a hash and at least one row." });
    }
    if ((report.evaluation.evaluatedRows === 0) !== (report.evaluation.evaluatedRowsSHA256 === null)) {
      context.addIssue({ code: "custom", path: ["evaluation", "evaluatedRowsSHA256"], message: "The measured prefix digest must match the measured row count." });
    }
    for (const [path, equivalence] of [
      [["outputEquivalence"], report.outputEquivalence],
      [["gguf", "outputEquivalence"], report.gguf?.outputEquivalence],
    ] as const) {
      if (equivalence?.status !== "measured") continue;
      const prompts = new Set(equivalence.divergences.map((item) => item.prompt));
      if (
        equivalence.identicalPrompts + equivalence.divergences.length !== equivalence.comparedPrompts ||
        prompts.size !== equivalence.divergences.length ||
        equivalence.divergences.some((item) => item.prompt >= equivalence.comparedPrompts || item.position > equivalence.maxNewTokens)
      ) {
        context.addIssue({ code: "custom", path: [...path], message: "The output comparison counts are inconsistent." });
      }
    }
    const tensors = report.gguf?.tensors;
    if (tensors?.status === "measured" && tensors.identical > tensors.compared) {
      context.addIssue({ code: "custom", path: ["gguf", "tensors"], message: "Identical tensors exceed the compared tensors." });
    }
    const tokens = report.gguf?.tokenizer;
    if (tokens?.status === "measured" && tokens.matching > Math.min(tokens.ggufTokens, tokens.vocabularyTokens)) {
      context.addIssue({ code: "custom", path: ["gguf", "tokenizer"], message: "Matching tokens exceed the compared vocabularies." });
    }
    if (
      report.evidenceVerified &&
      (!report.evaluation.evaluatedRows || report.evaluation.reason !== null || Object.values(report.artifacts).some((artifact) => artifact.sha256 === null || artifact.reason !== null))
    ) {
      context.addIssue({ code: "custom", path: ["evidenceVerified"], message: "Verified evidence needs measured rows and all three artifact hashes." });
    }
  });

export type TrainingEvaluationReport = z.infer<typeof trainingEvaluationReportSchema>;
