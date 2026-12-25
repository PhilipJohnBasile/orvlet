/** Training state, adapter and result views (split from protocol.ts to keep that file under the line limit). */
import { z } from "zod";
import type { StudioResultFields } from "./studioResult.js";
import { trainingHyperparametersSchema } from "./hyperparameters.js";
import {
  adapterFormatSchema,
  adapterSourceKindSchema,
  adapterWeightFileSchema,
  externalAdapterPatternSchema,
  externalAdapterRankPatternSchema,
  type ExternalAdapterInspection,
} from "./externalAdapterImport.js";
import { decisionAdapterReceiptSchema } from "./decisionTrainingV153Row1431.js";
import { trainingJobSchema } from "./jobs.js";
import { type DatasetCatalogResult } from "./datasetCatalogV153Row1418.js";
import { type ResearchLibraryResult, type ResearchPaperLinkIndexEntry } from "./researchLibraryV153Row1613.js";
import { type ClassicalDatasetCsv, type ModelLabLifecycleView } from "./modelLabLifecyclePersistenceRows1614-1615.js";
import { type DistributedRunSummary } from "./distributedTrainingV153Row1563.js";
import { type TemporalAdmission } from "./temporalAdapterV153Row1560.js";
import { type TemporalCheckpointQualificationRecord, type TemporalClipManifest, type TemporalQualificationRecord } from "./temporalAdapterQualificationV153Row1560.js";
import { type AudioAdapterTrainingOutcome } from "./audioTrainingV153Row1558.js";
import { type LearnedFactsView } from "./learnedFactsRow1639.js";
import { type PretrainingExperimentView } from "./pretrainingExperimentRow1564.js";
import { type ExternalTrainingView } from "./externalTrainingJobsRow1562.js";
import { type RunnerTrainingView } from "./runnerTrainingJobsRow1562.js";
import { type DistillationCurriculumView, type DistillationExperimentView } from "./teacherDistillationV153.js";
import {
  type SyntheticTrainingRecipe,
  type SyntheticTrainingRecipeExport,
  type SyntheticTrainingRecipeList,
  type SyntheticTrainingRun,
} from "./syntheticRecipesV153Row1421.js";

export const adapterIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/u);
const modelId = z.string().min(1).max(2048);

export const adapterRecordSchema = z
  .object({
    format: z.literal("orvlet.adapter"),
    version: z.literal(1),
    id: adapterIdSchema,
    name: z.string().max(120),
    baseModel: modelId,
    datasetName: z.string().max(512),
    datasetSHA256: z.string().regex(/^[0-9a-f]{64}$/u),
    trainExamples: z.number().int().nonnegative(),
    validExamples: z.number().int().nonnegative(),
    trainTokens: z.number().int().nonnegative().optional(),
    hyperparameters: trainingHyperparametersSchema,
    iterations: z.number().int().nonnegative(),
    finalTrainLoss: z.number().finite().nullable(),
    finalValidLoss: z.number().finite().nullable(),
    peakMemoryBytes: z.number().int().nonnegative().nullable(),
    trainedSeconds: z.number().nonnegative().nullable(),
    tokensPerSecond: z.number().nonnegative().nullable(),
    mlxLm: z.string().max(64).nullable(),
    python: z.string().max(64).nullable(),
    createdAt: z.number(),
    adapterSHA256: z.string().regex(/^[0-9a-f]{64}$/u),
    /** Row 1431: present on adapters trained with `method: "decision"`. */
    decision: decisionAdapterReceiptSchema.optional(),
    /** Row 2737: the training sources this adapter was trained on, each with a lane (ship, research-only, held). */
    trainingSources: z.array(z.object({ id: z.string().max(120), license: z.string().max(200), lane: z.enum(["ship", "research-only", "held"]), provenance: z.string().max(1000) }).strict()).max(200).optional(),
    /** External PEFT / GGUF LoRA import metadata (backward-compatible optional fields). */
    adapterFormat: adapterFormatSchema.optional(),
    rank: z.number().int().positive().max(4096).optional(),
    loraAlpha: z.number().finite().positive().max(65_536).optional(),
    targetModules: z.array(z.string().min(1).max(200)).max(256).optional(),
    sourceKind: adapterSourceKindSchema.optional(),
    weightFile: adapterWeightFileSchema.optional(),
    rankPattern: externalAdapterRankPatternSchema.optional(),
    alphaPattern: externalAdapterPatternSchema.optional(),
    useRslora: z.boolean().optional(),
    sourceBaseModel: modelId.optional(),
  })
  .passthrough();
export type AdapterRecord = z.infer<typeof adapterRecordSchema>;

export interface TrainingAdapterView {
  readonly record: AdapterRecord;
  readonly sizeBytes: number;
  readonly path: string;
  readonly evaluationReports?: readonly import("./trainingEvaluationV153Row1423.js").TrainingEvaluationReport[];
}

export interface TrainingAddonView {
  /** The chosen interpreter, when one was saved. */
  readonly python?: string;
  readonly managed: boolean;
  readonly assessment?: import("./addon.js").PythonAssessment;
  /** Why the saved interpreter could not be probed now. */
  readonly problem?: string;
  /** The interpreter's physical identity recorded when it was chosen (absent for older choices). */
  readonly provenance?: { readonly realPath: string; readonly sha256: string; readonly size: number; readonly version: string };
  /** Where Orvlet's managed environment would be created. */
  readonly managedPath: string;
}

export interface TrainingStateView {
  readonly addon: TrainingAddonView;
  readonly jobs: readonly z.infer<typeof trainingJobSchema>[];
  readonly adapters: readonly TrainingAdapterView[];
  readonly mtpAdapters?: readonly import("./mtpAdapterTrainingRow523.js").MtpAdapterView[]; // Row 523: recorded MTP-head adapters (absent from older builds).
  /** llama.cpp's converter shipped with this build (GGUF export needs it). */
  readonly converterAvailable: boolean;
  /** The engine executable (adapters and quantizing need it). */
  readonly engineAvailable: boolean;
  readonly modelsDirectory: string;
  /** Row 1564 experiments on disk, newest first (absent in states from older builds). */
  readonly pretraining?: readonly PretrainingExperimentView[];
  /** Row 1564: external compute providers this build was given (empty in a shipped build). */
  readonly externalPretrainingProviders?: readonly { readonly id: string; readonly label: string }[];
  /** Rows 1552-1554: distillation experiments and reviewed teacher curricula on disk, newest first. */
  readonly distillations?: readonly DistillationExperimentView[];
  readonly distillationCurricula?: readonly DistillationCurriculumView[];
  /** Row 1613: Main's reverse paper-link index for job/adapter rows (absent in states from older builds). */
  readonly researchLinks?: readonly ResearchPaperLinkIndexEntry[];
  /** Rows 1614–1615: Main's registry stage records and drift decisions (absent in states from older builds). */
  readonly lifecycle?: ModelLabLifecycleView;
}

/** What an external pretraining run would send and cost, shown before the user approves anything. */
export interface PretrainingUploadPlan {
  readonly providerId: string;
  readonly providerLabel: string;
  /** For a runner: `ssh://…`, the identity the user approves. */
  readonly identity?: string;
  readonly quoteCents: number;
  readonly files: readonly { readonly role: string; readonly name: string; readonly sha256: string; readonly bytes: number }[];
}

export interface PythonCandidate {
  readonly path: string;
  readonly version?: string;
  readonly problem?: string;
}

export interface TrainingResult extends StudioResultFields {
  /** Rows 2815-2816: the derivation licence outcome, lineage view and replay outcome Main returns. */
  readonly licenseCheck?: import("./modelLineageRows2815-2816.js").DerivationLicenseCheck;
  readonly modelLineage?: import("./modelLineageRows2815-2816.js").ModelLineageView;
  readonly lineageReplay?: import("./modelLineageRows2815-2816.js").LineageReplayOutcome;
  /** Row 1639: a model's learned facts after a state, learn or remove request. */
  readonly learnedFacts?: LearnedFactsView;
  readonly metalKernel?: import("./metalKernelV153Row503.js").MetalKernelRunResult;
  readonly metalKernelMessage?: string;
  readonly datasetCatalogResult?: DatasetCatalogResult;
  /** Row 1616: a registered dataset-catalog CSV read by Main for the classical studio. */
  readonly classicalDatasetCsv?: ClassicalDatasetCsv;
  readonly researchLibraryResult?: ResearchLibraryResult;
  /** Distributed training (row 1563): the finished or latest run, and the persisted recent runs. */
  readonly distributedRun?: DistributedRunSummary;
  readonly distributedRuns?: readonly DistributedRunSummary[];
  readonly externalTraining?: ExternalTrainingView;
  readonly externalTrainingMessage?: string;
  readonly runnerTraining?: RunnerTrainingView;
  readonly runnerTrainingMessage?: string;
  readonly temporalManifest?: TemporalClipManifest;
  readonly temporalAdmission?: TemporalAdmission;
  readonly temporalQualification?: TemporalQualificationRecord | TemporalCheckpointQualificationRecord;
  readonly audioTraining?: AudioAdapterTrainingOutcome;
  readonly syntheticRecipes?: SyntheticTrainingRecipeList;
  readonly syntheticRecipe?: { readonly recipe: SyntheticTrainingRecipe; readonly recipeSHA256: string };
  readonly syntheticRun?: SyntheticTrainingRun;
  readonly syntheticExport?: SyntheticTrainingRecipeExport;
  readonly syntheticMessage?: string;
  readonly preferenceSnapshot?: import("./preferenceCuration.js").PreferenceSnapshot;
  readonly preferenceSnapshots?: readonly import("./preferenceCuration.js").PreferenceSummary[];
  readonly preferenceExport?: { name: string; jsonl: string; sourceSHA256: string };
  readonly sourceInspection?: import("./preparation.js").DatasetSourceInspection;
  readonly assemblyReview?: import("./preparation.js").DatasetAssemblyReview;
  readonly preparedDataset?: import("./preparation.js").PreparedDatasetView;
  readonly ok: boolean;
  readonly error?: string;
  readonly state?: TrainingStateView;
  readonly assessment?: import("./addon.js").PythonAssessment;
  readonly candidates?: readonly PythonCandidate[];
  readonly validation?: import("./dataset.js").DatasetValidation & { readonly sha256?: string; readonly bytes?: number };
  readonly estimate?: import("../local-model-fit.js").ModelFitEstimate & {
    readonly qlora: boolean;
    readonly trainableParameters: number;
    /** The selected adapter type and optimizer, and whether this exact model admits them. */
    readonly fineTuneType: import("./hyperparameters.js").TrainingFineTuneType;
    readonly optimizer: import("./hyperparameters.js").TrainingOptimizer;
    readonly admission: import("./hyperparameters.js").TrainingModeAdmission;
    /** The requirement table (specs/train-and-export.md, "Memory profiler"). */
    readonly table?: readonly import("./hyperparameters.js").TrainingMemoryTableCell[];
    /** Row 2808: the canonical plan computed with the estimate (specs/model-studio-plan-row2808.md). */
    readonly plan?: import("./studioPlanRow2808.js").TrainingPlan;
  };
  readonly jobId?: string;
  readonly uploadPlan?: PretrainingUploadPlan;
  /** Row 1614: the `main-measured` monitoring record an adapter set evaluation produced. */
  readonly modelEvaluation?: import("./retrainReplaceChainRow1614.js").ModelEvaluationRecord;
  /** Row 2639: the verified adapter bundle an export produced. */
  readonly adapterBundle?: import("./adapterBundleRow2639.js").AdapterBundleResult;
  /** Row 1614: how a local retrain plan completed (stage records already appended on `replaced`). */
  readonly retrainCompletion?: import("./externalRetrainHandoffRow1614.js").ExternalRetrainCompletion;
  /** External PEFT / GGUF LoRA inspection and import results. */
  readonly adapterInspection?: ExternalAdapterInspection;
  readonly importedAdapter?: TrainingAdapterView;
}
