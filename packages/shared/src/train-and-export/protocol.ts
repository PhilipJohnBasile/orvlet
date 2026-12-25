/**
 * Renderer ↔ Main messages for Settings → Model library → Train (specs/train-and-export.md). One
 * validated request union on one IPC channel; Main answers with a result and, for most requests, the
 * current state.
 */
import { adapterBundleRequestSchemas } from "./adapterBundleRow2639.js";
import { trainingSourceRequestSchemas } from "./trainingSourcesRow2737.js";
import { modelSurgeryRequestSchemas } from "./modelSurgeryRow2786.js";
import { verifierLabRequestSchemas } from "./verifierLabRow2796.js";
import { studioTrainRequestSchemas } from "./studioRequests.js";
import { z } from "zod";
import { acknowledgeLicensesSchema, lineageRequestSchemas } from "./modelLineageRows2815-2816.js";
import { backgroundRequestFields } from "./hyperparameterSweepRow2810.js";
import { adapterIdSchema } from "./protocolViews.js";
import { externalAdapterRequestSchemasFor, fuseModeSchema } from "./externalAdapterImport.js";
import { checkQuantizeMlxRecipeRequest, quantizeMlxRecipeRequestSchemaFor } from "./quantizeMlxRecipeRow1712.js";
import { preferenceDraftSchema, preferenceDigestSchema } from "./preferenceCuration.js";
import { trainingHyperparametersSchema } from "./hyperparameters.js";
import {
  gatherCalibrationTracesRequestSchema,
  ggufCalibrationSourceSchema,
  ggufTensorTypeOverrideSchema,
  measureGgufCalibrationRequestSchema,
} from "./ggufCalibrationRow2803.js";
import { decisionLabelProvenanceSchema } from "./decisionTrainingV153Row1431.js";
import { datasetAssemblyPlanSchema, preparedDatasetIdSchema, previewTokensRequestSchema } from "./preparation.js";
import {
  coremlPalettizeBitsSchema,
  coremlPalettizeGroupSizeSchema,
  coremlPalettizeModeSchema,
  ggufQuantizationSchema,
  mlxQuantizeBitsSchema,
  mlxQuantizeGroupSizeSchema,
} from "./jobs.js";
import { cancelMetalKernelRequestSchema, runMetalKernelRequestSchema } from "./metalKernelV153Row503.js";
import { datasetCatalogRequestSchemas } from "./datasetCatalogV153Row1418.js";
import {
  researchLibraryRequestSchemas,
} from "./researchLibraryV153Row1613.js";
import {
  modelLabLifecycleRequestSchemas,
} from "./modelLabLifecyclePersistenceRows1614-1615.js";
import { distributedRunRequestSchemas } from "./distributedTrainingV153Row1563.js";
import {  } from "./temporalAdapterV153Row1560.js";
import { temporalAdapterRequestPlanSchema } from "./temporalAdapterQualificationV153Row1560.js";
import { audioTrainingRouteIdSchema } from "./audioTrainingV153Row1558.js";
import { vlmHyperparametersSchema } from "./visionLanguageTrainingV153Row1557.js";
import { vlmGrpoHyperparametersSchema, vlmGrpoRewardScriptSchema } from "./visionLanguageGrpoRow1635.js";
import { mtpAdapterRequestSchemas } from "./mtpAdapterTrainingRow523.js";
import { learnedFactIdSchema, learnedFactInputSchema } from "./learnedFactsRow1639.js";
import { structuredPruningRecoveryProblem, structuredPruningRequestSchema } from "./structuredPruningRow1561.js";
import { shortlistDrafterRequestSchema } from "./shortlistDrafterRow1690.js";
import { pretrainingExperimentDraftSchema, pretrainingExperimentIdSchema } from "./pretrainingExperimentRow1564.js";
import { externalTrainingRequestSchemas } from "./externalTrainingJobsRow1562.js";
import { runnerTrainingRequestSchemas } from "./runnerTrainingJobsRow1562.js";
import { distillationRequestSchemas } from "./teacherDistillationV153.js";
import { distillationTeacherProblem } from "./teacherRouteRow1554.js";
import {
  SYNTHETIC_RECIPE_MAX_COUNT,
  syntheticTrainingRecipeDraftSchema,
} from "./syntheticRecipesV153Row1421.js";

const absolutePath = z.string().min(1).max(4096).startsWith("/");
const modelId = z.string().min(1).max(2048);
const jobId = adapterIdSchema;
/** A new model or adapter name: letters, digits, spaces, `.`, `_` and `-`. */
export const trainingOutputNameSchema = z.string().min(1).max(80).regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]*$/u, "Use letters, digits, spaces, '.', '_' and '-'.");

/** Calibration-driven affine mixed-precision levels supported by the local MLX oQ converter. */
export const MLX_OQ_LEVELS = ["2", "2.5", "2.7", "3", "3.5", "4", "5", "6"] as const;
export const mlxOQLevelSchema = z.enum(MLX_OQ_LEVELS);
export type MlxOQLevel = z.infer<typeof mlxOQLevelSchema>;
export const MLX_JANG_PROFILES = ["JANG_2M", "JANG_2L", "JANG_3M", "JANG_4M", "JANG_6M"] as const;
export const mlxJangProfileSchema = z.enum(MLX_JANG_PROFILES);
export type MlxJangProfile = z.infer<typeof mlxJangProfileSchema>;
const OQ_BASE_BITS: Record<MlxOQLevel, number> = { "2": 2, "2.5": 2, "2.7": 2, "3": 3, "3.5": 3, "4": 4, "5": 5, "6": 6 };
const JANG_MLP_BITS: Record<MlxJangProfile, number> = { JANG_2M: 2, JANG_2L: 2, JANG_3M: 3, JANG_4M: 4, JANG_6M: 6 };

const quantizeMlxRequestSchema = z.object({
  op: z.literal("quantizeMlx"),
  model: modelId,
  name: trainingOutputNameSchema,
  bits: mlxQuantizeBitsSchema,
  groupSize: mlxQuantizeGroupSizeSchema.optional(),
  method: z.enum(["uniform", "oq", "palette", "nvfp4", "jang"]).optional(),
  oqLevel: mlxOQLevelSchema.optional(),
  jangProfile: mlxJangProfileSchema.optional(),
  acknowledgeLicenses: acknowledgeLicensesSchema,
});

/**
 * Offline GGUF-to-MLX conversion of a Library GGUF chat model of a reviewed architecture (qwen3,
 * qwen3moe) into a new MLX model folder (specs/vmlx-model-conversions.md, "GGUF to MLX conversion").
 */
const convertGgufToMlxRequestSchema = z.object({
  op: z.literal("convertGgufToMlx"),
  model: modelId,
  name: trainingOutputNameSchema,
  bits: z.union([z.literal(4), z.literal(8)]).optional(),
  acknowledgeLicenses: acknowledgeLicensesSchema,
}).strict();

/**
 * Core ML palettization of a sentence encoder from the Library (specs/coreml-palettization-row-1185.md):
 * post-training k-means or training-aware (DKM) lookup tables, with every fifth sentence of the text file
 * held out for the quality report.
 */
const palettizeCoremlRequestSchema = z
  .object({
    op: z.literal("palettizeCoreml"),
    model: modelId,
    name: trainingOutputNameSchema,
    mode: coremlPalettizeModeSchema,
    bits: coremlPalettizeBitsSchema,
    groupSize: coremlPalettizeGroupSizeSchema,
    /** One sentence per line; at least 10 lines. */
    textPath: absolutePath,
    /** Training-aware only: optimizer steps of distillation to the fp32 encoder. */
    steps: z.number().int().min(1).max(5000).optional(),
  })
  .strict();

/**
 * Image diffusion / paired-edit adapter training (specs/diffusion-adapter-training-row-1559.md). The
 * paths come from native pickers; Main passes them to `orvlet-engine diffusion-train`, which validates
 * the Stable Diffusion or FLUX.2 Klein folder and the licensed dataset and refuses everything it does not support.
 */
export const diffusionAdapterRequestSchema = z.object({
  op: z.literal("trainDiffusionAdapter"),
  modelPath: absolutePath,
  datasetPath: absolutePath,
  name: trainingOutputNameSchema,
  rank: z.number().int().min(1).max(64).optional(),
  alpha: z.number().min(0.25).max(128).optional(),
  steps: z.number().int().min(1).max(20000).optional(),
  batchSize: z.number().int().min(1).max(8).optional(),
  learningRate: z.number().positive().max(0.01).optional(),
  resolution: z.number().int().min(64).max(512).multipleOf(64).optional(),
  seed: z.number().int().min(0).max(4294967295).optional(),
  strength: z.number().min(0.2).max(1).optional(),
  guidance: z.number().min(0).max(30).optional(),
  captionDropout: z.number().min(0).max(0.5).optional(),
  previewSteps: z.number().int().min(1).max(50).optional(),
}).strict();

export const trainingRequestSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("state") }),
  z.object({ op: z.literal("listSyntheticRecipes") }).strict(),
  z.object({
    op: z.literal("saveSyntheticRecipe"),
    id: z.string().uuid().optional(),
    expectedSHA256: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
    recipe: syntheticTrainingRecipeDraftSchema,
  }).strict(),
  z.object({
    op: z.literal("generateSyntheticSamples"),
    requestId: z.string().uuid(),
    recipeId: z.string().uuid(),
    recipeSHA256: z.string().regex(/^[0-9a-f]{64}$/u),
    modelId,
    seed: z.string().min(1).max(2048),
    sampleCount: z.number().int().min(1).max(SYNTHETIC_RECIPE_MAX_COUNT),
  }).strict(),
  z.object({ op: z.literal("cancelSyntheticGeneration"), requestId: z.string().uuid() }).strict(),
  z.object({ op: z.literal("loadSyntheticRecipeRun"), runId: z.string().uuid() }).strict(),
  z.object({
    op: z.literal("reviewSyntheticSample"),
    runId: z.string().uuid(),
    sampleId: z.string().uuid(),
    review: z.enum(["accepted", "rejected"]),
  }).strict(),
  z.object({ op: z.literal("verifySyntheticSamples"), runId: z.string().uuid(), requestId: z.string().uuid().optional() }).strict(),
  z.object({ op: z.literal("cancelSyntheticVerification"), requestId: z.string().uuid() }).strict(),
  z.object({ op: z.literal("exportSyntheticAcceptedSamples"), runId: z.string().uuid() }).strict(),
  z.object({ op: z.literal("savePreferencePairs"), draft: preferenceDraftSchema }),
  z.object({ op: z.literal("listPreferencePairs") }),
  z.object({ op: z.literal("loadPreferencePairs"), id: preparedDatasetIdSchema }),
  z.object({ op: z.literal("exportPreferencePairs"), id: preparedDatasetIdSchema, sourceSHA256: preferenceDigestSchema }),
  z.object({ op: z.literal("reviewPreferencePairs"), id: preparedDatasetIdSchema, sourceSHA256: preferenceDigestSchema }),
  z.object({ op: z.literal("probePython"), path: absolutePath }),
  z.object({ op: z.literal("usePython"), path: absolutePath }),
  z.object({ op: z.literal("forgetPython") }),
  z.object({ op: z.literal("findPythons") }),
  z.object({ op: z.literal("createEnvironment"), basePython: absolutePath, includeGgufConversion: z.boolean(), includeAudioTraining: z.boolean().optional(), includeDocumentParsers: z.boolean().optional(), includeSpeechModels: z.boolean().optional() }),
  /** Downloads a licence-gated speech model from its ORIGINAL repository with the user's own Hugging Face token (row 2923); never a mirror. */
  z.object({ op: z.literal("downloadGatedModel"), repository: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u), token: z.string().min(1).max(512).optional() }),
  z.object({ op: z.literal("validateDataset"), path: absolutePath }),
  z.object({ op: z.literal("inspectDatasetSource"), path: absolutePath }),
  z.object({ op: z.literal("reviewDatasetAssembly"), plan: datasetAssemblyPlanSchema, previousReviewId: preparedDatasetIdSchema.optional() }),
  z.object({ op: z.literal("prepareDatasetAssembly"), reviewId: preparedDatasetIdSchema }),
  z.object({
    op: z.literal("estimate"),
    model: modelId,
    hyperparameters: trainingHyperparametersSchema,
    /** Row 2808: mean tokens of one dataset example (estimated), so the plan's step time uses real lengths. */
    meanExampleTokens: z.number().int().positive().max(1_000_000).optional(),
  }),
  z.object({
    op: z.literal("startTraining"),
    model: modelId,
    datasetPath: absolutePath.optional(),
    preparedDatasetId: preparedDatasetIdSchema.optional(),
    syntheticExportId: z.string().uuid().optional(),
    syntheticExportManifestSHA256: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
    name: trainingOutputNameSchema,
    hyperparameters: trainingHyperparametersSchema,
    /** Row 1431: required exactly for `method: "decision"` (enforced in the refinement below). */
    decisionProvenance: decisionLabelProvenanceSchema.optional(),
    /**
     * Row 1614: run this fine-tune as the candidate of a recorded `local-fine-tune` retrain plan.
     * Main checks the dataset hash against the plan and gives the job the plan's candidate id.
     */
    retrainPlanId: z.string().uuid().optional(),
    /** Row 2808: mean tokens of one dataset example (estimated), for the job's time plan. */
    meanExampleTokens: z.number().int().positive().max(1_000_000).optional(),
  }).extend(backgroundRequestFields),
  z.object({ op: z.enum(["pause", "resume", "stop", "removeJob"]), jobId }),
  z.object({ op: z.literal("deleteAdapter"), adapterId: adapterIdSchema }),
  ...externalAdapterRequestSchemasFor(absolutePath, modelId, trainingOutputNameSchema),
  z.object({
    op: z.literal("fuse"),
    adapterId: adapterIdSchema,
    name: trainingOutputNameSchema,
    baseModel: modelId.optional(),
    fuseMode: fuseModeSchema.optional(),
    calibrationPath: absolutePath.optional(),
    acknowledgeLicenses: acknowledgeLicensesSchema,
  }),
  z.object({
    op: z.literal("exportGguf"),
    adapterId: adapterIdSchema.optional(),
    /** Quantize-only: a 16- or 32-bit GGUF from the Library (catalog id). */
    model: modelId.optional(),
    name: trainingOutputNameSchema,
    quantization: ggufQuantizationSchema,
    /** Row 2805: build an importance matrix from this set before quantizing. */
    calibration: ggufCalibrationSourceSchema.optional(),
    /** Row 2805: `pattern=type` per-tensor overrides applied by the quantizer. */
    tensorTypes: z.array(ggufTensorTypeOverrideSchema).max(512).optional(),
  }),
  /** Local MLX conversion: uniform affine, bounded oQ, MXFP4 codebook, or documented JANG profiles. */
  quantizeMlxRequestSchema,
  quantizeMlxRecipeRequestSchemaFor(trainingOutputNameSchema, modelId, acknowledgeLicensesSchema),
  convertGgufToMlxRequestSchema,
  palettizeCoremlRequestSchema,
  /** Train a Stable Diffusion or FLUX.2 Klein attention LoRA from captions (or paired edits for Stable Diffusion), then re-evaluate the reloaded file. */
  diffusionAdapterRequestSchema,
  /** Structured pruning with recovery and a quality floor (specs/structured-pruning-row1561.md). */
  structuredPruningRequestSchema,
  /** Row 1690: shortlist drafter training (specs/orvlet-engine-eagle4-speculation-rows-1688-1690.md). */
  shortlistDrafterRequestSchema,
  ...lineageRequestSchemas(modelId, trainingOutputNameSchema, absolutePath), // Rows 2815-2816: lineage graph, card and replay.
  z.object({ op: z.literal("loadTemporalClipManifest"), path: absolutePath }).strict(),
  z.object({ op: z.literal("reviewTemporalAdapterPlan"), plan: temporalAdapterRequestPlanSchema }).strict(),
  z.object({ op: z.literal("qualifyTemporalAdapterRoute"), plan: temporalAdapterRequestPlanSchema }).strict(),
  z.object({
    op: z.literal("trainAudioAdapter"),
    routeId: audioTrainingRouteIdSchema,
    /** Absolute path of an `orvlet.audio-training-manifest` JSON file; its audio sits beside it. */
    manifestPath: absolutePath,
    /** Absolute path of the local speech model folder (MLX Whisper layout). */
    modelDirectory: absolutePath,
    name: trainingOutputNameSchema,
  }).strict(),
  /** Vision-language adapter on the local MLX route (row 1557, specs/train-vision-language-adapters-row1557.md). */
  z.object({
    op: z.literal("startVisionLanguageTraining"),
    model: modelId,
    datasetDirectory: absolutePath,
    name: trainingOutputNameSchema,
    hyperparameters: vlmHyperparametersSchema,
    replayResponses: z.enum(["reference", "base-model"]).optional(),
  }).strict(),
  /** GRPO for a vision-language model on the local MLX route (row 1635, specs/train-vlm-grpo-row-1635.md). */
  z.object({
    op: z.literal("startVisionLanguageGrpoTraining"),
    model: modelId,
    datasetDirectory: absolutePath,
    name: trainingOutputNameSchema,
    hyperparameters: vlmGrpoHyperparametersSchema,
    /** A user reward function: a .py file directly inside the dataset folder. */
    rewardScript: vlmGrpoRewardScriptSchema.optional(),
  }).strict(),
  /** Learned facts (row 1639, specs/learned-facts-row-1639.md): the bank view, learn one approved fact, remove one. */
  z.object({ op: z.literal("learnedFactsState"), model: modelId }).strict(),
  z.object({ op: z.literal("learnFact"), model: modelId, fact: learnedFactInputSchema }).strict(),
  z.object({ op: z.literal("removeLearnedFact"), model: modelId, factId: learnedFactIdSchema }).strict(),
  /** Row 1564: one bounded pretraining experiment (specs/small-model-pretraining-row1564.md). */
  z.object({ op: z.literal("startPretraining"), experiment: pretrainingExperimentDraftSchema }).strict(),
  /** Row 1564: the exact files an external run would upload plus the provider's quote; sends nothing. */
  z.object({ op: z.literal("planPretrainingUpload"), providerId: z.string().min(1).max(120), experiment: pretrainingExperimentDraftSchema }).strict(),
  z.object({ op: z.literal("verifyPretraining"), experimentId: pretrainingExperimentIdSchema }).strict(),
  z.object({ op: z.literal("removePretraining"), experimentId: pretrainingExperimentIdSchema }).strict(),
  /** Developer tool (row 503): one approved, cancellable run of the Engine's `metal-kernel` command. */
  runMetalKernelRequestSchema,
  cancelMetalKernelRequestSchema,
  ...datasetCatalogRequestSchemas,
  ...distributedRunRequestSchemas,
  ...externalTrainingRequestSchemas,
  ...runnerTrainingRequestSchemas,
  /** Rows 1552-1554: teacher-to-student distillation (specs/teacher-distillation-v153.md). */
  ...distillationRequestSchemas,
  /** Row 1613: Model Lab research library (specs/model-lab-research-library.md). */
  ...researchLibraryRequestSchemas,
  /** Rows 1614–1615: Main-owned lifecycle records (specs/model-lab-lifecycle-rows-1614-1616.md). */
  ...modelLabLifecycleRequestSchemas, ...adapterBundleRequestSchemas, ...trainingSourceRequestSchemas, ...studioTrainRequestSchemas, ...mtpAdapterRequestSchemas, previewTokensRequestSchema, gatherCalibrationTracesRequestSchema, measureGgufCalibrationRequestSchema, ...modelSurgeryRequestSchemas, ...verifierLabRequestSchemas, // Row 2800 token preview; Row 523: MTP-head adapter training (specs/train-mtp-adapters.md).
]).superRefine((request, context) => {
  if (request.op === "startDistillation") {
    const problem = distillationTeacherProblem(request);
    if (problem) context.addIssue({ code: "custom", path: ["teacherRoute"], message: problem });
  }
  if (request.op === "palettizeCoreml" && request.mode === "ptq" && request.steps !== undefined) {
    context.addIssue({ code: "custom", path: ["steps"], message: "Post-training palettization has no training steps." });
  }
  if (request.op === "pruneModel") {
    const problem = structuredPruningRecoveryProblem(request);
    if (problem) context.addIssue({ code: "custom", path: ["recoveredModel"], message: problem });
  }
  if (request.op === "saveSyntheticRecipe" && Boolean(request.id) !== Boolean(request.expectedSHA256)) {
    context.addIssue({ code: "custom", path: ["expectedSHA256"], message: "Editing needs the saved recipe digest." });
  }
  if (request.op === "startTraining") {
    // Row 1431: decision training is admitted only from a reviewed prepared snapshot with a
    // recorded provenance declaration; other methods carry no decision provenance.
    if (request.hyperparameters.method === "decision") {
      if (!request.preparedDatasetId || request.datasetPath) {
        context.addIssue({ code: "custom", path: ["preparedDatasetId"], message: "Decision training needs a reviewed prepared dataset, not a single source file." });
      }
      if (!request.decisionProvenance) {
        context.addIssue({ code: "custom", path: ["decisionProvenance"], message: "Decision training needs the reviewed label provenance declaration." });
      }
    } else if (request.decisionProvenance !== undefined) {
      context.addIssue({ code: "custom", path: ["decisionProvenance"], message: "Label provenance applies to decision training only." });
    }
    const hasExportId = request.syntheticExportId !== undefined;
    const hasManifestDigest = request.syntheticExportManifestSHA256 !== undefined;
    if (hasExportId !== hasManifestDigest) {
      context.addIssue({ code: "custom", path: ["syntheticExportManifestSHA256"], message: "Synthetic training provenance needs both its export ID and manifest digest." });
    } else if (hasExportId && (!request.datasetPath || request.preparedDatasetId)) {
      context.addIssue({ code: "custom", path: ["datasetPath"], message: "Synthetic provenance needs its exact JSONL file, not a prepared-dataset selection." });
    }
  }
  if (request.op !== "quantizeMlx") return request.op === "quantizeMlxRecipe" ? checkQuantizeMlxRecipeRequest(request, context) : undefined;
  const method = request.method ?? "uniform";
  const invalid = (message: string, path: "method" | "bits" | "groupSize" | "oqLevel" | "jangProfile") => context.addIssue({ code: "custom", message, path: [path] });
  if (method === "uniform" && (request.oqLevel !== undefined || request.jangProfile !== undefined)) {
    invalid("Uniform quantization cannot include an oQ level or JANG profile.", "method");
  } else if (method === "uniform" && request.groupSize === 16) {
    invalid("Group size 16 is used only by NVFP4.", "groupSize");
  } else if (method === "oq") {
    const baseBits = request.oqLevel ? OQ_BASE_BITS[request.oqLevel] : undefined;
    if (!request.oqLevel || request.jangProfile !== undefined) invalid("oQ needs one supported level and no JANG profile.", "oqLevel");
    if (baseBits !== request.bits) invalid("The oQ level and base bit width do not match.", "bits");
    if (request.groupSize !== undefined && request.groupSize !== 64) invalid("oQ uses group size 64.", "groupSize");
  } else if (method === "palette") {
    if (request.oqLevel !== undefined || request.jangProfile !== undefined) invalid("MXFP4 cannot include an oQ level or JANG profile.", "method");
    if (request.bits !== 4) invalid("MXFP4 uses four bits.", "bits");
    if (request.groupSize !== 32) invalid("MXFP4 uses group size 32.", "groupSize");
  } else if (method === "nvfp4") {
    if (request.oqLevel !== undefined || request.jangProfile !== undefined) invalid("NVFP4 cannot include an oQ level or JANG profile.", "method");
    if (request.bits !== 4) invalid("NVFP4 uses four bits.", "bits");
    if (request.groupSize !== 16) invalid("NVFP4 uses group size 16.", "groupSize");
  } else if (method === "jang") {
    const mlpBits = request.jangProfile ? JANG_MLP_BITS[request.jangProfile] : undefined;
    if (!request.jangProfile || request.oqLevel !== undefined) invalid("JANG needs one supported profile and no oQ level.", "jangProfile");
    if (mlpBits !== request.bits) invalid("The JANG profile and MLP bit width do not match.", "bits");
    if (request.groupSize !== undefined && request.groupSize !== 64) invalid("JANG uses group size 64.", "groupSize");
  }
});
export type TrainingRequest = z.infer<typeof trainingRequestSchema>;

export * from "./protocolViews.js";
