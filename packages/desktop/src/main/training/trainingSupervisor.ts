/* eslint-disable max-lines -- Main's single training supervisor keeps admission, job ownership and Train dispatch together so lifecycle checks do not drift across handlers. */
import { createTrainingPowerPolicy } from "./trainingPowerPolicy.js";
import { createMetalKernelRunner } from "./metalKernelRunnerV153Row503.js";
import { DatasetPreparationService, readPreparedOrLegacyTrainingInput, writeTrainingInputOrCleanup, routeDatasetPreparation, type NonPreparationTrainingRequest } from "./datasetPreparation.js";
import { DatasetCatalogServiceV153Row1418 } from "./datasetCatalogV153Row1418.js";
import { ResearchLibraryServiceV153Row1613, type ResearchPdfTextExtractor } from "./researchLibraryV153Row1613.js";
import { describeModelLineage, verifyLineageReplay, readModelLineage } from "./trainingLineageRows2815-2816.js";
import { ModelLabLifecycleStoreRows1614_1615 } from "./modelLabLifecycleStoreRows1614-1615.js";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import { arch, cpus, platform as osPlatform } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { OrvletEngineEndpoint, OrvletEngineModel } from "@orvlet/shared/orvlet-engine";
import { createHostApiNetworkTransport } from "@orvlet/services/node";
import {
  admitTrainingMode,
  DECISION_OBJECTIVE,
  DECISION_PROMPT_REVISION,
  adapterIdSchema,
  hasKnownLicense,
  type DecisionAdapterReceipt,
  datasetCatalogRequestSchema,
  researchLibraryRequestSchema,
  estimateTrainableParameters,
  foldAvailableMemoryPercent,
  foldInferenceSample,
  recordProfilerFailure,
  type InferenceMemorySample,
  type ProfilerReading,
  type TrainingHyperparameters,
  type TrainingModelShape,
  type TrainingMemoryProfile,
  calibrationFromJobs,
  canonicalPlanFromEstimate,
  estimateTrainingMemory,
  planTraining,
  isTrainingJobActive,
  trainingMemoryTable,
  trainingRequestSchema,
  VLM_DEFAULT_REPLAY_RESPONSES,
  vlmGrpoTrainingJobSchema,
  vlmTrainingJobSchema,
  type PythonAssessment,
  type TrainingJob,
  type TrainingResult,
  type TrainingStateView,
  adapterRecordSchema,
  exportAsShippableCheck,
  completeLocalRetrainPlan,
  paperEvaluationLinkLabel,
  assessDerivationLicense,
  derivationLicenseError,
  lineageReplayPlan,
  selectFuseExecutionMode,
  type DerivationLicenseCheck,
} from "@orvlet/shared/train-and-export";
import { importExternalAdapter, inspectExternalAdapter } from "./externalAdapterImport.js";
import { evaluateAdapterOnSet } from "./adapterSetEvaluationRow1614.js";
import { exportAdapterBundle } from "./adapterBundleRow2639.js";
import { FineTuneApi } from "./studioFineTuneApiRow2813.js";
import { handleModelFoundryRequest } from "./modelFoundryIpc.js";
import { TogetherRunner } from "./studioTogetherRow2812.js";
import { AsyncRlRunner } from "./studioAsyncRlRow2821.js";
import { BlindPanelRunner } from "./studioBlindPanelRow2734.js";
import { FamilyHealthFeed } from "./familyHealthFeed.js";
import { StudioProjects } from "./studioProjectsS1.js";
import { RunEvals } from "./studioRunEvalS5.js";
import { VerifiedDataBuilder } from "./studioVerifiedDataRow2742.js";
import { SweepRunner } from "./studioSweepRow2810.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { StudioBundles } from "./studioBundleRow2817.js";
import { runWorkerEvent } from "./studioWorkerRun.js";
import { runOptimize } from "./optimizeRunV830.js";
import { scoreEvaluationSet } from "./studioScoreRow2825.js";
import { runSoup } from "./studioSoupRow2824.js";
import { LineageService } from "./studioLineageRow2815.js";
import { StudioJsonStore } from "./studioJsonStore.js";
import { z } from "zod";
import { DEFAULT_BACKGROUND_TRAINING, backgroundTrainingSettingsSchema, userIsActive, type BackgroundTrainingSettings, type BackgroundTrainingView, xtokReportSchema, type XtokReport, gateOverlay, overlayRecordSchema, suiteResultSchema, type OverlayRecord, judgeFileSchema, judgeReportSchema, describeJudge, type JudgeReport, BENCHMARK_SOURCES, OPTIMIZE_VARIANTS, optimizeRecordSchema, type OptimizeRecord, adviseFromArms, benchmarkFileSchema, compareBenchmark, describeBenchmark, type BenchmarkRecord, bestSoupPoint, preflightArmSchema, preflightRecordSchema, type PreflightRecord, PREFLIGHT_MAX_ROWS, combineRouted, routeRecordSchema, routeText, routerAccuracy, rowText, splitRouterExamples, trainRouter, type RouteRecord, LicenceBlockedError, buildStudioDerivedModelCard, checkLicence, licenceUseSchema, type LicenceUse, type LicenceVerdict, planFromGoal, planParameterCount, planTrainingJob, type PlanHistoryPoint } from "@orvlet/shared/train-and-export";
import { sampleAvailableMemoryPercent, sampleGpuUtilization, type AvailableMemorySampler, type GpuUtilizationSampler } from "./gpuUtilization.js";
import { captureProvenance, provenanceProblem, type InterpreterProvenance } from "./pythonProvenance.js";
import { SPEECH_MODEL_CATALOG } from "@orvlet/shared/document-parser-models";
import { findPythons, managedPython, probePython, readAddonConfig, writeAddonConfig, type ProbeRunner } from "./pythonAddon.js";
import { listAdapters, writeAdapterRecord } from "./trainingAdapters.js";
import { listMtpAdapters, mtpCheckpointProblem, writeMtpAdapterRecord } from "./mtpAdapterTrainingRow523.js";
import { readTrainingDataset, readTrainingModelShape, sha256File } from "./trainingData.js";
import { assertTrainableArchitecture } from "./trainingArtifactComponents.js";
import { runMlxRecipeQuantizeJob } from "./trainingRecipeQuantize.js";
import { mlxQuantizeOptions, modelFolderName, runEnvironmentJob, runFuseJob, runGatedDownloadJob, runGgufJob, runMlxQuantizeJob, type ExportContext } from "./trainingExports.js";
import { runNativeLoraMergeJob } from "./trainingNativeLoraMerge.js";
import { runGgufToMlxJob } from "./trainingGgufToMlx.js";
import { TrainingJobStore } from "./trainingJobStore.js";
import { startTrainingProcess, type StartTrainingProcess } from "./trainingProcess.js";
import { newJobId, TrainingRunner, type TrainingRunnerContext } from "./trainingRunner.js";
import { resolveGemma4WorkerRecipe } from "./gemma4TrainingRecipeGate.js";
import { SyntheticRecipeStoreV153Row1421, type SyntheticTrainingTextGenerator } from "./syntheticRecipeStoreV153Row1421.js";
import { ExternalTrainingServiceRow1562, type ExternalTrainingEncryption } from "./externalTrainingServiceRow1562.js";
import { RunnerTrainingServiceRow1562 } from "./runnerTrainingServiceRow1562.js";
import { prepareTeacherRoute } from "./teacherRouteRow1554.js";
import { RUNNER_PROVIDER_PREFIX, admitRunnerPretrainingRoute, planRunnerPretrainingUpload, runnerPretrainingChoices, type RunnerRunRecord } from "./runnerPretrainingRouteRow1564.js";
import { DistributedRunServiceV153Row1563 } from "./distributedRunServiceV153Row1563.js";
import { runCoremlPalettizeJob } from "./trainingCoremlPalettize.js";
import { runDiffusionAdapterJob } from "./trainingDiffusionAdapter.js";
import { isPrunableFormat, isQuantizedModelFolder, runPruneJob } from "./trainingPruning.js";
import { runShortlistDrafterJob, shortlistDrafterTargetProblem } from "./trainingShortlistDrafterRow1690.js";
import { readTemporalVideoConfig, TemporalAdapterQualificationV153Row1560 } from "./temporalAdapterQualificationV153Row1560.js";
import { runAudioAdapterTraining } from "./audioAdapterTrainingV153Row1558.js";
import { previewTokens, type TokenPreviewDeps } from "./tokenPreview.js";
import { calibrationDeps, gatherProjectTraces, measureGgufCalibration } from "./ggufCalibrationRow2803.js";
import { openAuditedVerifier, runVerifierLab, type VerifierLabDeps } from "./trainingVerifierLab.js";
import { buildSurgeryConfig, previewSurgery, runSurgeryJob, surgeryModels, type SurgeryPreviewDeps } from "./trainingSurgery.js";
import { learnFact, readLearnedFacts, removeLearnedFact, type LearnedFactsDeps } from "./learnedFacts.js";
import { describeVisionLanguageRejections, preflightVisionLanguage, preflightVisionLanguageGrpo } from "./visionLanguagePreflight.js";
import {
  assertPretrainingInputs,
  listPretrainingExperiments,
  pretrainingRoot,
  removePretrainingExperiment,
  runPretrainingJob,
  runPretrainingVerification,
} from "./pretrainingExperimentRow1564.js";
import { admitExternalRoute, planExternalRoute, type ExternalAdmission, type ExternalPretrainingProvider } from "./externalPretrainingRouteRow1564.js";
import {
  assertDistillationCompletionsFiles,
  assertDistillationFiles,
  distillationRoots,
  isEndpointTeacher,
  listCurricula,
  listDistillations,
  prepareReviewedCurriculum,
  removeCurriculum,
  removeDistillation,
  reviewCurriculum,
  runCurriculumJob,
  runDistillationJob,
} from "./teacherDistillationV153.js";
import { createSyntheticVerifierExecutorV153Row1548, type SyntheticVerifierExecutor } from "./syntheticVerifierV153Row1548.js";

/** The shared check's own use union (its `DerivationUse` alias is not re-exported by the index). */
type DerivationUse = DerivationLicenseCheck["use"];



/**
 * Main's owner of Train and export (specs/train-and-export.md): the Python add-on choice, the jobs and
 * their processes, the adapter records and the exported models. The renderer reaches it through one
 * validated IPC request (`trainAndExport`).
 */
export interface TrainingSupervisor {
  handle(request: unknown, callerId?: number, callerSignal?: AbortSignal): Promise<TrainingResult>;
  applyPowerPolicy(policy: { backgroundPaused: boolean; reasons: readonly string[] }): void;
  applyActivity(active: boolean): void;
  applySavedPowerMode(mode: "performance" | "balanced" | "quiet", engineActive: boolean): void;
  onSystemResume(): void;
  dispose(): Promise<void>;
}

export interface TrainingSupervisorOptions {
  readonly dataRoot: string;
  readonly workerScript: string;
  readonly converterScript: string | undefined;
  readonly engineExecutable: string | null;
  readonly env: NodeJS.ProcessEnv;
  readonly logger: { info(message: string): void; warn(message: string): void };
  /** The engine's model list (starts the engine). */
  models(): Promise<readonly OrvletEngineModel[]>;
  modelsDirectory(): Promise<string>;
  /** Proxy variables for pip (the only network step), from Orvlet's settings. */
  networkEnv(): Promise<Record<string, string>>;
  readonly totalMemoryBytes: number;
  readonly startProcess?: StartTrainingProcess;
  readonly probeRunner?: ProbeRunner;
  readonly now?: () => number;
  readonly backoff?: TrainingRunnerContext["backoff"];
  /** Row 2809: seconds since the user's last input (Electron `powerMonitor.getSystemIdleTime`); absent: background jobs never run. */
  readonly sampleUserIdleSeconds?: () => number | undefined;
  /** Row 2809: how often background jobs re-check idle, heat and power (default 500 ms; tests shorten it). */
  readonly powerPollMs?: number;
  /** Row 2810: how often a sweep checks its active run (tests shorten it; default 250 ms). */
  readonly sweepPollMs?: number;
  readonly pythonCandidates?: readonly string[];
  /** Row 2821: this window's local Orvlet Engine endpoint for asynchronous RL rollouts (absent: that run is refused). */
  readonly engineEndpoint?: () => Promise<OrvletEngineEndpoint>;
  /** Main's explicitly selected local Engine model generator for saved synthetic recipes. */
  readonly syntheticGenerator?: SyntheticTrainingTextGenerator;
  /** OS-backed credential sealing for external training providers (absent: credentials cannot be saved). */
  readonly externalTrainingEncryption?: ExternalTrainingEncryption;
  /** Network for explicitly approved external training requests (default: Orvlet's proxy-aware host transport). */
  readonly externalTrainingFetch?: typeof fetch;
  /** Row 1613: fetch for explicitly submitted paper adds (default: Orvlet's proxy-aware host transport). */
  readonly researchLibraryFetch?: typeof fetch;
  /** Row 1613: PDF text extraction for admitted papers (absent: papers record extraction unavailable). */
  readonly researchPdfTextExtractor?: ResearchPdfTextExtractor;
  /** Poll interval for submitted external jobs (default 30 s). */
  readonly externalTrainingPollIntervalMs?: number;
  /**
   * External compute providers for pretraining experiments (row 1564). Empty by default: Orvlet
   * ships none, so an external selection is refused until a host supplies a configured provider.
   */
  readonly externalPretrainingProviders?: readonly ExternalPretrainingProvider[];
  /** The ssh client for runner training jobs (default `ssh` on PATH). */
  readonly runnerSshProgram?: string;
  /** Poll interval for runner training jobs (default 10 s). */
  readonly runnerTrainingPollIntervalMs?: number;
  /** How long a stopped external run may take to honor its abort signal (default 15 s; tests shorten it). */
  readonly externalStopGraceMs?: number;
  /** Test hook: the ssh client used for distributed `ssh` ranks. */
  readonly sshExecutable?: string;
  /** Test hook: replaces the distributed rank launcher (row 1563). */
  readonly distributedLauncher?: ConstructorParameters<typeof DistributedRunServiceV153Row1563>[0]["launcher"];
  /** The approved built-in verifier executor for synthetic samples (default: bounded local toolchains on PATH). */
  readonly syntheticVerifier?: SyntheticVerifierExecutor;
  /** Reads the GPU's utilization while a fine-tune runs (default: IOKit through ioreg). */
  readonly sampleGpu?: GpuUtilizationSampler;
  /** How often the profiler reads (default 5 s). */
  readonly gpuSampleIntervalMs?: number;
  /**
   * The local inference runtime's memory while a fine-tune runs: `undefined` when it is not running
   * (it is never started for this), otherwise a reading or why it failed.
   */
  /** Seconds since the last keyboard, mouse or trackpad input (Electron `powerMonitor.getSystemIdleTime`); undefined when unknown. */
  readonly sampleIdleSeconds?: () => number | undefined;
  readonly sampleInferenceMemory?: () => Promise<ProfilerReading<InferenceMemorySample> | undefined>;
  /** macOS's available-memory percent (default: `sysctl kern.memorystatus_level`). */
  readonly sampleAvailableMemory?: AvailableMemorySampler;
}

const backgroundRecordSchema = z.object({ id: z.literal("background"), settings: backgroundTrainingSettingsSchema });
const NO_ADDON = "Choose a Python with mlx-lm in Train → Python add-on first.";

export function createTrainingSupervisor(options: TrainingSupervisorOptions): TrainingSupervisor {
  const now = options.now ?? Date.now;
  const trainingRoot = join(options.dataRoot, "training");
  const pretrainingDirectory = pretrainingRoot(trainingRoot);
  const distillationDirectories = distillationRoots(trainingRoot);
  const preparation = new DatasetPreparationService(join(trainingRoot, "prepared"));
  const datasetCatalog = new DatasetCatalogServiceV153Row1418({
    root: join(trainingRoot, "dataset-catalog"),
    async createNetwork() {
      const environment = await options.networkEnv();
      const transport = createHostApiNetworkTransport(async () => ({
        ...(environment.HTTPS_PROXY ?? environment.HTTP_PROXY ? { httpProxy: environment.HTTPS_PROXY ?? environment.HTTP_PROXY } : {}),
        ...(environment.NO_PROXY ? { noProxy: environment.NO_PROXY } : {}),
        ...(environment.PIP_CERT ? { caCertPath: environment.PIP_CERT } : {}),
      }));
      return { fetch: transport.fetch, disposeAndWait: () => transport.disposeAndWait() };
    },
  });
  const syntheticRecipeStore = new SyntheticRecipeStoreV153Row1421(join(trainingRoot, "synthetic-recipes", "v1"), options.syntheticGenerator ?? {
    async generate() { throw new Error("Selected-model generation is unavailable in this build."); },
  }, now, options.syntheticVerifier ?? createSyntheticVerifierExecutorV153Row1548({ env: () => options.env, now }));
  const externalNetwork = options.externalTrainingFetch
    ? undefined
    : (async () => {
        const environment = await options.networkEnv();
        return createHostApiNetworkTransport(async () => ({
          ...(environment.HTTPS_PROXY ?? environment.HTTP_PROXY ? { httpProxy: environment.HTTPS_PROXY ?? environment.HTTP_PROXY } : {}),
          ...(environment.NO_PROXY ? { noProxy: environment.NO_PROXY } : {}),
          ...(environment.PIP_CERT ? { caCertPath: environment.PIP_CERT } : {}),
        }));
      });
  let externalTransport: Promise<ReturnType<typeof createHostApiNetworkTransport>> | undefined;
  const externalTraining = new ExternalTrainingServiceRow1562({
    root: join(trainingRoot, "external", "v1"),
    adaptersRoot: join(options.dataRoot, "adapters"),
    ...(options.externalTrainingEncryption ? { encryption: options.externalTrainingEncryption } : {}),
    fetch: options.externalTrainingFetch ?? (async (input, init) => {
      externalTransport ??= externalNetwork!();
      return (await externalTransport).fetch(input as string, init);
    }),
    now,
    ...(options.externalTrainingPollIntervalMs ? { pollIntervalMs: options.externalTrainingPollIntervalMs } : {}),
    logger: options.logger,
  });
  externalTraining.start();
  // Row 1562: training jobs on a runner environment the user configured (specs/runner-training-jobs-row-1562.md).
  const runnerHost = { env: options.env, ...(options.runnerSshProgram ? { sshProgram: options.runnerSshProgram } : {}) };
  const runnerTraining = new RunnerTrainingServiceRow1562({
    root: join(trainingRoot, "runner", "v1"),
    host: runnerHost,
    resolveModel: async (id) => {
      const model = await chatModel(id);
      return { id: model.id, name: model.name, path: model.path };
    },
    workerDirectory: dirname(options.workerScript),
    adaptersRoot: join(options.dataRoot, "adapters"),
    engineExecutable: options.engineExecutable,
    logger: options.logger,
    ...(options.runnerTrainingPollIntervalMs ? { pollIntervalMs: options.runnerTrainingPollIntervalMs } : {}),
  });
  runnerTraining.start();
  const metalKernels = createMetalKernelRunner({ engineExecutable: options.engineExecutable, env: options.env });
  const distributed = new DistributedRunServiceV153Row1563({
    root: join(trainingRoot, "distributed"),
    python: () => trainingPython(),
    rankScript: join(dirname(options.workerScript), "orvlet_distributed_rank_row1563.py"),
    env: options.env,
    now,
    logger: options.logger,
    resolveModel: (id) => chatModel(id),
    ...(options.sshExecutable ? { sshExecutable: options.sshExecutable } : {}),
    ...(options.distributedLauncher ? { launcher: options.distributedLauncher } : {}),
  });
  const temporalAdapters = new TemporalAdapterQualificationV153Row1560({
    trainingRoot,
    script: join(dirname(options.workerScript), "orvlet_temporal_adapter.py"),
    python: () => trainingPython(),
    env: options.env,
    startProcess: options.startProcess ?? startTrainingProcess,
    now,
    checkpointRoute: {
      script: join(dirname(options.workerScript), "orvlet_ltx_adapter.py"),
      environment: async (route) => {
        const config = await readTemporalVideoConfig(trainingRoot);
        if (!config.python) return undefined;
        return {
          python: config.python,
          modelDirectory: config.modelDirectory ?? join(await options.modelsDirectory(), route.checkpoint?.directoryName ?? ""),
        };
      },
    },
    platform: () => ({
      os: osPlatform() === "darwin" || osPlatform() === "win32" ? (osPlatform() as "darwin" | "win32") : "linux",
      arch: arch() === "arm64" ? "arm64" : "x64",
      memoryBytes: options.totalMemoryBytes,
      freeDiskBytes: async () => {
        const info = await statfs(options.dataRoot);
        return Number(info.bavail) * Number(info.bsize);
      },
    }),
  });
  let audioTrainingInFlight = false;
  let learnedFactsInFlight = false;
  // Row 1614: one adapter set evaluation at a time; it uses the GPU like a training job.
  let setEvaluationActive = false;
  const syntheticGenerations = new Map<string, { readonly callerId: number; readonly controller: AbortController }>();
  const syntheticVerifications = new Map<string, { readonly callerId: number; readonly controller: AbortController }>();
  const adaptersRoot = join(options.dataRoot, "adapters");
  const store = new TrainingJobStore(join(trainingRoot, "jobs.json"), now);
  let assessment: { python: string; value?: PythonAssessment; problem?: string } | undefined;
  const jobDirectory = (id: string) => join(trainingRoot, "jobs", id);
  // The GPU sample of the running fine-tune (memory profiler): in memory only, never in jobs.json.
  let gpu: { jobId: string; value: number; at: number } | undefined;
  let sampling = false;

  const sampleGpu = options.sampleGpu ?? sampleGpuUtilization;
  const sampleAvailable = options.sampleAvailableMemory ?? sampleAvailableMemoryPercent;
  const settle = async <T,>(read: () => Promise<T>): Promise<T | { error: string }> => {
    try {
      return await read();
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  };
  /**
   * Row 2808: the memory and time plan for this Mac. The compute rate is the median of this Mac's
   * finished planned jobs; the running engine's footprint comes from the same sampler the profiler uses.
   */
  const planFor = async (shape: TrainingModelShape, hyperparameters: TrainingHyperparameters, meanExampleTokens: number | undefined) => {
    const reading = options.sampleInferenceMemory ? await settle(options.sampleInferenceMemory) : undefined;
    const footprint = reading && !("error" in reading) && reading.ok ? reading.value.footprintBytes : undefined;
    const model = reading && !("error" in reading) && reading.ok ? reading.value.model : undefined;
    // Saved jobs carry the canonical plan; the calibration learns from the ones whose plan kept its
    // FLOPs provenance and ignores the rest (specs/model-studio-plan-row2808.md).
    const calibration = calibrationFromJobs(store.list());
    return canonicalPlanFromEstimate(
      planTraining({
        shape,
        hyperparameters,
        totalMemoryBytes: options.totalMemoryBytes,
        ...(meanExampleTokens !== undefined ? { meanExampleTokens } : {}),
        ...(footprint !== undefined ? { engine: { footprintBytes: footprint, ...(model ? { model } : {}) } } : {}),
        ...(calibration ? { calibration } : {}),
      }),
      planParameterCount(shape),
    );
  };
  const isFailure = (value: unknown): value is { error: string } => typeof value === "object" && value !== null && "error" in value;
  /** Row 2808: plan one job, calibrated from this Mac's finished jobs and the running engine's footprint. */
  const buildPlan = async (shape: NonNullable<Awaited<ReturnType<typeof readTrainingModelShape>>>, hyperparameters: TrainingHyperparameters) => {
    const reading = options.sampleInferenceMemory ? await settle(options.sampleInferenceMemory) : undefined;
    const history: PlanHistoryPoint[] = [];
    for (const job of store.list()) {
      if (job.kind !== "train" || job.state !== "completed" || !job.tokensPerSecond || !job.hyperparameters || !job.baseModel) continue;
      const jobShape = await chatModel(job.baseModel).then((found) => readTrainingModelShape(found.path)).catch(() => undefined);
      if (jobShape) history.push({ parameters: planParameterCount(jobShape), tokensPerSecond: job.tokensPerSecond, gradientCheckpointing: job.hyperparameters.gradientCheckpointing });
    }
    const engineModel = reading && !isFailure(reading) && reading.ok && reading.value.model ? reading.value.model : undefined;
    return planTrainingJob({
      shape,
      hyperparameters,
      totalMemoryBytes: options.totalMemoryBytes,
      engineFootprintBytes: reading && !isFailure(reading) && reading.ok && reading.value.model ? reading.value.footprintBytes : undefined,
      ...(engineModel ? { engineModel } : {}),
      history,
    });
  };
  /**
   * One profiler pass (specs/train-and-export.md, "Memory profiler"): GPU utilization (in memory
   * only), the inference runtime's memory and system pressure (folded into the saved profile), and the
   * reason of every reading that failed.
   */
  const profile = async (jobId: string) => {
    const [gpuValue, inference, available] = await Promise.all([
      settle(sampleGpu),
      options.sampleInferenceMemory ? settle(options.sampleInferenceMemory) : Promise.resolve(undefined),
      settle(sampleAvailable),
    ]);
    const at = now();
    if (typeof gpuValue === "number") gpu = { jobId, value: gpuValue, at };
    const job = store.get(jobId);
    if (!job || job.kind !== "train" || job.state !== "running") return;
    let next: TrainingMemoryProfile | undefined = job.memoryProfile;
    if (gpuValue === undefined) next = recordProfilerFailure(next, "gpu", "No GPU utilization reading was available.", at);
    else if (isFailure(gpuValue)) next = recordProfilerFailure(next, "gpu", gpuValue.error, at);
    if (isFailure(inference)) next = recordProfilerFailure(next, "inference", inference.error, at);
    else if (inference && !inference.ok) next = recordProfilerFailure(next, "inference", inference.reason, at);
    else if (inference?.ok) {
      next = foldInferenceSample(next, inference.value, {
        ...(job.peakMemoryBytes !== undefined ? { peakBytes: job.peakMemoryBytes } : {}),
        ...(job.estimatedMemoryBytes !== undefined ? { estimatedBytes: job.estimatedMemoryBytes } : {}),
      });
    }
    if (typeof available === "number") next = foldAvailableMemoryPercent(next, available);
    else if (isFailure(available)) next = recordProfilerFailure(next, "pressure", available.error, at);
    if (next !== job.memoryProfile) store.put({ ...job, memoryProfile: next }, { progressOnly: true });
  };
  let disposed = false;
  let gpuTimer: ReturnType<typeof setInterval> | undefined;
  const syncGpuTimer = () => {
    const active = store.active();
    const shouldRun = !disposed && active?.kind === "train" && active.state === "running";
    if (shouldRun && gpuTimer === undefined) {
      gpuTimer = setInterval(() => {
        const current = store.active();
        if (!current || current.kind !== "train" || current.state !== "running") {
          syncGpuTimer();
          return;
        }
        if (sampling) return;
        sampling = true;
        void profile(current.id).finally(() => {
          sampling = false;
        });
      }, options.gpuSampleIntervalMs ?? 5000);
      gpuTimer.unref?.();
    } else if (!shouldRun && gpuTimer !== undefined) {
      clearInterval(gpuTimer);
      gpuTimer = undefined;
    }
  };
  const unsubscribeGpuTimer = store.subscribe(() => syncGpuTimer());
  const withGpu = (job: TrainingJob): TrainingJob => {
    const view = power.view(job);
    return gpu && gpu.jobId === job.id && job.state === "running" && now() - gpu.at < 15_000 ? { ...view, gpuUtilization: gpu.value } : view;
  };
  const adapterDirectory = (id: string) => join(adaptersRoot, id);

  /**
   * The saved choice, verified against its recorded identity. State reads use the stat fast path;
   * `verifyBytes` (every train, fuse and export start) always re-hashes the interpreter.
   */
  const addon = async (verifyBytes = false): Promise<{ python?: string; managed: boolean; provenance?: InterpreterProvenance; assessment?: PythonAssessment; problem?: string }> => {
    const config = await readAddonConfig(trainingRoot);
    if (!config) return { managed: false };
    let provenance = config.provenance;
    if (provenance) {
      const changed = await provenanceProblem(config.python, provenance, { alwaysHash: verifyBytes });
      if (changed) {
        assessment = undefined;
        return { python: config.python, managed: config.managed, provenance, problem: changed };
      }
    }
    if (assessment?.python !== config.python) {
      try {
        assessment = { python: config.python, value: await probe(config.python) };
      } catch (error) {
        assessment = { python: config.python, problem: error instanceof Error ? error.message : String(error) };
      }
    }
    if (!provenance && assessment.value) {
      // A choice saved by an older build gets its record on its next successful probe.
      try {
        provenance = await captureProvenance(config.python, assessment.value.python);
        await writeAddonConfig(trainingRoot, { ...config, provenance });
      } catch {
        provenance = undefined;
      }
    }
    return {
      python: config.python,
      managed: config.managed,
      ...(provenance ? { provenance } : {}),
      ...(assessment.value ? { assessment: assessment.value } : {}),
      ...(assessment.problem ? { problem: assessment.problem } : {}),
    };
  };
  const probe = (python: string) =>
    probePython({ python, workerScript: options.workerScript, env: options.env, ...(options.probeRunner ? { run: options.probeRunner } : {}) });
  const trainingPython = async (capability: "training" | "ggufConversion" | "coremlPalettization" | "audioTraining" = "training"): Promise<string> => {
    const current = await addon(true);
    if (!current.python) throw new Error(NO_ADDON);
    if (current.problem) throw new Error(current.problem);
    const check = current.assessment?.[capability];
    if (!check?.ok) throw new Error(check?.reason ?? NO_ADDON);
    return current.python;
  };

  /** The add-on's Python when its probe shows `mlx` and `mlx-vlm` (row 1557); the managed environment has neither. */
  const visionLanguagePython = async (): Promise<string> => {
    const current = await addon(true);
    if (!current.python) throw new Error(NO_ADDON);
    if (current.problem) throw new Error(current.problem);
    const check = current.assessment?.visionLanguage;
    if (!check?.ok) throw new Error(check?.reason ?? "This Python has no mlx-vlm. Vision-language training needs mlx and mlx-vlm in the selected Python.");
    return current.python;
  };

  const runner: TrainingRunner = new TrainingRunner({
    store,
    startProcess: options.startProcess ?? startTrainingProcess,
    env: options.env,
    workerScript: options.workerScript,
    now,
    logger: options.logger,
    jobDirectory,
    adapterDirectory,
    python: () => trainingPython(),
    visionLanguagePython,
    onTrainingCompleted: (job) => recordAdapter(job),
    ...(options.backoff ? { backoff: options.backoff } : {}),
  });

  const learnedFactsDeps: LearnedFactsDeps = {
    startProcess: options.startProcess ?? startTrainingProcess,
    workerScript: options.workerScript,
    env: options.env,
    root: join(trainingRoot, "learned-facts"),
    adapterDirectory,
  };

  const tokenPreviewDeps: TokenPreviewDeps = {
    startProcess: options.startProcess ?? startTrainingProcess,
    workerScript: options.workerScript,
    env: options.env,
    root: join(trainingRoot, "token-preview"),
  };
  let tokenPreviewInFlight = false;
  const surgeryPreviewDeps: SurgeryPreviewDeps = {
    startProcess: options.startProcess ?? startTrainingProcess,
    workerScript: options.workerScript,
    env: options.env,
    root: join(trainingRoot, "surgery-preview"),
  };
  let surgeryPreviewInFlight = false;
  const verifierLabDeps: VerifierLabDeps = { startProcess: options.startProcess ?? startTrainingProcess, workerScript: options.workerScript, env: options.env, root: join(trainingRoot, "verifier-lab"), now };
  let verifierLabInFlight = false;

  const finish = (id: string, outcome: { error?: string; outputPath?: string; summary?: string }) => {
    const job = store.get(id);
    if (!job) return;
    const attempt = job.attempt;
    if (job.state === "stopping") {
      runner.apply(id, { type: "exit", attempt, code: null, signal: null, restart: "none" });
      return;
    }
    if (outcome.error) runner.apply(id, { type: "event", attempt, event: { event: "error", message: outcome.error.slice(0, 4000) } });
    else {
      const done = runner.apply(id, { type: "event", attempt, event: { event: "completed", ...(outcome.summary ? { summary: outcome.summary } : {}) } });
      if (done && outcome.outputPath) store.put({ ...done, outputPath: outcome.outputPath, step: undefined });
    }
  };
  const exportContext: ExportContext = {
    runner,
    workerScript: options.workerScript,
    converterScript: options.converterScript,
    engineExecutable: options.engineExecutable,
    now,
    logger: options.logger,
    jobDirectory,
    finish,
  };

  async function recordAdapter(job: TrainingJob): Promise<void> {
    if (!job.adapterId) return;
    await writeAdapterRecord(adapterDirectory(job.adapterId), job, (await addon()).assessment, now());
  }

  const adapters = () => {
    let models: Promise<readonly OrvletEngineModel[]> | undefined;
    return listAdapters(adaptersRoot, async (id) => {
      // A report names its fused output by the folder Fuse created in the models folder.
      if (id && id === modelFolderName(id) && id !== "." && id !== "..") {
        const folder = join(await options.modelsDirectory(), id);
        if (await stat(folder).then((info) => info.isDirectory(), () => false)) return folder;
      }
      models ??= options.models();
      return (await models).find((model) => model.id === id)?.path;
    });
  };

  // Row 1613: the Model Lab research library (specs/model-lab-research-library.md). Its network is
  // built only for an explicit remote add; link targets resolve through their existing owners here.
  const researchLibrary = new ResearchLibraryServiceV153Row1613({
    root: join(trainingRoot, "research-library"),
    now,
    ...(options.researchPdfTextExtractor ? { extractPdfText: options.researchPdfTextExtractor } : {}),
    async createNetwork() {
      if (options.researchLibraryFetch) return { fetch: options.researchLibraryFetch };
      const environment = await options.networkEnv();
      const transport = createHostApiNetworkTransport(async () => ({
        ...(environment.HTTPS_PROXY ?? environment.HTTP_PROXY ? { httpProxy: environment.HTTPS_PROXY ?? environment.HTTP_PROXY } : {}),
        ...(environment.NO_PROXY ? { noProxy: environment.NO_PROXY } : {}),
        ...(environment.PIP_CERT ? { caCertPath: environment.PIP_CERT } : {}),
      }));
      return { fetch: transport.fetch, disposeAndWait: () => transport.disposeAndWait() };
    },
    async resolveLinkTarget(kind, id) {
      if (kind === "training-job") return store.get(id)?.name;
      if (kind === "adapter") return (await adapters()).find((view) => view.record.id === id)?.record.name;
      if (kind === "model") return (await options.models()).find((model) => model.id === id)?.name;
      if (kind === "evaluation") {
        const record = (await lifecycleStore.view()).evaluationRecords.find((item) => item.id === id);
        return record ? paperEvaluationLinkLabel(record) : undefined;
      }
      const listed = await datasetCatalog.handle({ op: "listDatasetDownloads" });
      if (listed.op !== "listDatasetDownloads") return undefined;
      const download = listed.downloads.find((item) => item.id === id && item.status === "completed");
      return download ? `${download.repoId} · ${download.filePath}` : undefined;
    },
  });

  // Rows 1614–1615: Main-owned registry stage records and drift decisions
  // (specs/model-lab-lifecycle-rows-1614-1616.md, "Persistence").
  const lifecycleStore = new ModelLabLifecycleStoreRows1614_1615(join(trainingRoot, "model-lab-lifecycle", "v1"));

  async function readAdapter(id: string) {
    const found = (await adapters()).find((view) => view.record.id === id);
    if (!found) throw new Error(`No finished adapter named ${id}.`);
    return found;
  }

  async function chatModel(id: string): Promise<OrvletEngineModel> {
    const model = (await options.models()).find((item) => item.id === id);
    if (!model) throw new Error(`${id} is not in the Model library.`);
    if (model.kind !== "chat" || (model.format !== "mlx" && model.format !== "safetensors")) throw new Error(`${model.name} is not an MLX or safetensors chat model; only those can be fine-tuned.`);
    return model;
  }

  /** A chat model whose architecture the add-on's mlx-lm can load (row 1423). */
  async function trainableModel(id: string): Promise<OrvletEngineModel> {
    const model = await chatModel(id);
    await assertTrainableArchitecture(model, (await addon()).assessment);
    return model;
  }

  /** Row 2816: what the parents' licences allow for this use; a blocking check refuses before any job starts. */
  const licenseGate = (
    parents: readonly { id: string; license?: OrvletEngineModel["license"] }[],
    use: DerivationUse,
    acknowledged: readonly string[] | undefined,
  ): DerivationLicenseCheck => assessDerivationLicense(parents.map((parent) => ({ id: parent.id, license: parent.license ?? null })), use, acknowledged ?? []);
  const licenseRefusal = async (check: DerivationLicenseCheck): Promise<TrainingResult | undefined> =>
    check.verdict === "block" ? { ok: false, error: derivationLicenseError(check), licenseCheck: check, state: await state() } : undefined;
  const withLicense = (result: TrainingResult, check: DerivationLicenseCheck): TrainingResult => (check.findings.length ? { ...result, licenseCheck: check } : result);

  async function state(): Promise<TrainingStateView> {
    await store.load();
    const current = await addon();
    return {
      addon: { ...current, managedPath: join(trainingRoot, "python") },
      jobs: store.list().map(withGpu),
      adapters: await adapters(),
      mtpAdapters: await listMtpAdapters(adaptersRoot),
      converterAvailable: options.converterScript !== undefined,
      engineAvailable: options.engineExecutable !== null,
      modelsDirectory: await options.modelsDirectory(),
      pretraining: await listPretrainingExperiments(pretrainingDirectory),
      externalPretrainingProviders: [
        ...(options.externalPretrainingProviders ?? []).map((provider) => ({ id: provider.id, label: provider.label })),
        // Row 1564 re-scope: the user's runner environments are places an experiment can run.
        ...(await runnerPretrainingChoices(runnerHost)),
      ],
      distillations: await listDistillations(distillationDirectories.experiments),
      distillationCurricula: await listCurricula(distillationDirectories.curricula),
      // A damaged paper index must not brick Train state; research reads themselves still fail closed.
      researchLinks: await researchLibrary.linkIndex().catch((error: unknown) => {
        options.logger.warn(`Research library links unavailable: ${error instanceof Error ? error.message : String(error)}`);
        return [];
      }),
      // A damaged lifecycle index must not brick Train state; lifecycle writes themselves still fail closed.
      lifecycle: await lifecycleStore.view().catch((error: unknown) => {
        options.logger.warn(`Model Lab lifecycle records unavailable: ${error instanceof Error ? error.message : String(error)}`);
        return { stageRecords: [], driftDecisions: [], evaluationRecords: [], classicalArtifacts: [] };
      }),
    };
  }

  const refuseWhenBusy = () => {
    if (metalKernels.active()) throw new Error("A Metal kernel is still running. Wait for it to finish or cancel it first.");
    if (distributed.isActive()) throw new Error("A distributed training run is still running. Wait for it to finish or cancel it before starting another training job.");
    if (syntheticVerifications.size > 0) throw new Error("Synthetic sample verification is still running. Wait for it to finish or cancel it before starting another training job.");
    if (syntheticGenerations.size > 0) throw new Error("Synthetic generation is still running. Wait for it to finish before starting another training job.");
    if (setEvaluationActive) throw new Error("An adapter evaluation is still running. Wait for it to finish before starting another training job.");
    if (together.busy()) throw new Error("A batch of jobs is training together. Wait for it to finish before starting another training job.");
    const active = store.active();
    if (active) throw new Error(`"${active.name}" is still running. Wait for it, or stop it first.`);
  };

  /** Rows 2803/2805: one calibration measurement at a time (it loads the model a few times). */
  let calibrationMeasurementInFlight = false;

  const newJob = (kind: TrainingJob["kind"], name: string, extra: Partial<TrainingJob> = {}): TrainingJob => {
    const job: TrainingJob = { id: newJobId(name), kind, name, state: "queued", createdAt: now(), updatedAt: now(), attempt: 0, ...extra };
    store.put(job);
    return job;
  };
  /** Row 523: validate the worker's manifest and record the MTP library entry; returns the job's summary line. */
  const recordMtp = async (job: TrainingJob, directory: string): Promise<string> => {
    if (!job.adapterId || !job.baseModel || !job.mtpHyperparameters || !job.mtpTraining?.preparedManifestSHA256) throw new Error("The MTP job has no complete admission record.");
    const record = await writeMtpAdapterRecord(directory, {
      id: job.adapterId,
      name: job.name,
      baseModel: job.baseModel,
      datasetName: job.datasetName ?? "dataset",
      preparedManifestSHA256: job.mtpTraining.preparedManifestSHA256,
      iterations: job.mtpHyperparameters.iterations,
      trainableParameters: job.mtpTraining.trainableParameters ?? null,
      finalTrainLoss: job.trainLoss?.at(-1)?.loss ?? null,
      finalValidLoss: job.validLoss?.at(-1)?.loss ?? null,
      createdAt: now(),
    });
    return `MTP adapter recorded: ${record.targets.join(", ")} (rank ${record.rank}). Load it with its base model and an MTP depth to use it; a lower loss is not a measured speedup.`;
  };
  const startStepJob = (job: TrainingJob, work: () => Promise<void>) => {
    runner.apply(job.id, { type: "started", attempt: 1 });
    void mkdir(jobDirectory(job.id), { recursive: true, mode: 0o700 })
      .then(work)
      .catch((error: unknown) => finish(job.id, { error: error instanceof Error ? error.message : String(error) }))
      .finally(() => void rm(join(jobDirectory(job.id), "fused"), { recursive: true, force: true }));
  };

  async function answer(request: NonPreparationTrainingRequest, callerId: number, callerSignal?: AbortSignal): Promise<TrainingResult> {
    switch (request.op) {
      case "state":
        return { ok: true, state: await state() };
      case "appendRegistryStageRecords":
        await lifecycleStore.appendStageRecords(request.records);
        return { ok: true, state: await state() };
      case "recordDriftDecision":
        await lifecycleStore.recordDriftDecision(request.decision);
        return { ok: true, state: await state() };
      case "recordModelEvaluation":
        // Only Main's own set evaluation may mark a record as measured by Main.
        if (request.evaluation.provenance === "main-measured") {
          throw new Error("A recorded evaluation cannot claim to be measured by Orvlet; use Evaluate on set.");
        }
        await lifecycleStore.recordEvaluation(request.evaluation);
        return { ok: true, state: await state() };
      case "evaluateAdapterOnSet": {
        refuseWhenBusy();
        const python = await trainingPython();
        const view = await readAdapter(request.adapterId);
        if (request.lineId !== view.record.baseModel) {
          throw new Error("An adapter's registry line is its base model; this evaluation names another line.");
        }
        const base = await trainableModel(view.record.baseModel);
        setEvaluationActive = true;
        try {
          const evaluation = await evaluateAdapterOnSet({
            python,
            workerScript: options.workerScript,
            env: options.env,
            startProcess: options.startProcess ?? startTrainingProcess,
            workDirectory: join(trainingRoot, "set-evaluations", randomUUID()),
            modelPath: base.path,
            adapterDirectory: view.path,
            adapterId: view.record.id,
            lineId: request.lineId,
            evaluationSetPath: request.evaluationSetPath,
            evaluationSetVersion: request.evaluationSetVersion,
            maxSequenceLength: view.record.hyperparameters.maxSequenceLength,
            maskPrompt: view.record.hyperparameters.maskPrompt,
            now,
            ...(callerSignal ? { signal: callerSignal } : {}),
          });
          await lifecycleStore.recordEvaluation(evaluation);
          return { ok: true, modelEvaluation: evaluation, state: await state() };
        } finally {
          setEvaluationActive = false;
        }
      }
      case "setAdapterSources": {
        // Row 2737: the source ledger of a finished adapter (specs/training-source-ledger.md).
        refuseWhenBusy();
        const view = await readAdapter(request.adapterId);
        const recordPath = join(view.path, ".orvlet-adapter.json");
        const record = { ...JSON.parse(await readFile(recordPath, "utf8")), trainingSources: request.sources };
        adapterRecordSchema.parse(record);
        const temporary = `${recordPath}.${randomUUID()}.tmp`;
        await writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
        await rename(temporary, recordPath);
        return { ok: true, state: await state() };
      }
      case "exportAdapterBundle": {
        // Row 2639: one verified, portable bundle; the dataset is copied only when the request says so.
        refuseWhenBusy();
        const view = await readAdapter(request.adapterId);
        // Row 2737: an adapter trained on research-only, held or unrecorded sources is not exported as shippable.
        const shippable = exportAsShippableCheck(view.record.trainingSources);
        if (!shippable.allowed && !request.acknowledgeResearchOnly) {
          throw new Error(`${shippable.reason} To export it anyway, mark the export research-only.`);
        }
        const python = await trainingPython();
        const base = await trainableModel(view.record.baseModel);
        await licenceGate(base, "Exporting the bundle");
        setEvaluationActive = true;
        try {
          const adapterBundle = await exportAdapterBundle({
            python,
            workerScript: options.workerScript,
            env: options.env,
            startProcess: options.startProcess ?? startTrainingProcess,
            workDirectory: join(trainingRoot, "bundle-verifications", randomUUID()),
            adapter: view,
            baseModel: {
              path: base.path,
              name: base.name,
              license: base.license ? [base.license.name ?? base.license.id ?? "unnamed license", `(${base.license.category})`].join(" ") : null,
            },
            outputDirectory: request.outputDirectory,
            includeDataset: request.includeDataset,
            datasetDirectory: join(jobDirectory(view.record.id), "data"),
            now,
            ...(callerSignal ? { signal: callerSignal } : {}),
          });
          return { ok: true, adapterBundle, state: await state() };
        } finally {
          setEvaluationActive = false;
        }
      }
      case "completeExternalRetrainPlan": {
        const lifecycle = await lifecycleStore.view();
        const plan = (lifecycle.retrainPlans ?? []).find((item) => item.id === request.planId);
        if (!plan) throw new Error("No recorded retrain plan has this id.");
        const completion = completeLocalRetrainPlan({
          plan,
          adapters: (await adapters()).map((item) => item.record),
          records: lifecycle.stageRecords,
          evaluations: lifecycle.evaluationRecords,
          at: now(),
        });
        if (completion.status === "replaced") {
          await lifecycleStore.appendStageRecords(completion.stageRecords, {
            stages: lifecycle.stageRecords.length,
            evaluations: lifecycle.evaluationRecords.length,
          });
        }
        return { ok: true, retrainCompletion: completion, state: await state() };
      }
      case "recordRegistryLineage":
        await lifecycleStore.recordLineage(request.lineage);
        return { ok: true, state: await state() };
      case "recordExternalRetrainPlan":
        await lifecycleStore.recordRetrainPlan(request.plan);
        return { ok: true, state: await state() };
      case "saveClassicalArtifact":
        await lifecycleStore.saveClassicalArtifact(request.record);
        return { ok: true, state: await state() };
      case "removeClassicalArtifact":
        await lifecycleStore.removeClassicalArtifact(request.id);
        return { ok: true, state: await state() };
      case "loadClassicalDatasetCsv": {
        // Row 1616: the dataset catalog service owns the file; the renderer names its registered id only.
        const loaded = await datasetCatalog.readCompletedDatasetCsv(request.downloadId);
        return {
          ok: true,
          classicalDatasetCsv: {
            downloadId: loaded.download.id,
            datasetSHA256: loaded.sha256,
            label: `${loaded.download.repoId} · ${loaded.download.filePath}`,
            csv: loaded.text,
          },
        };
      }
      case "listExternalTraining":
        return { ok: true, externalTraining: await externalTraining.view() };
      case "saveExternalTrainingProfile":
        await externalTraining.saveProfile({ ...(request.id ? { id: request.id } : {}), profile: request.profile });
        return { ok: true, externalTraining: await externalTraining.view() };
      case "removeExternalTrainingProfile":
        await externalTraining.removeProfile(request.id);
        return { ok: true, externalTraining: await externalTraining.view() };
      case "saveExternalTrainingCredential":
        await externalTraining.saveCredential(request.profileId, request.secret);
        return { ok: true, externalTraining: await externalTraining.view(), externalTrainingMessage: "Credential saved with OS credential storage." };
      case "clearExternalTrainingCredential":
        await externalTraining.clearCredential(request.profileId);
        return { ok: true, externalTraining: await externalTraining.view() };
      case "reviewExternalTrainingUpload":
        await externalTraining.review({ profileId: request.profileId, datasetPath: request.datasetPath });
        return { ok: true, externalTraining: await externalTraining.view() };
      case "submitExternalTrainingJob":
        await externalTraining.submit(request);
        return { ok: true, externalTraining: await externalTraining.view() };
      case "refreshExternalTrainingJob":
        await externalTraining.refresh(request.jobId);
        return { ok: true, externalTraining: await externalTraining.view() };
      case "cancelExternalTrainingJob":
        await externalTraining.cancel(request.jobId);
        return { ok: true, externalTraining: await externalTraining.view() };
      case "reconcileExternalTrainingJob":
        await externalTraining.reconcile(request.jobId);
        return { ok: true, externalTraining: await externalTraining.view() };
      case "abandonExternalTrainingJob":
        await externalTraining.abandon(request.jobId);
        return { ok: true, externalTraining: await externalTraining.view() };
      case "fetchExternalTrainingArtifact":
        await externalTraining.fetchArtifact(request.jobId);
        return { ok: true, externalTraining: await externalTraining.view() };
      case "listRunnerTraining":
        return { ok: true, runnerTraining: await runnerTraining.view() };
      case "reviewRunnerTrainingUpload":
        await runnerTraining.review({ environment: request.environment, workload: request.workload });
        return { ok: true, runnerTraining: await runnerTraining.view() };
      case "submitRunnerTrainingJob":
        await runnerTraining.submit(request);
        return { ok: true, runnerTraining: await runnerTraining.view() };
      case "refreshRunnerTrainingJob":
        await runnerTraining.refresh(request.jobId);
        return { ok: true, runnerTraining: await runnerTraining.view() };
      case "cancelRunnerTrainingJob":
        await runnerTraining.cancel(request.jobId);
        return { ok: true, runnerTraining: await runnerTraining.view() };
      case "importRunnerTrainingOutputs":
        await runnerTraining.importOutputs(request.jobId);
        return { ok: true, runnerTraining: await runnerTraining.view(), runnerTrainingMessage: "Outputs imported and verified." };
      case "admitRunnerTrainingAdapter":
        await runnerTraining.admit(request);
        return { ok: true, runnerTraining: await runnerTraining.view(), runnerTrainingMessage: "Added to the adapter Library.", state: await state() };
      case "evaluateRunnerTrainingAdapter":
        await runnerTraining.evaluate(request.jobId);
        return { ok: true, runnerTraining: await runnerTraining.view() };
      case "removeRunnerTrainingRemote":
        await runnerTraining.removeRemote(request.jobId);
        return { ok: true, runnerTraining: await runnerTraining.view() };
      case "admitExternalTrainingArtifact": {
        await externalTraining.admitArtifact(request);
        return { ok: true, externalTraining: await externalTraining.view(), externalTrainingMessage: "Admitted into the adapter Library.", state: await state() };
      }
      case "runDistributedTraining": {
        power.assertAllowed();
        refuseWhenBusy();
        return { ok: true, distributedRun: await distributed.run(request, callerId, callerSignal) };
      }
      case "cancelDistributedTraining":
        distributed.cancel(request.requestId, callerId);
        return { ok: true };
      case "runMetalKernel": {
        refuseWhenBusy();
        return { ok: true, metalKernel: await metalKernels.run({ requestId: request.requestId, callerId, request: request.request, ...(callerSignal ? { signal: callerSignal } : {}) }) };
      }
      case "cancelMetalKernel": {
        if (!metalKernels.cancel(request.requestId, callerId)) throw new Error("There is no running Metal kernel to cancel in this window.");
        return { ok: true, metalKernelMessage: "Cancellation requested. The kernel's GPU worker is being stopped." };
      }
      case "listDistributedRuns":
        return { ok: true, distributedRuns: await distributed.list() };
      case "listSyntheticRecipes":
        return { ok: true, syntheticRecipes: await syntheticRecipeStore.list() };
      case "saveSyntheticRecipe": {
        const saved = await syntheticRecipeStore.save({
          ...(request.id ? { id: request.id, expectedSHA256: request.expectedSHA256 } : {}),
          recipe: request.recipe,
        });
        return { ok: true, syntheticRecipe: saved };
      }
      case "generateSyntheticSamples": {
        if (syntheticGenerations.has(request.requestId)) throw new Error("This generation request is already active in this window.");
        refuseWhenBusy();
        const controller = new AbortController();
        const signal = callerSignal ? AbortSignal.any([controller.signal, callerSignal]) : controller.signal;
        syntheticGenerations.set(request.requestId, { callerId, controller });
        try {
          const generated = await syntheticRecipeStore.generate({ ...request, signal });
          return { ok: true, syntheticRun: generated.run, ...(generated.message ? { syntheticMessage: generated.message } : {}) };
        } finally {
          syntheticGenerations.delete(request.requestId);
        }
      }
      case "cancelSyntheticGeneration": {
        const active = syntheticGenerations.get(request.requestId);
        if (!active || active.callerId !== callerId) throw new Error("There is no active synthetic generation to cancel in this window.");
        active.controller.abort(new Error("Generation was cancelled by the user."));
        return { ok: true, syntheticMessage: "Cancellation requested. The active sample will stop before another sample starts." };
      }
      case "loadSyntheticRecipeRun":
        return { ok: true, syntheticRun: await syntheticRecipeStore.loadRun(request.runId) };
      case "reviewSyntheticSample":
        return { ok: true, syntheticRun: await syntheticRecipeStore.review(request) };
      case "verifySyntheticSamples": {
        const requestId = request.requestId ?? randomUUID();
        if (syntheticVerifications.has(requestId)) throw new Error("This verification request is already active in this window.");
        const controller = new AbortController();
        const signal = callerSignal ? AbortSignal.any([controller.signal, callerSignal]) : controller.signal;
        syntheticVerifications.set(requestId, { callerId, controller });
        try {
          return { ok: true, syntheticRun: await syntheticRecipeStore.verify({ runId: request.runId, signal }) };
        } catch (error) {
          // A cancel keeps every record judged so far plus the in-flight sample's incomplete record.
          if (!signal.aborted) throw error;
          return {
            ok: true,
            syntheticRun: await syntheticRecipeStore.loadRun(request.runId),
            syntheticMessage: "Verification was cancelled. Samples judged before the cancel keep their records, the sample in flight is recorded as unjudged, and samples not started show as not run.",
          };
        } finally {
          syntheticVerifications.delete(requestId);
        }
      }
      case "cancelSyntheticVerification": {
        const active = syntheticVerifications.get(request.requestId);
        if (!active || active.callerId !== callerId) throw new Error("There is no active sample verification to cancel in this window.");
        active.controller.abort(new Error("Verification was cancelled by the user."));
        return { ok: true, syntheticMessage: "Cancellation requested. The sample in flight will be stopped and recorded as unjudged." };
      }
      case "exportSyntheticAcceptedSamples":
        return { ok: true, syntheticExport: await syntheticRecipeStore.exportAccepted(request.runId) };
      case "probePython":
        return { ok: true, assessment: await probe(request.path) };
      case "usePython": {
        const value = await probe(request.path);
        await writeAddonConfig(trainingRoot, {
          python: request.path,
          managed: resolve(request.path) === resolve(managedPython(trainingRoot)),
          provenance: await captureProvenance(request.path, value.python),
        });
        assessment = { python: request.path, value };
        return { ok: true, assessment: value, state: await state() };
      }
      case "forgetPython":
        await writeAddonConfig(trainingRoot, undefined);
        assessment = undefined;
        return { ok: true, state: await state() };
      case "findPythons":
        return {
          ok: true,
          candidates: await findPythons({
            workerScript: options.workerScript,
            env: options.env,
            ...(options.probeRunner ? { run: options.probeRunner } : {}),
            ...(options.pythonCandidates ? { paths: options.pythonCandidates } : {}),
          }),
        };
      case "downloadGatedModel": {
        refuseWhenBusy();
        const entry = SPEECH_MODEL_CATALOG.find((candidate) => candidate.gated && candidate.repository === request.repository);
        const gated = entry?.gated;
        if (!gated) throw new Error(`${request.repository} is not a gated model Orvlet downloads; no other repository is accepted here.`);
        const config = await readAddonConfig(trainingRoot);
        if (!config) throw new Error("Choose a Python in the Python add-on first (it needs huggingface_hub, which mlx-audio installs).");
        const directory = join(await options.modelsDirectory(), request.repository.replace("/", "--"));
        const job = newJob("download", `Download ${request.repository}`);
        const networkEnv = await options.networkEnv();
        startStepJob(job, () =>
          runGatedDownloadJob(exportContext, job, { python: config.python, repository: request.repository, directory, licenseUrl: gated.licenseUrl, token: request.token, networkEnv }),
        );
        return { ok: true, jobId: job.id, state: await state() };
      }
      case "createEnvironment": {
        refuseWhenBusy();
        const base = await probe(request.basePython);
        if (Number.parseInt(base.python.split(".")[1] ?? "0", 10) < 12) {
          throw new Error(`Orvlet's environment needs Python 3.12 or later as its base; ${request.basePython} is ${base.python}.`);
        }
        const job = newJob("environment", "Python add-on environment");
        const networkEnv = await options.networkEnv();
        startStepJob(job, () =>
          runEnvironmentJob(exportContext, job, {
            basePython: request.basePython,
            environment: join(trainingRoot, "python"),
            includeGgufConversion: request.includeGgufConversion,
            includeAudioTraining: request.includeAudioTraining ?? false,
            includeDocumentParsers: request.includeDocumentParsers ?? false,
            includeSpeechModels: request.includeSpeechModels ?? false,
            networkEnv,
          }, async (python) => {
            try {
              const value = await probe(python);
              await writeAddonConfig(trainingRoot, { python, managed: true, provenance: await captureProvenance(python, value.python) });
              assessment = { python, value };
              return value.training.ok ? undefined : value.training.reason;
            } catch (error) {
              return error instanceof Error ? error.message : String(error);
            }
          }),
        );
        return { ok: true, jobId: job.id, state: await state() };
      }
      case "validateDataset": {
        const dataset = await readTrainingDataset(request.path);
        return { ok: true, validation: { ...dataset.validation, sha256: dataset.sha256, bytes: dataset.bytes } };
      }
      case "getBackgroundTraining":
        await backgroundReady;
        return { ok: true, backgroundTraining: backgroundView() };
      case "setBackgroundTraining": {
        await backgroundReady;
        background = request.settings;
        await backgroundStore.update(() => [{ id: "background", settings: background }]);
        power.applyActivity(userIsActive(background, options.sampleIdleSeconds?.()));
        syncBackgroundTimer();
        return { ok: true, backgroundTraining: backgroundView() };
      }
      case "lineageGraph":
        return { ok: true, lineage: await lineage.graph(request.adapterId) };
      case "replayStep": {
        power.assertAllowed();
        refuseWhenBusy();
        const replayJobId = await lineage.replay(request.jobId);
        return { ok: true, lineage: { ...(await lineage.graph()), replayJobId } };
      }
      case "studioResources": {
        const reading = options.sampleInferenceMemory ? await settle(options.sampleInferenceMemory) : undefined;
        const engine = reading && !isFailure(reading) && reading.ok ? reading.value : undefined;
        const active = store.active();
        const free = await statfs(trainingRoot).then((info) => info.bavail * info.bsize, () => undefined);
        return {
          ok: true,
          studioResources: {
            totalMemoryBytes: options.totalMemoryBytes,
            engine: { running: Boolean(engine), ...(engine?.model ? { model: engine.model } : {}), ...(engine?.footprintBytes !== undefined ? { footprintBytes: engine.footprintBytes } : {}) },
            ...(active?.kind === "train" && active.peakMemoryBytes !== undefined ? { trainingPeakBytes: active.peakMemoryBytes, trainingJob: active.name } : {}),
            ...(free !== undefined ? { freeDiskBytes: free } : {}),
          },
        };
      }
      case "buildPlan": {
        const current = await state();
        const models = await options.models();
        return {
          ok: true,
          buildPlan: planFromGoal(request.goal, {
            trainingReady: current.addon.assessment?.training.ok === true,
            engineAvailable: current.engineAvailable,
            converterAvailable: current.converterAvailable,
            totalMemoryBytes: options.totalMemoryBytes,
            localModels: models.filter((model) => model.kind === "chat" && model.format !== "gguf").map((model) => ({ id: model.id, bytes: model.sizeBytes })),
          }),
        };
      }
      case "getLicenceUse":
        await licenceReady;
        return { ok: true, licenceUse };
      case "setLicenceUse":
        await licenceReady;
        licenceUse = request.use;
        await licenceStore.update(() => [{ id: "licence" as const, use: licenceUse }]);
        return { ok: true, licenceUse };
      case "modelCard": {
        await licenceReady;
        const view = await readAdapter(request.adapterId);
        const parent = await chatModel(view.record.baseModel).catch(() => undefined);
        const lifecycle = await lifecycleStore.view();
        const card = buildStudioDerivedModelCard({
          record: view.record,
          baseModelName: parent?.name ?? view.record.baseModel,
          license: parent?.license,
          use: licenceUse,
          reports: view.evaluationReports ?? [],
          measurements: lifecycle.evaluationRecords.filter((record) => record.artifactId === view.record.id).map((record) => ({ label: `${record.metricName} on ${record.evaluationSetVersion}`, ...(record.metric.status === "measured" ? { value: record.metric.value } : {}) })),
          benchmarks: [...(await readBenchmarks(view.path)).map(describeBenchmark), ...((await readJudgeReports(view.path))[0] ? describeJudge((await readJudgeReports(view.path))[0]!) : [])],
          derived: store.list().filter((job) => job.adapterId === view.record.id && ["fuse", "gguf"].includes(job.kind) && job.state === "completed").map((job) => ({ name: job.name, kind: job.kind })),
          generatedAt: now(),
        });
        const path = join(view.path, "MODEL_CARD.md");
        await writeFile(path, card.markdown, { mode: 0o644 });
        return { ok: true, modelCard: { markdown: card.markdown, path, verdict: card.verdict } };
      }
      case "publishBundle": {
        await licenceReady;
        if (request.source.kind === "adapter") {
          const view = await readAdapter(request.source.id);
          const base = await trainableModel(view.record.baseModel);
          await licenceGate(base, "Publishing the bundle");
          const lifecycle = await lifecycleStore.view();
          const card = buildStudioDerivedModelCard({
            record: view.record, baseModelName: base.name, license: base.license, use: licenceUse, reports: view.evaluationReports ?? [],
            measurements: lifecycle.evaluationRecords.filter((record) => record.artifactId === view.record.id).map((record) => ({ label: `${record.metricName} on ${record.evaluationSetVersion}`, ...(record.metric.status === "measured" ? { value: record.metric.value } : {}) })),
            benchmarks: (await readBenchmarks(view.path)).map(describeBenchmark), derived: [], generatedAt: now(),
          });
          const files = [
            ...["adapters.safetensors", "adapter_config.json", ".orvlet-adapter.json"].map((name) => ({ relative: `adapter/${name}`, absolute: join(view.path, name), role: name.endsWith(".safetensors") ? ("adapter" as const) : ("config" as const) })),
            ...(await regularFiles(base.path)).filter((name) => TOKENIZER_FILES.has(name)).map((name) => ({ relative: `base-tokenizer/${name}`, absolute: join(base.path, name), role: "tokenizer" as const })),
          ];
          const recipe = await readFile(join(jobDirectory(view.record.id), "recipe.json"), "utf8").catch(() => undefined);
          const omitted = [...(recipe ? [] : ["recipe (this adapter was trained before recipes were saved)"]), ...((view.evaluationReports ?? []).length ? [] : ["evaluations (no paired evaluation recorded)"])];
          const generated = [
            { relative: "MODEL_CARD.md", content: card.markdown, role: "card" as const },
            ...(recipe ? [{ relative: "recipe.json", content: recipe, role: "recipe" as const }] : []),
            ...((view.evaluationReports ?? []).length ? [{ relative: "evaluations.json", content: JSON.stringify(view.evaluationReports, null, 1), role: "evaluations" as const }] : []),
          ];
          return { ok: true, studioBundle: await bundles.publish({ kind: "adapter", name: view.record.name || view.record.id, baseModel: view.record.baseModel, files, generated, omitted, destination: request.destination }) };
        }
        const model = await trainableModel(request.source.id);
        await licenceGate(model, "Publishing the bundle");
        const names = await regularFiles(model.path);
        const files = names.map((name) => ({ relative: `model/${name}`, absolute: join(model.path, name), role: name.endsWith(".safetensors") || name.endsWith(".gguf") ? ("weights" as const) : TOKENIZER_FILES.has(name) ? (name === "config.json" ? ("config" as const) : ("tokenizer" as const)) : name === "MODEL_CARD.md" ? ("card" as const) : ("other" as const) }));
        if (!files.some((file) => file.role === "weights")) throw new Error(`${model.name} has no weight files to bundle.`);
        const omitted = ["recipe (a model folder carries no Orvlet recipe)", "evaluations (a model folder carries no Orvlet evaluation)", ...(names.includes("MODEL_CARD.md") ? [] : ["card"])];
        return { ok: true, studioBundle: await bundles.publish({ kind: "model", name: model.name || model.id, files, generated: [], omitted, destination: request.destination }) };
      }
      case "inspectBundle":
        return { ok: true, bundleInspection: await bundles.inspect(request.path) };
      case "importBundle": {
        const imported = await bundles.importBundle({
          path: request.path, trustSigner: request.trustSigner, adaptersRoot, modelsDirectory: await options.modelsDirectory(),
          adapterIdOf: (json) => adapterIdSchema.parse((JSON.parse(json) as { id?: unknown }).id),
        });
        return { ok: true, studioBundle: imported, state: await state() };
      }
      case "listRegistry":
        return { ok: true, registryEntries: await bundles.listRegistry(request.path) };
      case "getFineTuneApi":
        return { ok: true, fineTuneApi: await fineTuneApi.view() };
      case "setFineTuneApi":
        return { ok: true, fineTuneApi: await fineTuneApi.setEnabled(request.enabled) };
      case "createFineTuneApiKey":
        return { ok: true, fineTuneApi: await fineTuneApi.createKey(request.name) };
      case "revokeFineTuneApiKey":
        return { ok: true, fineTuneApi: await fineTuneApi.revokeKey(request.id) };
      case "listTogether":
        return { ok: true, together: await together.list() };
      case "stopTogetherJob":
        together.stopJob(request.batchId, request.name);
        return { ok: true, together: await together.list() };
      case "startTogether": {
        power.assertAllowed();
        refuseWhenBusy();
        if (together.busy()) throw new Error("A batch of jobs is already training together.");
        const python = await trainingPython();
        const model = await trainableModel(request.model);
        await licenceGate(model, "Creating derived models");
        const record = await together.start(request, { root: join(trainingRoot, "studio", "together-runs"), adaptersRoot, now, python, workerScript: options.workerScript, env: options.env, startProcess: options.startProcess ?? startTrainingProcess, modelId: model.id, modelPath: model.path, logger: options.logger }, request.hyperparameters);
        return { ok: true, together: [record, ...(await together.list()).filter((item) => item.id !== record.id)] };
      }
      case "listVerifiedData":
        return { ok: true, verifiedData: await verifiedData.list() };
      case "buildVerifiedData": {
        // Row 2742: candidates from the selected local chat model; the gate decides what becomes training data.
        const model = await chatModel(request.model);
        const record = await verifiedData.build(request, model.id, callerSignal ?? new AbortController().signal);
        return { ok: true, verifiedData: [record, ...(await verifiedData.list()).filter((item) => item.id !== record.id)] };
      }
      case "listRunEvals":
        return { ok: true, runEvals: await runEvals.list(request.adapterId) };
      case "evaluateAgainstBase": {
        const record = await runEvals.run(request, {
          adaptersRoot, now,
          resolveModel: async (baseModel) => (await trainableModel(baseModel)).id,
          engineEndpoint: options.engineEndpoint ?? (async () => { throw new Error("The local Orvlet Engine is not available in this window."); }),
        }, callerSignal ?? new AbortController().signal);
        return { ok: true, runEvals: [record, ...(await runEvals.list(request.adapterId)).filter((item) => item.id !== record.id)] };
      }
      case "listStudioProjects":
        return { ok: true, studioProjects: await studioProjects.list() };
      case "createStudioProject":
        return { ok: true, studioProjects: await studioProjects.create(request) };
      case "deleteStudioProject":
        return { ok: true, studioProjects: await studioProjects.delete(request.id) };
      case "assignToStudioProject":
        return { ok: true, studioProjects: await studioProjects.assign(request.projectId, request.kind, request.id) };
      case "familyHealthBoard":
        return { ok: true, familyHealth: { board: await familyHealth.board(), folder: familyHealth.folder } };
      case "importFamilyHealthFiles": {
        const { imported, refused } = await familyHealth.import(request.paths);
        return { ok: true, familyHealth: { board: await familyHealth.board(), folder: familyHealth.folder, imported, refused } };
      }
      case "listBlindPanels":
        return { ok: true, blindPanels: await blindPanels.list() };
      case "startBlindPanel": {
        // Row 2734: the Engine answers held-out prompts three ways; the person ranks them blind.
        const record = await blindPanels.start(request, {
          adaptersRoot, now,
          resolveModel: async (baseModel) => (await trainableModel(baseModel)).id,
          engineEndpoint: options.engineEndpoint ?? (async () => { throw new Error("The local Orvlet Engine is not available in this window."); }),
        }, callerSignal ?? new AbortController().signal);
        return { ok: true, blindPanels: [record, ...(await blindPanels.list()).filter((item) => item.id !== record.id)] };
      }
      case "submitBlindPanel": {
        const record = await blindPanels.submit(request, { adaptersRoot, now });
        return { ok: true, blindPanels: [record, ...(await blindPanels.list()).filter((item) => item.id !== record.id)] };
      }
      case "listAsyncRl":
        return { ok: true, asyncRl: await asyncRl.list() };
      case "stopAsyncRl":
        asyncRl.stop(request.runId);
        return { ok: true, asyncRl: await asyncRl.list() };
      case "startAsyncRl": {
        // Row 2821: rollouts from the resident Engine overlap the trainer's updates on the previous batch.
        power.assertAllowed();
        refuseWhenBusy();
        if (asyncRl.busy()) throw new Error("An asynchronous RL run is already active.");
        const python = await trainingPython();
        const model = await trainableModel(request.model);
        await licenceGate(model, "Creating derived models");
        // Studio S-7: an audited verifier command as the reward; refused here when the audit is missing, stale or unusable.
        const opened = request.verifierAuditId ? await openAuditedVerifier(verifierLabDeps, request.verifierAuditId) : undefined;
        const verifier = opened ? { verify: opened.verify, auditId: opened.audit.id, falsePositiveRate: opened.audit.report.falsePositiveRate, networkDenied: opened.networkDenied, close: opened.close } : undefined;
        const record = await asyncRl.start(request, { ...(verifier ? { verifier } : {}), root: join(trainingRoot, "studio", "async-rl-runs"), adaptersRoot, now, python, workerScript: options.workerScript, env: options.env, startProcess: options.startProcess ?? startTrainingProcess, modelId: model.id, modelPath: model.path, engineEndpoint: options.engineEndpoint ?? (async () => { throw new Error("The local Orvlet Engine is not available in this window."); }), logger: options.logger }).catch(async (error: unknown) => { await verifier?.close().catch(() => undefined); throw error; });
        return { ok: true, asyncRl: [record, ...(await asyncRl.list()).filter((item) => item.id !== record.id)] };
      }
      case "listXtokReports":
        return { ok: true, xtokReports: await xtokStore.load() };
      case "distillCrossTokenizer": {
        refuseWhenBusy();
        const python = await trainingPython();
        const student = await trainableModel(request.studentModel);
        const teacher = await chatModel(request.teacherModel);
        if (teacher.id === student.id) throw new Error("Choose a teacher other than the student.");
        await licenceGate(student, "Distilling");
        await licenceGate(teacher, "Distilling from this teacher");
        const id = randomUUID();
        const directory = join(trainingRoot, "studio", "xtok", id);
        setEvaluationActive = true;
        try {
          const outcome = await runWorkerEvent<Omit<XtokReport, "id" | "at" | "teacherModel" | "studentModel">>({
            python, workerScript: options.workerScript, env: options.env, startProcess: options.startProcess ?? startTrainingProcess, workDirectory: join(trainingRoot, "xtok-work", id), command: "distill-xtok", event: "distillXtok", timeoutMs: 2 * 60 * 60_000,
            config: { teacherPath: teacher.path, studentPath: student.path, trainPath: request.trainPath, heldOutPath: request.heldOutPath, outDirectory: directory, hyperparameters: { iterations: request.iterations, learningRate: 1e-4, rank: 8, scale: 20, numLayers: 8, maxSequenceLength: 128, seed: 3, maxNewTokens: 16, hardLabelWeight: 0.1 } },
            ...(callerSignal ? { signal: callerSignal } : {}),
          });
          const report = xtokReportSchema.parse({ ...outcome, id, at: now(), teacherModel: teacher.id, studentModel: student.id });
          await xtokStore.update((all) => [report, ...all].slice(0, 50));
          return { ok: true, xtokReport: report, xtokReports: await xtokStore.load() };
        } finally {
          setEvaluationActive = false;
        }
      }
      case "listOverlays":
        return { ok: true, overlays: await overlayStore.load() };
      case "runDirection": {
        refuseWhenBusy();
        const python = await trainingPython();
        const model = await trainableModel(request.model);
        await licenceGate(model, "Applying a direction overlay");
        const before = await weightsDigest(model.path);
        const id = randomUUID();
        const directory = join(trainingRoot, "studio", "overlays", id);
        setEvaluationActive = true;
        try {
          const outcome = await runWorkerEvent<{ layer: number; results: Record<"before" | "after" | "removed", unknown> }>({
            python, workerScript: options.workerScript, env: options.env, startProcess: options.startProcess ?? startTrainingProcess, workDirectory: join(trainingRoot, "direction", randomUUID()),
            command: "direction", event: "direction", timeoutMs: 60 * 60_000,
            config: { modelPath: model.path, behaviour: request.behaviour, mode: request.mode, alpha: request.alpha, suitesPath: join(dirname(options.workerScript), "direction_suites.json"), capabilityRows: request.capabilityRowsPath, capabilityLimit: request.capabilityLimit, outDirectory: directory },
            ...(callerSignal ? { signal: callerSignal } : {}),
          });
          const results = { before: suiteResultSchema.parse(outcome.results.before), after: suiteResultSchema.parse(outcome.results.after), removed: suiteResultSchema.parse(outcome.results.removed) };
          const gate = gateOverlay(results.before, results.after);
          const record: OverlayRecord = { id, at: now(), model: model.id, behaviour: request.behaviour, mode: request.mode, alpha: request.alpha, layer: outcome.layer, directory, results, weightsSHA256Before: before, weightsSHA256After: await weightsDigest(model.path), gate };
          await writeFile(join(directory, "overlay.json"), JSON.stringify(record, null, 1));
          await overlayStore.update((all) => [record, ...all].slice(0, 50));
          return { ok: true, overlay: record, overlays: await overlayStore.load() };
        } finally {
          setEvaluationActive = false;
        }
      }
      case "exportOverlay": {
        const record = (await overlayStore.load()).find((item) => item.id === request.id);
        if (!record) throw new Error("No overlay has this id.");
        if (!record.gate.exportAllowed) throw new Error(`Export is blocked by the safety gate. ${record.gate.reasons.join(" ")}`);
        if (record.weightsSHA256Before !== record.weightsSHA256After) throw new Error("The model's weights changed while the overlay was measured, so its result cannot be trusted.");
        const parent = await chatModel(record.model);
        await licenceGate(parent, "Exporting the overlay");
        const files = ["overlay.safetensors", "overlay.json"].map((name) => ({ relative: `overlay/${name}`, absolute: join(record.directory, name), role: name.endsWith(".json") ? ("recipe" as const) : ("other" as const) }));
        return { ok: true, studioBundle: await bundles.publish({ kind: "overlay", name: `${record.behaviour}-${record.mode}-${record.id.slice(0, 8)}`, baseModel: record.model, files, generated: [], omitted: [], destination: request.destination }) };
      }
      case "listJudgeReports":
        return { ok: true, judgeReports: await readJudgeReports((await readAdapter(request.adapterId)).path) };
      case "runJudge": {
        refuseWhenBusy();
        const python = await trainingPython();
        const view = await readAdapter(request.adapterId);
        const base = await trainableModel(view.record.baseModel);
        await licenceGate(base, "Judging");
        const judge = await chatModel(request.judgeModel);
        if (judge.id === base.id) throw new Error("Choose a judge model other than the model being judged.");
        const suitesBytes = request.suitesPath ? await readFile(request.suitesPath) : undefined;
        setEvaluationActive = true;
        try {
          const outcome = await runWorkerEvent<{ calibration: JudgeReport["calibration"]; subjects: Record<string, JudgeReport["model"]>; judgeSeconds: number }>({
            python, workerScript: options.workerScript, env: options.env, startProcess: options.startProcess ?? startTrainingProcess, workDirectory: join(trainingRoot, "judge", randomUUID()),
            command: "judge", event: "judge", timeoutMs: 60 * 60_000,
            config: { judgeModelPath: judge.path, subjectModelPath: base.path, subjects: [["parent", null], ["model", view.path]], ...(request.suitesPath ? { suitesPath: request.suitesPath } : {}) },
            ...(callerSignal ? { signal: callerSignal } : {}),
          });
          const report = judgeReportSchema.parse({
            id: randomUUID(), at: now(), judgeModel: judge.id, calibration: outcome.calibration, parent: outcome.subjects.parent, model: outcome.subjects.model, judgeSeconds: outcome.judgeSeconds,
            ...(suitesBytes ? { suitesSHA256: createHash("sha256").update(suitesBytes).digest("hex") } : {}),
          });
          const reports = [report, ...(await readJudgeReports(view.path))].slice(0, 50);
          await writeFile(join(view.path, "JUDGE.json"), JSON.stringify({ version: 1, reports }, null, 1));
          return { ok: true, judgeReport: report, judgeReports: reports };
        } finally {
          setEvaluationActive = false;
        }
      }
      case "fetchBenchmarkSample": {
        // The only network use of the harness, and only on the user's click: one HTTPS GET to the Hub's rows service.
        const source = BENCHMARK_SOURCES[request.benchmark];
        const url = new URL("https://datasets-server.huggingface.co/rows");
        for (const [key, value] of Object.entries({ dataset: source.dataset, config: source.config, split: source.split, offset: "0", length: String(request.rows) })) url.searchParams.set(key, value);
        const response = await fetch(url, { signal: AbortSignal.timeout(60_000), redirect: "error" });
        if (!response.ok) throw new Error(`The Hugging Face rows service answered ${response.status} for ${source.dataset}.`);
        const body = (await response.json()) as { rows?: { row: unknown }[] };
        const fetched = (body.rows ?? []).map((entry) => entry.row);
        if (fetched.length === 0) throw new Error(`No rows came back for ${source.dataset}.`);
        const directory = join(trainingRoot, "studio", "benchmarks");
        await mkdir(directory, { recursive: true });
        const path = join(directory, `${request.benchmark}.jsonl`);
        await writeFile(path, `${fetched.map((row) => JSON.stringify(row)).join("\n")}\n`);
        return { ok: true, benchmarkSample: { path, rows: fetched.length, source: `${source.dataset} (${source.config}, ${source.split})` } };
      }
      case "listOptimizeRuns":
        return { ok: true, optimizeRuns: await readOptimizeRuns() };
      case "runOptimize": {
        // v830: build quantized variants, score and time each against the original, keep the fastest that matches it.
        refuseWhenBusy();
        const python = await trainingPython();
        const original = await chatModel(request.model);
        if (original.format !== "mlx") throw new Error("Optimize needs an MLX chat model from the Library.");
        if (await isQuantizedModelFolder(original.path)) throw new Error("Optimize starts from an unquantized MLX model; this folder is already quantized.");
        const modelsFolder = await options.modelsDirectory();
        const record = await runOptimize(
          { name: request.name, benchmark: request.benchmark, margin: request.margin, variants: request.variants, keepRejected: request.keepRejected },
          {
            originalPath: original.path,
            modelId: original.id,
            chip: cpus()[0]?.model ?? arch(),
            now,
            ...(callerSignal ? { signal: callerSignal } : {}),
            async buildVariant(variant, folderName) {
              const spec = OPTIMIZE_VARIANTS[variant];
              const output = join(modelsFolder, modelFolderName(folderName));
              if (await stat(output).then(() => true, () => false)) return { error: `${output} already exists; choose another name.` };
              const started = await answer({ op: "quantizeMlx", model: original.id, name: folderName, bits: spec.bits, method: spec.method, ...("oqLevel" in spec ? { oqLevel: spec.oqLevel } : {}) } as NonPreparationTrainingRequest, callerId, callerSignal);
              if (!started.ok || !started.jobId) return { error: started.error ?? "The quantize job did not start." };
              for (;;) {
                const job = store.get(started.jobId);
                if (!job) return { error: "The quantize job disappeared." };
                if (!isTrainingJobActive(job)) return job.state === "completed" ? { path: job.outputPath ?? output } : { error: job.detail ?? `The quantize job ended as ${job.state}.` };
                if (callerSignal?.aborted) {
                  await runner.stop(job.id);
                  return { error: "Cancelled." };
                }
                await new Promise((resolve) => setTimeout(resolve, 2_000));
              }
            },
            async measure(targets) {
              setEvaluationActive = true;
              try {
                const outcome = await runWorkerEvent<{ results: { variant: string; correct: number; total: number; tokensPerSecond: number; prefillTokensPerSecond?: number; peakMemoryBytes: number; folderBytes: number }[] }>({
                  python, workerScript: options.workerScript, env: options.env, startProcess: options.startProcess ?? startTrainingProcess, workDirectory: join(trainingRoot, "optimize", randomUUID()),
                  command: "optimize-measure", event: "optimize", timeoutMs: 6 * 60 * 60_000,
                  config: { benchmark: request.benchmark, rowsPath: request.rowsPath, limit: request.limit, targets },
                  ...(callerSignal ? { signal: callerSignal } : {}),
                });
                return outcome.results;
              } finally {
                setEvaluationActive = false;
              }
            },
            async removeFolder(path) {
              if (dirname(path) !== modelsFolder) throw new Error("Refusing to remove a folder outside the models folder.");
              await rm(path, { recursive: true, force: true });
            },
          },
        );
        const saved = [optimizeRecordSchema.parse(record), ...(await readOptimizeRuns())].slice(0, 50);
        await mkdir(join(trainingRoot, "optimize"), { recursive: true, mode: 0o700 });
        await writeFile(join(trainingRoot, "optimize", "runs.json"), JSON.stringify({ version: 1, records: saved }, null, 1), { mode: 0o600 });
        return { ok: true, optimize: record, optimizeRuns: saved };
      }
      case "listBenchmarks":
        return { ok: true, benchmarks: await readBenchmarks((await readAdapter(request.adapterId)).path) };
      case "runBenchmark": {
        refuseWhenBusy();
        const python = await trainingPython();
        const view = await readAdapter(request.adapterId);
        const base = await trainableModel(view.record.baseModel);
        await licenceGate(base, "Benchmarking");
        const rowsBytes = await readFile(request.rowsPath);
        setEvaluationActive = true;
        try {
          const outcome = await runWorkerEvent<{ rows: number; results: { label: string; correct: number; total: number; accuracy: number; seconds: number }[] }>({
            python, workerScript: options.workerScript, env: options.env, startProcess: options.startProcess ?? startTrainingProcess, workDirectory: join(trainingRoot, "benchmarks", randomUUID()),
            command: "benchmark", event: "benchmark", timeoutMs: 60 * 60_000,
            config: { modelPath: base.path, benchmark: request.benchmark, rowsPath: request.rowsPath, limit: request.limit, targets: [{ label: `parent ${base.name}` }, { label: `model ${view.record.name}`, adapterDirectory: view.path }] },
            ...(callerSignal ? { signal: callerSignal } : {}),
          });
          const [parent, model] = outcome.results;
          if (!parent || !model) throw new Error("The benchmark worker returned fewer results than models scored.");
          const record: BenchmarkRecord = { id: randomUUID(), at: now(), benchmark: request.benchmark, rowsSHA256: createHash("sha256").update(rowsBytes).digest("hex"), rows: outcome.rows, parent, model, ...compareBenchmark(parent, model) };
          const records = [record, ...(await readBenchmarks(view.path))].slice(0, 200);
          await writeFile(join(view.path, "BENCHMARKS.json"), JSON.stringify({ version: 1, records }, null, 1));
          return { ok: true, benchmark: record, benchmarks: records };
        } finally {
          setEvaluationActive = false;
        }
      }
      case "listPreflights":
        return { ok: true, preflights: await preflightStore.load() };
      case "recordPreflightDecision": {
        const all = await preflightStore.update((records) => records.map((record) => (record.id === request.id ? { ...record, decision: request.decision } : record)));
        if (!all.some((record) => record.id === request.id)) throw new Error("No pre-flight has this id.");
        return { ok: true, preflights: all };
      }
      case "preflight": {
        refuseWhenBusy();
        const python = await trainingPython();
        const model = await trainableModel(request.model);
        const shape = await readTrainingModelShape(model.path);
        if (!shape) throw new Error(`${model.name} has no config.json with its shape; the pre-flight needs it for the training plan.`);
        const setBytes = await readFile(request.evaluationSetPath);
        const parseRows = (text: string, label: string) =>
          text.split("\n").filter((line) => line.trim()).map((line, index) => {
            const row = JSON.parse(line) as { prompt?: unknown; completion?: unknown };
            if (typeof row.prompt !== "string" || typeof row.completion !== "string") throw new Error(`${label} row ${index + 1} needs string "prompt" and "completion" fields.`);
            return { prompt: row.prompt, completion: row.completion };
          });
        const rows = parseRows(setBytes.toString("utf8"), "Held-out");
        if (rows.length === 0 || rows.length > PREFLIGHT_MAX_ROWS) throw new Error(`The held-out set needs 1 to ${PREFLIGHT_MAX_ROWS} rows for a pre-flight; it has ${rows.length}.`);
        const fewShot = request.fewShotFromPath && request.fewShotCount > 0 ? parseRows(await readFile(request.fewShotFromPath, "utf8"), "Training").slice(0, request.fewShotCount) : [];
        const plan = await buildPlan(shape, request.hyperparameters);
        setEvaluationActive = true;
        try {
          const outcome = await runWorkerEvent<{ arms: unknown[] }>({
            python, workerScript: options.workerScript, env: options.env, startProcess: options.startProcess ?? startTrainingProcess, workDirectory: join(trainingRoot, "preflights", randomUUID()),
            command: "preflight", event: "preflight", config: { modelPath: model.path, rows, canon: request.canon, fewShot, ...(request.verifierPattern ? { verifierPattern: request.verifierPattern } : {}) },
            ...(callerSignal ? { signal: callerSignal } : {}),
          });
          const arms = outcome.arms.map((arm) => preflightArmSchema.parse(arm));
          const verdict = adviseFromArms(arms, request.target, plan);
          const record: PreflightRecord = {
            id: randomUUID(), at: now(), model: model.id, evaluationSetSHA256: createHash("sha256").update(setBytes).digest("hex"), rows: rows.length, target: request.target, arms,
            skipped: request.verifierPattern ? [] : ["verify-repair: no verifier rule was given, so the verify-and-repair arm was not run"],
            advice: verdict.advice, sentence: verdict.sentence,
            plan: { predictedPeakBytes: plan.predictedPeakBytes, predictedStepSeconds: plan.predictedStepSeconds, predictedTotalSeconds: plan.predictedTotalSeconds, throughputBasis: plan.throughputBasis },
          };
          await preflightStore.update((all) => [record, ...all].slice(0, 50));
          return { ok: true, preflight: record };
        } finally {
          setEvaluationActive = false;
        }
      }
      case "listRoutes":
        return { ok: true, routes: await routeStore.load() };
      case "routePrompt": {
        const route = (await routeStore.load()).find((item) => item.id === request.name);
        if (!route) throw new Error("No route has this name.");
        const hit = routeText(route.router, request.prompt);
        return { ok: true, routedPrompt: { domain: hit.domain, adapterId: route.experts.find((expert) => expert.domain === hit.domain)!.adapterId } };
      }
      case "evaluateRoute": {
        refuseWhenBusy();
        const python = await trainingPython();
        const views = await Promise.all(request.experts.map((expert) => readAdapter(expert.adapterId)));
        const general = request.generalAdapterId ? await readAdapter(request.generalAdapterId) : undefined;
        const baseId = views[0]!.record.baseModel;
        if ([...views, ...(general ? [general] : [])].some((view) => view.record.baseModel !== baseId)) throw new Error("A route's experts and its general adapter must share one base model.");
        const base = await trainableModel(baseId);
        await licenceGate(base, "Evaluating the route");
        // The router learns from each expert's own training prompts (the split its job saved).
        const examples: { domain: string; text: string }[] = [];
        for (const [index, expert] of request.experts.entries()) {
          const file = join(jobDirectory(views[index]!.record.id), "data", "train.jsonl");
          const text = await readFile(file, "utf8").catch(() => { throw new Error(`The training data of ${views[index]!.record.name} is no longer saved, so the router cannot learn its domain.`); });
          for (const line of text.split("\n")) {
            if (!line.trim()) continue;
            const prompt = rowText(JSON.parse(line)).trim();
            if (prompt) examples.push({ domain: expert.domain, text: prompt });
          }
        }
        const { train, held } = splitRouterExamples(examples);
        const router = trainRouter(train);
        const accuracy = routerAccuracy(router, held);
        const evalText = (await readFile(request.evaluationSetPath, "utf8")).split("\n").filter((line) => line.trim()).map((line) => rowText(JSON.parse(line)));
        setEvaluationActive = true;
        const scratch = join(trainingRoot, "route-evals", randomUUID());
        try {
          const score = async (label: string, adapter: (typeof views)[number] | undefined) => {
            const result = await scoreEvaluationSet({
              python, workerScript: options.workerScript, env: options.env, startProcess: options.startProcess ?? startTrainingProcess, workDirectory: join(scratch, label),
              modelPath: base.path, ...(adapter ? { adapterDirectory: adapter.path } : {}), evaluationSetPath: request.evaluationSetPath,
              maxSequenceLength: views[0]!.record.hyperparameters.maxSequenceLength, maskPrompt: views[0]!.record.hyperparameters.maskPrompt, ...(callerSignal ? { signal: callerSignal } : {}),
            });
            if (result.perExampleLoss.length !== evalText.length) throw new Error("The scorer skipped some evaluation rows, so per-row routing cannot be compared.");
            return result;
          };
          const generalScore = await score("general", general);
          const perExpert: Record<string, number[]> = {};
          let setSHA = generalScore.evaluationSetSHA256;
          for (const [index, expert] of request.experts.entries()) {
            const scored = await score(`expert-${index}`, views[index]);
            perExpert[expert.domain] = scored.perExampleLoss;
            setSHA = scored.evaluationSetSHA256;
          }
          const evaluation = combineRouted(router, evalText, perExpert, generalScore.perExampleLoss, general ? `general adapter ${general.record.name}` : "base model", { accuracy, examples: held.length });
          const record: RouteRecord = {
            id: request.name, baseModel: baseId, router, evaluationSetSHA256: setSHA, evaluationSetVersion: request.evaluationSetVersion, createdAt: now(),
            experts: request.experts.map((expert, index) => ({ ...expert, adapterSHA256: views[index]!.record.adapterSHA256 })), evaluation,
          };
          await routeStore.update((all) => [record, ...all.filter((item) => item.id !== record.id)].slice(0, 50));
          return { ok: true, routeEvaluation: evaluation, routes: await routeStore.load() };
        } finally {
          setEvaluationActive = false;
          await rm(scratch, { recursive: true, force: true });
        }
      }
      case "exportRoute": {
        const route = (await routeStore.load()).find((item) => item.id === request.name);
        if (!route) throw new Error("No route has this name; evaluate it first.");
        const views = await Promise.all(route.experts.map((expert) => readAdapter(expert.adapterId)));
        const base = await trainableModel(route.baseModel);
        await licenceGate(base, "Exporting the route");
        for (const [index, expert] of route.experts.entries()) {
          if (views[index]!.record.adapterSHA256 !== expert.adapterSHA256) throw new Error(`Expert ${expert.adapterId} has changed since the route was evaluated; evaluate it again.`);
        }
        const files = views.flatMap((view) => ["adapters.safetensors", "adapter_config.json", ".orvlet-adapter.json"].map((name) => ({ relative: `experts/${view.record.id}/${name}`, absolute: join(view.path, name), role: name.endsWith(".safetensors") ? ("adapter" as const) : ("config" as const) })));
        const card = ["# Route " + route.id, "", `Experts on \`${route.baseModel}\`: ${route.experts.map((expert) => `${expert.domain} → ${expert.adapterId}`).join(", ")}.`, `Held-out loss on ${route.evaluationSetVersion} (${route.evaluation.rows} rows): routed ${route.evaluation.routedLoss.toFixed(4)} vs ${route.evaluation.generalLabel} ${route.evaluation.generalLoss.toFixed(4)} (${route.evaluation.verdict}).`, ""].join("\n");
        const generated = [{ relative: "route.json", content: JSON.stringify(route, null, 1), role: "recipe" as const }, { relative: "MODEL_CARD.md", content: card, role: "card" as const }];
        return { ok: true, studioBundle: await bundles.publish({ kind: "route", name: route.id, baseModel: route.baseModel, files, generated, omitted: [], destination: request.destination }) };
      }
      case "soupSweep": {
        // Row 2824: one soup per mixing point, each scored on the same held-out set; the soups are scratch files.
        refuseWhenBusy();
        const python = await trainingPython();
        const views = await Promise.all(request.adapterIds.map((id) => readAdapter(id)));
        const baseId = views[0]!.record.baseModel;
        if (views.some((view) => view.record.baseModel !== baseId)) throw new Error("These adapters were trained on different base models; only adapters of one base can be averaged.");
        const base = await trainableModel(baseId);
        await licenceGate(base, "Averaging adapters");
        setEvaluationActive = true;
        const scratch = join(trainingRoot, "soups", randomUUID());
        try {
          const points: { weights: number[]; heldOutLoss?: number; error?: string }[] = [];
          let evaluationSetSHA256: string | undefined;
          for (const [index, weights] of request.points.entries()) {
            try {
              const out = join(scratch, `point-${index}`);
              await runSoup({ python, workerScript: options.workerScript, env: options.env, startProcess: options.startProcess ?? startTrainingProcess, workDirectory: join(scratch, `work-${index}`), adapters: views.map((view) => view.path), weights, out, ...(callerSignal ? { signal: callerSignal } : {}) });
              const evaluation = await evaluateAdapterOnSet({
                python, workerScript: options.workerScript, env: options.env, startProcess: options.startProcess ?? startTrainingProcess,
                workDirectory: join(scratch, `eval-${index}`), modelPath: base.path, adapterDirectory: out, adapterId: views[0]!.record.id, lineId: baseId,
                evaluationSetPath: request.evaluationSetPath, evaluationSetVersion: request.evaluationSetVersion,
                maxSequenceLength: views[0]!.record.hyperparameters.maxSequenceLength, maskPrompt: views[0]!.record.hyperparameters.maskPrompt, now, ...(callerSignal ? { signal: callerSignal } : {}),
              });
              evaluationSetSHA256 = evaluation.evaluationSetSHA256;
              points.push(evaluation.metric.status === "measured" ? { weights: [...weights], heldOutLoss: evaluation.metric.value } : { weights: [...weights], error: evaluation.metric.reason });
            } catch (error) {
              points.push({ weights: [...weights], error: (error instanceof Error ? error.message : String(error)).slice(0, 300) });
            }
          }
          const best = bestSoupPoint(points);
          return { ok: true, soupSweep: { adapterIds: request.adapterIds, ...(evaluationSetSHA256 ? { evaluationSetSHA256 } : {}), points, ...(best !== undefined ? { best } : {}) } };
        } finally {
          setEvaluationActive = false;
          await rm(scratch, { recursive: true, force: true });
        }
      }
      case "saveSoup": {
        refuseWhenBusy();
        const python = await trainingPython();
        const views = await Promise.all(request.adapterIds.map((id) => readAdapter(id)));
        const baseId = views[0]!.record.baseModel;
        if (views.some((view) => view.record.baseModel !== baseId)) throw new Error("These adapters were trained on different base models; only adapters of one base can be averaged.");
        await licenceGate(await trainableModel(baseId), "Saving the averaged adapter");
        const final = join(adaptersRoot, request.name);
        if (await stat(final).then(() => true, () => false)) throw new Error(`An adapter named ${request.name} already exists; choose another name.`);
        const staging = join(adaptersRoot, `.partial-soup-${randomUUID()}`);
        try {
          const { rank } = await runSoup({ python, workerScript: options.workerScript, env: options.env, startProcess: options.startProcess ?? startTrainingProcess, workDirectory: join(trainingRoot, "soups", randomUUID()), adapters: views.map((view) => view.path), weights: request.weights, out: staging });
          const first = views[0]!.record;
          const record = {
            ...first, id: request.name, name: request.name, datasetName: `soup of ${request.adapterIds.join(" + ")}`, trainExamples: 0, validExamples: 0, iterations: 0,
            finalTrainLoss: null, finalValidLoss: null, peakMemoryBytes: null, trainedSeconds: null, tokensPerSecond: null, createdAt: now(),
            hyperparameters: { ...first.hyperparameters, rank },
            adapterSHA256: await sha256File(join(staging, "adapters.safetensors")),
            soup: views.map((view, index) => ({ adapter: view.record.id, adapterSHA256: view.record.adapterSHA256, weight: request.weights[index] })),
          };
          await writeFile(join(staging, ".orvlet-adapter.json"), JSON.stringify(record, null, 1));
          await rename(staging, final);
        } catch (error) {
          await rm(staging, { recursive: true, force: true });
          throw error;
        }
        return { ok: true, soupAdapterId: request.name, state: await state() };
      }
      case "startSweep": {
        // Row 2810: refuse up front what the first run would refuse, so a bad sweep never half-starts.
        power.assertAllowed();
        refuseWhenBusy();
        await trainingPython();
        await trainableModel(request.model);
        return { ok: true, sweeps: [await sweepRunner.start(request)] };
      }
      case "stopSweep":
        await sweepRunner.stop(request.sweepId);
        return { ok: true, sweeps: await sweepRunner.list() };
      case "listSweeps":
        return { ok: true, sweeps: await sweepRunner.list() };
      case "planTraining": {
        // Row 2808: prediction only; calibrated from this Mac's measured jobs, warned against the running engine.
        const model = await chatModel(request.model);
        const shape = await readTrainingModelShape(model.path);
        if (!shape) throw new Error(`${model.name} has no config.json with its shape; the plan is not available.`);
        return { ok: true, trainingPlan: await buildPlan(shape, request.hyperparameters) };
      }
      case "estimate": {
        const model = await chatModel(request.model);
        const shape = await readTrainingModelShape(model.path);
        power.assertAllowed();
        if (!shape) throw new Error(`${model.name} has no config.json with its shape; the estimate is not available.`);
        const estimate = estimateTrainingMemory(shape, request.hyperparameters, options.totalMemoryBytes);
        const plan = await planFor(shape, request.hyperparameters, request.meanExampleTokens);
        return {
          ok: true,
          // Row 2808: the estimate carries the row-2808 plan.
          estimate: {
            ...estimate,
            plan,
            qlora: shape.quantizationBits !== undefined,
            fineTuneType: request.hyperparameters.fineTuneType,
            optimizer: request.hyperparameters.optimizer,
            admission: admitTrainingMode(request.hyperparameters, shape),
            trainableParameters: estimateTrainableParameters(shape, request.hyperparameters),
            table: trainingMemoryTable(shape, request.hyperparameters, options.totalMemoryBytes),
          },
        };
      }
      case "modelSurgery": {
        // Rows 2786, 2789, 2793 (specs/model-surgery-surface.md): merge, stack or prune layers of Library models.
        const python = await trainingPython();
        const resolved = surgeryModels(request, await options.models());
        if (request.mode === "preview") {
          if (surgeryPreviewInFlight) throw new Error("A model surgery preview is still running.");
          surgeryPreviewInFlight = true;
          try {
            return { ok: true, surgery: await previewSurgery(surgeryPreviewDeps, python, buildSurgeryConfig(request, resolved), callerSignal) };
          } finally {
            surgeryPreviewInFlight = false;
          }
        }
        refuseWhenBusy();
        if (!request.name) throw new Error("Name the new model.");
        const output = join(await options.modelsDirectory(), modelFolderName(request.name));
        if (await stat(output).then(() => true, () => false)) throw new Error(`${output} already exists; choose another name.`);
        const job = newJob("surgery", request.name, { baseModel: resolved.sources[0]!.id });
        startStepJob(job, () => runSurgeryJob(exportContext, job, python, { request, resolved, outputDirectory: output }));
        return { ok: true, jobId: job.id, state: await state() };
      }
      case "verifierLab": {
        // Rows 2796, 2797, 2798 (specs/verifier-lab-surface.md): audit, composite and difficulty banding of a verifier command.
        if (verifierLabInFlight) throw new Error("A verifier lab run is still in progress.");
        if (request.request.action === "band") refuseWhenBusy();
        verifierLabInFlight = true;
        try {
          return { ok: true, verifierLab: await runVerifierLab(verifierLabDeps, request.request, { python: () => trainingPython(), models: () => options.models(), ...(callerSignal ? { signal: callerSignal } : {}) }) };
        } finally {
          verifierLabInFlight = false;
        }
      }
      case "previewTokens": {
        // Row 2800: read-only; the worker loads the tokenizer only, so no busy or architecture check applies.
        if (tokenPreviewInFlight) throw new Error("A token preview is still running.");
        const python = await trainingPython();
        const model = await chatModel(request.model);
        const source = request.preparedDatasetId ? await preparation.load(request.preparedDatasetId) : undefined;
        const dataset = source ? { format: source.manifest.format, ok: true, content: source.contents.train } : await readTrainingDataset(request.datasetPath!).then((value) => ({ format: value.validation.format, ok: value.validation.ok, content: value.content }));
        if (!dataset.ok) throw new Error("The dataset has errors; fix them before previewing tokens.");
        if (dataset.format === "preference") throw new Error("The token preview covers chat, completion and text data; preference pairs are tokenized as chosen and rejected pairs.");
        tokenPreviewInFlight = true;
        try {
          return { ok: true, tokenPreview: await previewTokens(tokenPreviewDeps, python, { modelPath: model.path, rows: dataset.content, request }) };
        } finally {
          tokenPreviewInFlight = false;
        }
      }
      case "startTraining": {
        power.assertAllowed();
        refuseWhenBusy();
        await trainingPython();
        const model = await trainableModel(request.model);
        await licenceGate(model, "Creating a derived model");
        const dataset = await readPreparedOrLegacyTrainingInput(preparation, request);
        if (request.syntheticExportId !== undefined || request.syntheticExportManifestSHA256 !== undefined) {
          if (!request.syntheticExportId || !request.syntheticExportManifestSHA256 || !request.datasetPath || request.preparedDatasetId) {
            throw new Error("Synthetic provenance must bind its exact JSONL export and manifest.");
          }
          await syntheticRecipeStore.verifyExport({
            id: request.syntheticExportId,
            jsonlPath: request.datasetPath,
            jsonlSHA256: dataset.sha256,
            manifestSHA256: request.syntheticExportManifestSHA256,
          });
        }
        if (request.hyperparameters.method === "grpo" && dataset.format !== "completions") throw new Error("GRPO requires completion data, where each completion is the exact-answer reward target.");
        // Row 1431 admission: prepared completion data, recorded provenance and a known base license.
        let decisionTraining: DecisionAdapterReceipt | undefined;
        if (request.hyperparameters.method === "decision") {
          if (dataset.format !== "completions") throw new Error("Decision training requires completion data, where each completion is the correct candidate letter.");
          if (!request.decisionProvenance || !dataset.preparedManifestSHA256 || !dataset.protectedTestSHA256) {
            throw new Error("Decision training needs a reviewed prepared dataset and its label provenance declaration.");
          }
          if (!hasKnownLicense(model.license)) throw new Error(`${model.name} has no known license record; decision training records the base model's license with the adapter.`);
          decisionTraining = {
            objective: DECISION_OBJECTIVE,
            promptRevision: DECISION_PROMPT_REVISION,
            brierCoefficient: request.hyperparameters.decisionBrierCoefficient,
            baseModelLicense: model.license!,
            preparedManifestSHA256: dataset.preparedManifestSHA256,
            protectedTestSHA256: dataset.protectedTestSHA256,
            provenance: request.decisionProvenance,
          };
        }
        const shape = await readTrainingModelShape(model.path);
        const admission = admitTrainingMode(request.hyperparameters, shape);
        if (!admission.ok) throw new Error(admission.message);
        const gemma4Gate = await resolveGemma4WorkerRecipe({
          modelPath: model.path,
          baseModel: model.id,
          hyperparameters: request.hyperparameters,
        });
        if (!gemma4Gate.ok) throw new Error(`${gemma4Gate.code}: ${gemma4Gate.reason}`);
        // Row 1614: a retrain plan's candidate run takes the plan's bound job id and must train on
        // exactly the refreshed dataset the plan names.
        let plannedJobId: string | undefined;
        if (request.retrainPlanId) {
          const plan = ((await lifecycleStore.view()).retrainPlans ?? []).find((item) => item.id === request.retrainPlanId);
          if (!plan) throw new Error("No recorded retrain plan has this id.");
          if (plan.trainer !== "local-fine-tune") throw new Error(`This retrain plan names ${plan.trainer}; run it through that trainer's own flow.`);
          if (plan.candidateArtifactId !== plan.candidateJobId || !/^[a-z0-9][a-z0-9-]{0,63}$/u.test(plan.candidateJobId)) {
            throw new Error("A local retrain plan's candidate adapter id must equal its job id and be a valid adapter id.");
          }
          if (model.id !== plan.lineId) throw new Error("The retrain plan's line is another base model.");
          if (dataset.sha256 !== plan.datasetSHA256) throw new Error("The chosen dataset is not the refreshed dataset the retrain plan names (SHA-256 differs).");
          if (store.get(plan.candidateJobId) || (await adapters()).some((item) => item.record.id === plan.candidateJobId)) {
            throw new Error("The retrain plan's candidate run already exists.");
          }
          plannedJobId = plan.candidateJobId;
        }
        const estimated = shape ? estimateTrainingMemory(shape, request.hyperparameters, options.totalMemoryBytes).requiredBytes : undefined;
        const job = newJob("train", request.name, {
          ...(plannedJobId ? { id: plannedJobId } : {}),
          ...(estimated !== undefined ? { estimatedMemoryBytes: Math.round(estimated) } : {}),
          // Row 2808: the job keeps the estimate plan it started from (canonical shape), so the run
          // comparison and the next plan's calibration read what was predicted for this dataset.
          ...(shape ? { plan: await planFor(shape, request.hyperparameters, request.meanExampleTokens) } : {}),
          baseModel: model.id,
          datasetName: dataset.name,
          datasetSHA256: dataset.sha256,
          hyperparameters: request.hyperparameters,
          ...(decisionTraining ? { decisionTraining } : {}),
          iterations: request.hyperparameters.iterations,
        });
        const withAdapter = { ...job, adapterId: job.id };
        store.put(withAdapter);
        const split = await writeTrainingInputOrCleanup(dataset, join(jobDirectory(job.id), "data"), () => store.remove(job.id));
        const stagedReplay = "replayFile" in split && typeof split.replayFile === "string" ? split.replayFile : undefined;
        if (request.hyperparameters.pretrain && stagedReplay) {
          // The job keeps its own copy of the replay text; the worker and any resume read that copy.
          store.put({ ...withAdapter, hyperparameters: { ...request.hyperparameters, pretrain: { ...request.hyperparameters.pretrain, replayFile: stagedReplay } } });
        }
        if (!request.hyperparameters.pretrain && split.train < request.hyperparameters.batchSize) {
          store.remove(job.id);
          throw new Error(`The dataset has ${split.train} training examples; a batch needs ${request.hyperparameters.batchSize}.`);
        }
        await lineage.saveRecipe(job, { model: request.model, ...(request.datasetPath ? { datasetPath: request.datasetPath } : {}), ...(request.preparedDatasetId ? { preparedDatasetId: request.preparedDatasetId } : {}), name: request.name, hyperparameters: request.hyperparameters }, dataset.sha256).catch((error: unknown) => options.logger.warn(`Recipe not saved for ${job.id}: ${error instanceof Error ? error.message : String(error)}`));
        // Row 2809: a background job that cannot run right now waits as a paused job the power policy resumes.
        if (request.background) power.markBackground(job.id);
        const hold = request.background ? power.backgroundHold() : [];
        if (hold.length > 0) power.deferBackground(job.id, hold);
        else void runner.runTraining(job.id, { modelPath: model.path });
        return { ok: true, jobId: job.id, state: await state() };
      }
      case "pause":
        power.unclaim(request.jobId);
        runner.pause(request.jobId);
        return { ok: true, state: await state() };
      case "stop":
        power.unclaim(request.jobId);
        await runner.stop(request.jobId);
        return { ok: true, state: await state() };
      case "resume": {
        power.assertAllowed();
        power.unclaim(request.jobId);
        // Row 2809: an explicit Resume is "run now": the job stops yielding to the user instead of being re-paused.
        power.forgetBackground(request.jobId);
        const job = store.get(request.jobId);
        if (job?.kind === "vlm" && job.baseModel) {
          // Vision-language jobs have no checkpoints: Resume reruns the saved request from iteration 0.
          refuseWhenBusy();
          await visionLanguagePython();
          const model = await chatModel(job.baseModel);
          const raw: unknown = JSON.parse(await readFile(join(jobDirectory(job.id), "vlm-request.json"), "utf8"));
          if (typeof raw === "object" && raw !== null && (raw as { method?: unknown }).method === "grpo") {
            const { method: _method, ...rest } = raw as Record<string, unknown>;
            const grpoSaved = vlmGrpoTrainingJobSchema.omit({ modelPath: true, adapterDirectory: true }).parse(rest);
            const grpoPreflight = await preflightVisionLanguageGrpo(model.path, grpoSaved.datasetDirectory, grpoSaved.hyperparameters, grpoSaved.rewardScript);
            if (!grpoPreflight.admitted) throw new Error(describeVisionLanguageRejections(grpoPreflight));
            const restartedGrpo = runner.apply(job.id, { type: "command", command: "resume" });
            if (restartedGrpo?.state !== "queued") throw new Error("This job cannot be resumed.");
            void runner.runVisionLanguage(job.id, { modelPath: model.path, method: "grpo", request: grpoSaved });
            return { ok: true, state: await state() };
          }
          const saved = vlmTrainingJobSchema.omit({ modelPath: true, adapterDirectory: true }).parse(raw);
          const preflight = await preflightVisionLanguage(model.path, saved.datasetDirectory, saved.hyperparameters);
          if (!preflight.admitted) throw new Error(describeVisionLanguageRejections(preflight));
          const restarted = runner.apply(job.id, { type: "command", command: "resume" });
          if (restarted?.state !== "queued") throw new Error("This job cannot be resumed.");
          void runner.runVisionLanguage(job.id, { modelPath: model.path, request: saved });
          return { ok: true, state: await state() };
        }
        if (job?.kind === "mtp" && job.baseModel) {
          refuseWhenBusy();
          await trainingPython();
          const model = await chatModel(job.baseModel);
          const problem = await mtpCheckpointProblem(model.path);
          if (problem) throw new Error(problem);
          const restarted = runner.apply(job.id, { type: "command", command: "resume" });
          if (restarted?.state !== "queued") throw new Error("This job cannot be resumed.");
          void runner.runMtp(job.id, { modelPath: model.path, onMtpCompleted: recordMtp });
          return { ok: true, state: await state() };
        }
        if (!job || job.kind !== "train" || !job.baseModel) throw new Error("Only fine-tuning jobs can be resumed.");
        refuseWhenBusy();
        const model = await trainableModel(job.baseModel);
        // The saved settings are checked against the model as it is now: it may have been replaced.
        if (job.hyperparameters) {
          const admission = admitTrainingMode(job.hyperparameters, await readTrainingModelShape(model.path));
          if (!admission.ok) throw new Error(`This job's saved settings are no longer valid for ${job.baseModel}: ${admission.message}`);
        }
        const resumed = runner.apply(job.id, { type: "command", command: "resume" });
        if (resumed?.state !== "queued") throw new Error("This job cannot be resumed.");
        void runner.runTraining(job.id, { modelPath: model.path, userResumed: true });
        return { ok: true, state: await state() };
      }
      case "removeJob": {
        const job = store.get(request.jobId);
        if (job && isTrainingJobActive(job)) throw new Error("Stop the job before removing it.");
        store.remove(request.jobId);
        await rm(jobDirectory(request.jobId), { recursive: true, force: true });
        // An unfinished fine-tune's partial adapter goes with it; a finished adapter stays in the library.
        if ((job?.kind === "train" || job?.kind === "vlm" || job?.kind === "mtp") && job.state !== "completed" && job.adapterId) {
          await rm(adapterDirectory(job.adapterId), { recursive: true, force: true });
        }
        return { ok: true, state: await state() };
      }
      case "deleteAdapter": {
        const view = await readAdapter(request.adapterId);
        if (store.list().some((job) => isTrainingJobActive(job) && job.adapterId === request.adapterId)) {
          throw new Error("A job is using this adapter.");
        }
        await rm(view.path, { recursive: true, force: true });
        return { ok: true, state: await state() };
      }
      case "inspectExternalAdapter": {
        const adapterInspection = await inspectExternalAdapter(request.path);
        return { ok: true, adapterInspection };
      }
      case "importExternalAdapter": {
        const importedAdapter = await importExternalAdapter({
          sourcePath: request.path,
          adaptersRoot,
          ...(request.name ? { name: request.name } : {}),
          ...(request.baseModel ? { baseModel: request.baseModel } : {}),
          ...(request.sourceKind ? { sourceKind: request.sourceKind } : {}),
          now,
        });
        return { ok: true, importedAdapter, state: await state() };
      }
      case "fuse": {
        refuseWhenBusy();
        const view = await readAdapter(request.adapterId);
        const baseModelId = request.baseModel ?? view.record.baseModel;
        const base = await chatModel(baseModelId);
        const baseQuantized = base.format === "mlx" && (await isQuantizedModelFolder(base.path));
        const currentAddon = await addon();
        const pythonAvailable = Boolean(currentAddon.python && !currentAddon.problem && currentAddon.assessment?.training.ok);
        const decision = selectFuseExecutionMode({
          adapter: view.record,
          baseModelFormat: base.format,
          baseModelQuantized: baseQuantized,
          ...(request.fuseMode ? { requestedMode: request.fuseMode } : {}),
          engineAvailable: options.engineExecutable !== null,
          pythonAvailable,
        });
        if (decision.mode === "refused") {
          if (decision.needsPython) await trainingPython();
          throw new Error(decision.reason);
        }
        if (decision.mode === "python") {
          const python = await trainingPython();
          await assertTrainableArchitecture(base, (await addon()).assessment);
          await licenceGate(base, "Fusing");
          const output = join(await options.modelsDirectory(), modelFolderName(request.name));
          if (await stat(output).then(() => true, () => false)) throw new Error(`${output} already exists; choose another name.`);
          const assessed = (await addon()).assessment;
          const licenseCheck = licenseGate([base], "create", request.acknowledgeLicenses);
          const refused = await licenseRefusal(licenseCheck);
          if (refused) return refused;
          const job = newJob("fuse", request.name, { adapterId: view.record.id, baseModel: base.id });
          startStepJob(job, () =>
            runFuseJob(exportContext, job, python, {
              licenseCheck,
              modelPath: base.path,
              adapterDirectory: view.path,
              outputDirectory: output,
              base,
              adapterId: view.record.id,
              // The adapter's own training job keeps its private held-out split until that job is removed.
              evaluation: {
                adapter: view.record,
                trainingDataDirectory: join(jobDirectory(view.record.id), "data"),
                ...(assessed ? { assessment: assessed } : {}),
              },
            }),
          );
          return withLicense({ ok: true, jobId: job.id, state: await state() }, licenseCheck);
        }
        // Native Apple Silicon 4-bit MLX fold via bundled `orvlet-engine lora-merge` (zero Python required).
        await licenceGate(base, "Fusing");
        const output = join(await options.modelsDirectory(), modelFolderName(request.name));
        if (await stat(output).then(() => true, () => false)) throw new Error(`${output} already exists; choose another name.`);
        const licenseCheck = licenseGate([base], "create", request.acknowledgeLicenses);
        const refused = await licenseRefusal(licenseCheck);
        if (refused) return refused;
        const job = newJob("fuse", request.name, { adapterId: view.record.id, baseModel: base.id });
        startStepJob(job, () =>
          runNativeLoraMergeJob(exportContext, job, {
            licenseCheck,
            modelPath: base.path,
            adapterDirectory: view.path,
            outputDirectory: output,
            base,
            adapterId: view.record.id,
            adapter: view.record,
            ...(request.calibrationPath ? { calibrationPath: request.calibrationPath } : {}),
          }),
        );
        return withLicense({ ok: true, jobId: job.id, state: await state() }, licenseCheck);
      }
      case "gatherCalibrationTraces": {
        const outputPath = join(trainingRoot, "calibration", `gather-${now()}`, "traces.jsonl");
        return {
          ok: true,
          calibrationTraces: await gatherProjectTraces({
            workspacePath: request.workspacePath,
            dataRoot: options.dataRoot,
            outputPath,
            ...(request.sourceDirectory ? { sourceDirectory: request.sourceDirectory } : {}),
          }),
        };
      }
      case "measureGgufCalibration": {
        refuseWhenBusy();
        if (!options.engineExecutable) throw new Error("This build does not include the Orvlet Engine, which measures GGUF calibration.");
        if (calibrationMeasurementInFlight) throw new Error("A calibration measurement is still running.");
        const model = (await options.models()).find((item) => item.id === request.model);
        if (!model || model.format !== "gguf" || model.kind !== "chat") throw new Error("Calibration measurement needs a GGUF chat model from the Library.");
        calibrationMeasurementInFlight = true;
        try {
          return {
            ok: true,
            ggufCalibration: await measureGgufCalibration(calibrationDeps(options.engineExecutable, join(trainingRoot, "calibration"), now), {
              modelId: model.id,
              modelPath: model.path,
              calibration: request.calibration,
              presets: request.presets,
              ...(request.rank !== undefined ? { rank: request.rank } : {}),
              ...(request.budgetPercent !== undefined ? { budgetPercent: request.budgetPercent } : {}),
              ...(request.overrides ? { overrides: request.overrides } : {}),
              ...(request.context !== undefined ? { context: request.context } : {}),
            }),
          };
        } finally {
          calibrationMeasurementInFlight = false;
        }
      }
      case "exportGguf": {
        refuseWhenBusy();
        const folder = modelFolderName(request.name);
        const outputFile = join(await options.modelsDirectory(), folder, `${folder}-${request.quantization}.gguf`);
        if (await stat(outputFile).then(() => true, () => false)) throw new Error(`${outputFile} already exists; choose another name.`);
        if (request.adapterId) {
          const python = await trainingPython("ggufConversion");
          const view = await readAdapter(request.adapterId);
          const base = await trainableModel(view.record.baseModel);
          await licenceGate(base, "Exporting GGUF");
          const assessed = (await addon()).assessment;
          const licenseCheck = licenseGate([base], "export", undefined);
          const refused = await licenseRefusal(licenseCheck);
          if (refused) return refused;
          const job = newJob("gguf", request.name, { adapterId: view.record.id, baseModel: base.id, quantization: request.quantization });
          startStepJob(job, () =>
            runGgufJob(exportContext, job, python, {
              quantization: request.quantization,
              outputFile,
              ...(request.calibration ? { calibration: request.calibration } : {}),
              ...(request.tensorTypes ? { tensorTypes: request.tensorTypes } : {}),
              fuseFrom: { modelPath: base.path, adapterDirectory: view.path },
              // The adapter's own training job keeps its private held-out split until that job is removed.
              evaluation: {
                adapter: view.record,
                trainingDataDirectory: join(jobDirectory(view.record.id), "data"),
                baseModelId: base.id,
                ...(assessed ? { assessment: assessed } : {}),
              },
            }),
          );
          return withLicense({ ok: true, jobId: job.id, state: await state() }, licenseCheck);
        }
        if (!request.model) throw new Error("Choose an adapter or a GGUF model to export.");
        const model = (await options.models()).find((item) => item.id === request.model);
        if (model && model.kind === "chat" && isPrunableFormat(model.format)) {
          // Export of an unquantized Library model (for example a pruned one) with llama.cpp's converter.
          const python = await trainingPython("ggufConversion");
          if (await isQuantizedModelFolder(model.path)) throw new Error("GGUF export of a model needs an unquantized safetensors model; this folder is quantized.");
          const licenseCheck = licenseGate([model], "export", undefined);
          const refused = await licenseRefusal(licenseCheck);
          if (refused) return refused;
          const job = newJob("gguf", request.name, { baseModel: model.id, quantization: request.quantization });
          startStepJob(job, () =>
            runGgufJob(exportContext, job, python, {
              quantization: request.quantization,
              outputFile,
              ...(request.calibration ? { calibration: request.calibration } : {}),
              ...(request.tensorTypes ? { tensorTypes: request.tensorTypes } : {}),
              convertFrom: { modelPath: model.path },
            }),
          );
          return { ok: true, jobId: job.id, state: await state() };
        }
        if (!model || model.format !== "gguf") throw new Error("Quantize-only needs a GGUF model from the Library.");
        const licenseCheck = licenseGate([model], "export", undefined);
        const refused = await licenseRefusal(licenseCheck);
        if (refused) return refused;
        const job = newJob("quantize", request.name, { baseModel: model.id, quantization: request.quantization });
        startStepJob(job, () =>
          runGgufJob(exportContext, job, undefined, {
            quantization: request.quantization,
            outputFile,
            ...(request.calibration ? { calibration: request.calibration } : {}),
            ...(request.tensorTypes ? { tensorTypes: request.tensorTypes } : {}),
            gguf: model.path,
          }),
        );
        return { ok: true, jobId: job.id, state: await state() };
      }
      case "quantizeMlx": {
        refuseWhenBusy();
        const model = (await options.models()).find((item) => item.id === request.model);
        if (!model || model.format !== "mlx" || model.kind !== "chat") throw new Error("MLX quantize needs an MLX chat model from the Library.");
        const output = join(await options.modelsDirectory(), modelFolderName(request.name));
        if (await stat(output).then(() => true, () => false)) throw new Error(`${output} already exists; choose another name.`);
        const quantization = mlxQuantizeOptions(request);
        const licenseCheck = licenseGate([model], "create", request.acknowledgeLicenses);
        const refused = await licenseRefusal(licenseCheck);
        if (refused) return refused;
        const job = newJob("quantize", request.name, { baseModel: model.id, bits: quantization.bits, groupSize: quantization.groupSize });
        startStepJob(job, () => runMlxQuantizeJob(exportContext, job, { base: model, outputDirectory: output, ...quantization, licenseCheck }));
        return withLicense({ ok: true, jobId: job.id, state: await state() }, licenseCheck);
      }
      case "quantizeMlxRecipe": {
        refuseWhenBusy();
        const model = request.model ? (await options.models()).find((item) => item.id === request.model) : undefined;
        if (request.model && (!model || !["mlx", "safetensors"].includes(model.format) || model.kind !== "chat")) {
          throw new Error("Recipe quantization needs an unquantized MLX or safetensors chat model from the Library.");
        }
        const recipe = await stat(request.recipePath).catch(() => undefined);
        if (!recipe?.isFile()) throw new Error("Choose a recipe JSON file.");
        const output = join(await options.modelsDirectory(), modelFolderName(request.name));
        if (await stat(output).then(() => true, () => false)) throw new Error(`${output} already exists; choose another name.`);
        // A pinned Hugging Face source has no Library licence record, so the check warns that it is unknown.
        const licenseCheck = licenseGate([model ?? { id: `${request.repository}@${request.revision}` }], "create", request.acknowledgeLicenses);
        const refused = await licenseRefusal(licenseCheck);
        if (refused) return refused;
        const job = newJob("quantize", request.name, { baseModel: model?.id ?? `${request.repository}@${request.revision}` });
        startStepJob(job, () => runMlxRecipeQuantizeJob(exportContext, job, {
          base: model, repository: request.repository, revision: request.revision, outputDirectory: output,
          recipePath: request.recipePath, imatrixPath: request.imatrixPath, freeDiskFloorGb: request.freeDiskFloorGb, licenseCheck,
        }));
        return withLicense({ ok: true, jobId: job.id, state: await state() }, licenseCheck);
      }
      case "convertGgufToMlx": {
        refuseWhenBusy();
        const model = (await options.models()).find((item) => item.id === request.model);
        if (!model || model.format !== "gguf" || model.kind !== "chat") throw new Error("GGUF to MLX conversion needs a GGUF chat model from the Library.");
        const output = join(await options.modelsDirectory(), modelFolderName(request.name));
        if (await stat(output).then(() => true, () => false)) throw new Error(`${output} already exists; choose another name.`);
        const bits = request.bits ?? 4;
        const licenseCheck = licenseGate([model], "create", request.acknowledgeLicenses);
        const refused = await licenseRefusal(licenseCheck);
        if (refused) return refused;
        const job = newJob("quantize", request.name, { baseModel: model.id, bits, groupSize: 64 });
        startStepJob(job, () => runGgufToMlxJob(exportContext, job, { base: model, outputDirectory: output, bits, licenseCheck }));
        return withLicense({ ok: true, jobId: job.id, state: await state() }, licenseCheck);
      }
      case "palettizeCoreml": {
        refuseWhenBusy();
        const python = await trainingPython("coremlPalettization");
        const model = (await options.models()).find((item) => item.id === request.model);
        if (!model || model.kind !== "embedding" || model.format !== "safetensors") {
          throw new Error("Core ML palettization needs a safetensors sentence-embedding model from the Library.");
        }
        const text = await stat(request.textPath).catch(() => undefined);
        if (!text?.isFile()) throw new Error("Choose a text file with one sentence per line.");
        const output = join(await options.modelsDirectory(), modelFolderName(request.name));
        if (await stat(output).then(() => true, () => false)) throw new Error(`${output} already exists; choose another name.`);
        const licenseCheck = licenseGate([model], "create", undefined);
        const refused = await licenseRefusal(licenseCheck);
        if (refused) return refused;
        const job = newJob("palettize", request.name, {
          baseModel: model.id,
          palettizeMode: request.mode,
          palettizeGroupSize: request.groupSize,
          bits: request.bits,
        });
        startStepJob(job, () =>
          runCoremlPalettizeJob(exportContext, job, python, {
            base: model,
            outputDirectory: output,
            mode: request.mode,
            bits: request.bits,
            groupSize: request.groupSize,
            textPath: request.textPath,
            licenseCheck,
            ...(request.steps !== undefined ? { steps: request.steps } : {}),
          }),
        );
        return withLicense({ ok: true, jobId: job.id, state: await state() }, licenseCheck);
      }
      case "modelLineage": {
        const model = (await options.models()).find((item) => item.id === request.model);
        if (!model) throw new Error(`${request.model} is not in the Model library.`);
        return { ok: true, modelLineage: await describeModelLineage(model) };
      }
      case "verifyLineageReplay": {
        const models = await options.models();
        const original = models.find((item) => item.id === request.model);
        const replayed = models.find((item) => item.id === request.replayModel);
        if (!original || !replayed) throw new Error("Both the original and the replayed model must be in the Model library.");
        return { ok: true, lineageReplay: await verifyLineageReplay(original, request.nodeId, replayed) };
      }
      case "replayLineageStep": {
        const original = (await options.models()).find((item) => item.id === request.model);
        if (!original) throw new Error(`${request.model} is not in the Model library.`);
        const lineage = await readModelLineage(original.format === "gguf" ? join(original.path, "..") : original.path);
        if (!lineage) throw new Error(`${original.name} has no recorded lineage to replay.`);
        const plan = lineageReplayPlan(lineage, request.nodeId);
        if (!plan.replayable || !plan.request) return { ok: false, error: plan.reason ?? "This step cannot be replayed." };
        const node = lineage.nodes.find((item) => item.id === request.nodeId)!;
        const replay: Record<string, unknown> = { ...plan.request, name: request.name, ...(request.acknowledgeLicenses ? { acknowledgeLicenses: request.acknowledgeLicenses } : {}) };
        if (plan.needs.includes("recipePath")) {
          if (!request.recipePath) return { ok: false, error: "Choose the recipe file again; it is checked against the recorded digest before anything runs." };
          const digest = createHash("sha256").update(await readFile(request.recipePath)).digest("hex");
          if (digest !== node.recipe.recipeSha256) return { ok: false, error: "That recipe file is not the one this step recorded (the SHA-256 differs)." };
          replay.recipePath = request.recipePath;
        }
        if (plan.needs.includes("datasetPath")) {
          if (!request.datasetPath) return { ok: false, error: "Choose the training data file again; it is checked against the recorded digest before anything runs." };
          const data = lineage.dataSources[0];
          const digest = createHash("sha256").update(await readFile(request.datasetPath)).digest("hex");
          if (!data || digest !== data.sha256) return { ok: false, error: "That data file is not the one this step recorded (the SHA-256 differs)." };
          replay.datasetPath = request.datasetPath;
        }
        const next = trainingRequestSchema.safeParse(replay);
        if (!next.success) return { ok: false, error: "The recorded recipe no longer forms a valid request." };
        return answer(next.data as NonPreparationTrainingRequest, callerId, callerSignal);
      }
      case "trainDiffusionAdapter": {
        refuseWhenBusy();
        const job = newJob("diffusion", request.name, { baseModel: basename(request.modelPath), datasetName: basename(request.datasetPath) });
        startStepJob(job, () => runDiffusionAdapterJob(exportContext, job, request));
        return { ok: true, jobId: job.id, state: await state() };
      }
      case "pruneModel": {
        refuseWhenBusy();
        const python = await trainingPython();
        const model = (await options.models()).find((item) => item.id === request.model);
        if (!model || !isPrunableFormat(model.format) || model.kind !== "chat") throw new Error("Structured pruning needs a safetensors or MLX chat model from the Library (quantized MLX sources only for expert pruning).");
        const output = join(await options.modelsDirectory(), modelFolderName(request.name));
        if (await stat(output).then(() => true, () => false)) throw new Error(`${output} already exists; choose another name.`);
        const recovered = request.recoveredModel ? (await options.models()).find((item) => item.id === request.recoveredModel) : undefined;
        if (request.recoveredModel && !recovered) throw new Error("The recovered model is not in the Library.");
        const licenseCheck = licenseGate(recovered ? [model, recovered] : [model], "create", request.acknowledgeLicenses);
        const refused = await licenseRefusal(licenseCheck);
        if (refused) return refused;
        const job = newJob("prune", request.name, { baseModel: model.id });
        startStepJob(job, () => runPruneJob(exportContext, job, python, { base: model, outputDirectory: output, request, licenseCheck, ...(recovered ? { recovered } : {}) }));
        return withLicense({ ok: true, jobId: job.id, state: await state() }, licenseCheck);
      }
      case "trainDrafter": {
        // Row 1690 (specs/orvlet-engine-eagle4-speculation-rows-1688-1690.md, "Model Lab job").
        refuseWhenBusy();
        const python = await trainingPython();
        const target = (await options.models()).find((item) => item.id === request.model);
        if (!target) throw new Error("The target model is not in the Library.");
        const problem = await shortlistDrafterTargetProblem(target);
        if (problem) throw new Error(problem);
        const output = join(await options.modelsDirectory(), modelFolderName(request.name));
        if (await stat(output).then(() => true, () => false)) throw new Error(`${output} already exists; choose another name.`);
        const job = newJob("drafter", request.name, { baseModel: target.id, datasetName: basename(request.datasetPath) });
        startStepJob(job, () => runShortlistDrafterJob(exportContext, job, python, { target, outputDirectory: output, request }));
        return { ok: true, jobId: job.id, state: await state() };
      }
      case "loadTemporalClipManifest":
        return { ok: true, temporalManifest: await temporalAdapters.loadManifest(request.path) };
      case "reviewTemporalAdapterPlan":
        return { ok: true, temporalAdmission: await temporalAdapters.review(request.plan) };
      case "qualifyTemporalAdapterRoute": {
        refuseWhenBusy();
        const outcome = await temporalAdapters.qualify(request.plan, callerSignal ?? new AbortController().signal);
        return { ok: true, temporalAdmission: outcome.admission, ...(outcome.record ? { temporalQualification: outcome.record } : {}) };
      }
      case "startPretraining": {
        power.assertAllowed();
        refuseWhenBusy();
        const python = await trainingPython();
        await assertPretrainingInputs(request.experiment);
        // An external selection is admitted (or refused) before a job exists or a byte is read for upload.
        let external: ExternalAdmission | undefined;
        let runnerRecord: RunnerRunRecord | undefined;
        if (request.experiment.route.kind === "external") external = await admitExternalRoute(request.experiment, options.externalPretrainingProviders ?? []);
        if (request.experiment.route.kind === "runner") {
          const admitted = await admitRunnerPretrainingRoute(request.experiment, { host: runnerHost, workerDirectory: dirname(options.workerScript) });
          external = admitted.admission;
          runnerRecord = admitted.record;
        }
        const job = newJob("pretrain", request.experiment.name, {
          datasetName: request.experiment.corpus.mode === "auto" ? request.experiment.corpus.path : request.experiment.corpus.trainPath,
        });
        startStepJob(job, () =>
          runPretrainingJob(exportContext, job, python, {
            experimentDirectory: join(pretrainingDirectory, job.id),
            request: request.experiment,
            ...(external ? { external } : {}),
            ...(runnerRecord ? { runner: runnerRecord } : {}),
            ...(options.externalStopGraceMs !== undefined ? { stopGraceMs: options.externalStopGraceMs } : {}),
          }),
        );
        return { ok: true, jobId: job.id, state: await state() };
      }
      case "planPretrainingUpload": {
        // Read-only: hashes the files an external run would send and asks for a quote; no job, no upload.
        await assertPretrainingInputs(request.experiment);
        if (request.providerId.startsWith(RUNNER_PROVIDER_PREFIX)) return { ok: true, uploadPlan: await planRunnerPretrainingUpload(request.experiment, runnerHost, request.providerId) };
        return { ok: true, uploadPlan: await planExternalRoute(request.experiment, options.externalPretrainingProviders ?? [], request.providerId) };
      }
      case "verifyPretraining": {
        refuseWhenBusy();
        const python = await trainingPython();
        const view = (await listPretrainingExperiments(pretrainingDirectory)).find((item) => item.id === request.experimentId);
        if (!view) throw new Error("No experiment with that name exists.");
        if (view.report.status !== "completed") throw new Error("A rejected experiment has nothing to verify.");
        const job = newJob("pretrain", `Verify ${view.report.name}`.slice(0, 120));
        startStepJob(job, () => runPretrainingVerification(exportContext, job, python, view.path));
        return { ok: true, jobId: job.id, state: await state() };
      }
      case "removePretraining": {
        refuseWhenBusy();
        await removePretrainingExperiment(pretrainingDirectory, request.experimentId);
        return { ok: true, state: await state() };
      }
      case "startDistillation": {
        // Rows 1553 (logit) and 1554 (on-policy): both models are the user's explicit Library selections.
        power.assertAllowed();
        refuseWhenBusy();
        const python = await trainingPython();
        const student = await trainableModel(request.studentModel);
        await assertDistillationCompletionsFiles([request.trainPath, request.heldOutPath]);
        // Row 1554: an external teacher route is verified (declared revision, runner identity) before a job exists.
        const teacher = request.teacherRoute
          ? { kind: "endpoint-teacher" as const, endpoint: await prepareTeacherRoute(request.teacherRoute, { host: runnerHost, workerDirectory: dirname(options.workerScript) }) }
          : await chatModel(request.teacherModel ?? "");
        if (!isEndpointTeacher(teacher) && teacher.id === student.id) throw new Error("Choose a teacher and a student that are different models.");
        const job = newJob("distill", request.name, { baseModel: student.id, datasetName: basename(request.trainPath), iterations: request.training.iterations });
        startStepJob(job, () =>
          runDistillationJob(exportContext, job, python, {
            experimentDirectory: join(distillationDirectories.experiments, job.id),
            teacher,
            student,
            objective: request.objective,
            trainPath: request.trainPath,
            heldOutPath: request.heldOutPath,
            training: request.training,
          }),
        );
        return { ok: true, jobId: job.id, state: await state() };
      }
      case "generateDistillationCurriculum": {
        // Row 1552, step 1: the selected teacher answers the prompts; nothing trains until the user reviews.
        power.assertAllowed();
        refuseWhenBusy();
        const python = await trainingPython();
        const teacher = await chatModel(request.teacherModel);
        await assertDistillationFiles([request.promptsPath]);
        const job = newJob("distill", request.name, { baseModel: teacher.id, datasetName: basename(request.promptsPath) });
        startStepJob(job, () =>
          runCurriculumJob(exportContext, job, python, {
            curriculumDirectory: join(distillationDirectories.curricula, job.id),
            teacher,
            promptsPath: request.promptsPath,
            generation: request.generation,
          }),
        );
        return { ok: true, jobId: job.id, state: await state() };
      }
      case "reviewDistillationCurriculum": {
        await reviewCurriculum(distillationDirectories.curricula, request, now);
        return { ok: true, state: await state() };
      }
      case "startSequenceDistillation": {
        // Row 1552, step 3: only a fully reviewed curriculum trains, and only its accepted answers.
        power.assertAllowed();
        refuseWhenBusy();
        const python = await trainingPython();
        const student = await trainableModel(request.studentModel);
        await assertDistillationCompletionsFiles([request.heldOutPath]);
        const curricula = await listCurricula(distillationDirectories.curricula);
        const selected = curricula.find((item) => item.id === request.curriculumId);
        if (!selected) throw new Error("No curriculum with that name exists.");
        const teacher = await chatModel(selected.curriculum.teacher.modelId);
        if (teacher.id === student.id) throw new Error("Choose a student that is different from the curriculum's teacher.");
        const job = newJob("distill", request.name, { baseModel: student.id, datasetName: selected.name, iterations: request.training.iterations });
        const trainPath = join(jobDirectory(job.id), "accepted-curriculum.jsonl");
        let binding: Record<string, unknown>;
        try {
          binding = await prepareReviewedCurriculum(distillationDirectories.curricula, request, trainPath);
        } catch (error) {
          store.remove(job.id);
          await rm(jobDirectory(job.id), { recursive: true, force: true });
          throw error;
        }
        startStepJob(job, () =>
          runDistillationJob(exportContext, job, python, {
            experimentDirectory: join(distillationDirectories.experiments, job.id),
            teacher,
            student,
            objective: { kind: "sequence" },
            trainPath,
            heldOutPath: request.heldOutPath,
            training: request.training,
            curriculum: binding,
          }),
        );
        return { ok: true, jobId: job.id, state: await state() };
      }
      case "removeDistillation": {
        refuseWhenBusy();
        await removeDistillation(distillationDirectories.experiments, request.id);
        return { ok: true, state: await state() };
      }
      case "removeDistillationCurriculum": {
        refuseWhenBusy();
        await removeCurriculum(distillationDirectories.curricula, request.id);
        return { ok: true, state: await state() };
      }
      case "startMtpAdapterTraining": {
        // Row 523 (specs/train-mtp-adapters.md, "Train and export product path").
        power.assertAllowed();
        refuseWhenBusy();
        await trainingPython();
        const model = await chatModel(request.model);
        if (model.format !== "mlx") throw new Error(`${model.name} is not an MLX model; MTP adapters train on MLX checkpoints.`);
        const problem = await mtpCheckpointProblem(model.path);
        if (problem) throw new Error(problem);
        const prepared = await preparation.load(request.preparedDatasetId);
        if (prepared.manifest.format !== "chat" && prepared.manifest.format !== "completions") {
          throw new Error("MTP adapter training uses chat or completion data.");
        }
        if (prepared.manifest.splits.train.rows < request.hyperparameters.batchSize) {
          throw new Error(`The prepared training split has ${prepared.manifest.splits.train.rows} examples; a batch needs ${request.hyperparameters.batchSize}.`);
        }
        if ((await listMtpAdapters(adaptersRoot)).some((item) => item.record.name === request.name)) throw new Error("An MTP adapter with this name already exists.");
        const job = newJob("mtp", request.name, {
          baseModel: model.id,
          datasetName: `Prepared ${request.preparedDatasetId}`,
          datasetSHA256: prepared.manifest.manifestSHA256,
          mtpHyperparameters: request.hyperparameters,
          mtpTraining: { preparedManifestSHA256: prepared.manifest.manifestSHA256 },
          iterations: request.hyperparameters.iterations,
        });
        store.put({ ...job, adapterId: job.id });
        // Train and validation only: the protected test split stays in the prepared snapshot.
        const data = join(jobDirectory(job.id), "data");
        try {
          await mkdir(data, { recursive: true, mode: 0o700 });
          for (const split of ["train", "valid"] as const) await writeFile(join(data, `${split}.jsonl`), prepared.contents[split], { flag: "wx", mode: 0o600 });
        } catch (error) {
          store.remove(job.id);
          await rm(jobDirectory(job.id), { recursive: true, force: true });
          throw error;
        }
        void runner.runMtp(job.id, { modelPath: model.path, onMtpCompleted: recordMtp });
        return { ok: true, jobId: job.id, state: await state() };
      }
      case "deleteMtpAdapter": {
        if (store.list().some((job) => isTrainingJobActive(job) && job.adapterId === request.adapterId)) throw new Error("A job is using this adapter.");
        const view = (await listMtpAdapters(adaptersRoot)).find((item) => item.record.id === request.adapterId);
        if (!view) throw new Error("No recorded MTP adapter has this id.");
        await rm(view.path, { recursive: true, force: true });
        return { ok: true, state: await state() };
      }
      case "startVisionLanguageTraining": {
        power.assertAllowed();
        refuseWhenBusy();
        await visionLanguagePython();
        const model = await chatModel(request.model);
        const admission = await preflightVisionLanguage(model.path, request.datasetDirectory, request.hyperparameters);
        if (!admission.admitted) throw new Error(describeVisionLanguageRejections(admission));
        const job = newJob("vlm", request.name, {
          baseModel: model.id,
          datasetName: basename(request.datasetDirectory),
          iterations: request.hyperparameters.iterations,
        });
        store.put({ ...job, adapterId: job.id });
        const saved = { datasetDirectory: request.datasetDirectory, hyperparameters: request.hyperparameters, replayResponses: request.replayResponses ?? VLM_DEFAULT_REPLAY_RESPONSES };
        await mkdir(jobDirectory(job.id), { recursive: true, mode: 0o700 });
        await writeFile(join(jobDirectory(job.id), "vlm-request.json"), JSON.stringify(saved, null, 2), { mode: 0o600 });
        void runner.runVisionLanguage(job.id, { modelPath: model.path, request: saved });
        return { ok: true, jobId: job.id, state: await state() };
      }
      case "startVisionLanguageGrpoTraining": {
        power.assertAllowed();
        refuseWhenBusy();
        await visionLanguagePython();
        const model = await chatModel(request.model);
        const admission = await preflightVisionLanguageGrpo(model.path, request.datasetDirectory, request.hyperparameters, request.rewardScript);
        if (!admission.admitted) throw new Error(describeVisionLanguageRejections(admission));
        const job = newJob("vlm", request.name, {
          baseModel: model.id,
          datasetName: basename(request.datasetDirectory),
          iterations: request.hyperparameters.iterations,
        });
        store.put({ ...job, adapterId: job.id });
        const saved = {
          datasetDirectory: request.datasetDirectory,
          hyperparameters: request.hyperparameters,
          ...(request.rewardScript ? { rewardScript: request.rewardScript } : {}),
        };
        await mkdir(jobDirectory(job.id), { recursive: true, mode: 0o700 });
        await writeFile(join(jobDirectory(job.id), "vlm-request.json"), JSON.stringify({ method: "grpo", ...saved }, null, 2), { mode: 0o600 });
        void runner.runVisionLanguage(job.id, { modelPath: model.path, method: "grpo", request: saved });
        return { ok: true, jobId: job.id, state: await state() };
      }
      case "learnedFactsState": {
        return { ok: true, learnedFacts: await readLearnedFacts(learnedFactsDeps, request.model) };
      }
      case "learnFact":
      case "removeLearnedFact": {
        power.assertAllowed();
        refuseWhenBusy();
        if (learnedFactsInFlight) throw new Error("A learned-facts change is still running.");
        const python = await trainingPython();
        const model = await trainableModel(request.model);
        learnedFactsInFlight = true;
        try {
          const view =
            request.op === "learnFact"
              ? await learnFact(learnedFactsDeps, python, { id: model.id, path: model.path }, request.fact)
              : await removeLearnedFact(learnedFactsDeps, python, { id: model.id, path: model.path }, request.factId);
          return { ok: true, learnedFacts: view, state: await state() };
        } finally {
          learnedFactsInFlight = false;
        }
      }
      case "trainAudioAdapter": {
        refuseWhenBusy();
        if (audioTrainingInFlight) throw new Error("An audio adapter run is still in progress.");
        const python = await trainingPython("audioTraining");
        const outputDirectory = join(trainingRoot, "audio-adapters", `${modelFolderName(request.name)}-${now()}`);
        audioTrainingInFlight = true;
        try {
          const outcome = await runAudioAdapterTraining({
            manifestPath: request.manifestPath,
            routeId: request.routeId,
            modelDirectory: request.modelDirectory,
            python,
            workerPath: join(dirname(options.workerScript), "orvlet_audio_train_v153_row1558.py"),
            outputDir: outputDirectory,
            env: options.env,
            ...(callerSignal ? { signal: callerSignal } : {}),
          });
          return { ok: true, audioTraining: outcome.status === "completed" ? { status: "completed", outputDirectory, provenancePath: outcome.provenancePath, provenance: outcome.provenance } : outcome };
        } finally {
          audioTrainingInFlight = false;
        }
      }
      case "modelFoundry":
        return handleModelFoundryRequest(request);
      default:
        throw new Error("This Train operation is handled by a different owner.");
    }
  }

  let backgroundTimer: ReturnType<typeof setInterval> | undefined;
  let syncBackgroundTimer: () => void = () => {};
  const power = createTrainingPowerPolicy(store, runner, chatModel, options.logger, {
    ...((options.sampleUserIdleSeconds ?? options.sampleIdleSeconds) ? { sampleIdleSeconds: options.sampleUserIdleSeconds ?? options.sampleIdleSeconds } : {}),
    ...(options.powerPollMs ? { pollMs: options.powerPollMs } : {}),
    onWorkChange: () => syncBackgroundTimer(),
  });
  // Row 2809: idle-only background training. The system idle time is read here; the policy only sees a boolean.
  const backgroundStore = new StudioJsonStore(join(trainingRoot, "studio", "background.json"), backgroundRecordSchema);
  let background: BackgroundTrainingSettings = DEFAULT_BACKGROUND_TRAINING;
  const backgroundView = (): BackgroundTrainingView => {
    const idle = options.sampleIdleSeconds?.();
    return { ...background, ...(idle !== undefined ? { idleNow: Math.round(idle) } : {}), userActive: userIsActive(background, idle) };
  };
  syncBackgroundTimer = () => {
    const shouldRun = !disposed && background.idleOnly && power.hasWork();
    if (shouldRun && backgroundTimer === undefined) {
      backgroundTimer = setInterval(() => {
        if (!background.idleOnly || !power.hasWork()) {
          syncBackgroundTimer();
          return;
        }
        power.applyActivity(userIsActive(background, options.sampleIdleSeconds?.()));
      }, 1000);
      backgroundTimer.unref?.();
    } else if (!shouldRun && backgroundTimer !== undefined) {
      clearInterval(backgroundTimer);
      backgroundTimer = undefined;
    }
  };
  const unsubscribeBackgroundTimer = store.subscribe(() => syncBackgroundTimer());
  const backgroundReady = backgroundStore.load().then((records) => {
    if (records[0]) background = records[0].settings;
    syncBackgroundTimer();
  }, (error: unknown) => options.logger.warn(`Background training settings: ${error instanceof Error ? error.message : String(error)}`));
  // Row 2816: the intended use of derived models, checked against the parent's licence when one is created or exported.
  const licenceStore = new StudioJsonStore(join(trainingRoot, "studio", "licence.json"), z.object({ id: z.literal("licence"), use: licenceUseSchema }));
  let licenceUse: LicenceUse = "personal";
  const licenceReady = licenceStore.load().then((records) => { if (records[0]) licenceUse = records[0].use; }, (error: unknown) => options.logger.warn(`Licence setting: ${error instanceof Error ? error.message : String(error)}`));
  const licenceContext = new AsyncLocalStorage<{ verdict?: LicenceVerdict }>();
  const licenceGate = async (parent: OrvletEngineModel, action: string): Promise<void> => {
    await licenceReady;
    const verdict = checkLicence(parent.id, parent.license, licenceUse);
    if (verdict.outcome === "block") throw new LicenceBlockedError(verdict, action);
    const store = licenceContext.getStore();
    if (store && verdict.outcome === "warn") store.verdict = verdict;
  };
  // Row 2817: signed model bundles for a folder or a private registry folder.
  const bundles = new StudioBundles({ root: join(trainingRoot, "studio"), now });
  const TOKENIZER_FILES = new Set(["tokenizer.json", "tokenizer.model", "tokenizer_config.json", "special_tokens_map.json", "vocab.json", "merges.txt", "added_tokens.json", "config.json", "generation_config.json"]);
  const regularFiles = async (folder: string) => (await readdir(folder, { withFileTypes: true })).filter((entry) => entry.isFile() && !entry.name.startsWith(".")).map((entry) => entry.name);
  // Row 2818: standard benchmark results are saved beside the adapter's model card.
  const readOptimizeRuns = async (): Promise<OptimizeRecord[]> => {
    try {
      const parsed = JSON.parse(await readFile(join(trainingRoot, "optimize", "runs.json"), "utf8")) as { records?: unknown[] };
      return (parsed.records ?? []).flatMap((item) => {
        const checked = optimizeRecordSchema.safeParse(item);
        return checked.success ? [checked.data] : [];
      });
    } catch {
      return [];
    }
  };
  const readBenchmarks = async (adapterPath: string): Promise<BenchmarkRecord[]> => {
    try { return benchmarkFileSchema.parse(JSON.parse(await readFile(join(adapterPath, "BENCHMARKS.json"), "utf8"))).records; } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  };
  const readJudgeReports = async (adapterPath: string): Promise<JudgeReport[]> => {
    try { return judgeFileSchema.parse(JSON.parse(await readFile(join(adapterPath, "JUDGE.json"), "utf8"))).reports; } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  };
  const xtokStore = new StudioJsonStore<XtokReport>(join(trainingRoot, "studio", "xtok.json"), xtokReportSchema);
  // Row 2806: direction overlays and their regression results.
  const overlayStore = new StudioJsonStore<OverlayRecord>(join(trainingRoot, "studio", "overlays.json"), overlayRecordSchema);
  const weightsDigest = async (folder: string) => {
    const hash = createHash("sha256");
    for (const name of (await readdir(folder)).filter((file) => file.endsWith(".safetensors")).sort()) hash.update(`${name}:${await sha256File(join(folder, name))};`);
    return hash.digest("hex");
  };
  // Row 2807: elicit-versus-train pre-flights persist with the user's decision.
  const preflightStore = new StudioJsonStore<PreflightRecord>(join(trainingRoot, "studio", "preflights.json"), preflightRecordSchema);
  // Row 2825: routes (experts plus a trained router) persist beside the other Studio records.
  const routeStore = new StudioJsonStore<RouteRecord>(join(trainingRoot, "studio", "routes.json"), routeRecordSchema);
  // Row 2815: recipes saved at start, graph from existing records, replays judged against the originals.
  const lineage = new LineageService({
    root: join(trainingRoot, "studio"),
    jobDirectory,
    now,
    jobs: () => store.list(),
    job: (id) => store.get(id),
    adapters: async () => adapters(),
    evaluations: async () => (await lifecycleStore.view()).evaluationRecords,
    startJob: async (request) => {
      const started = await answer({ op: "startTraining", ...request }, 0);
      if (!started.ok || !started.jobId) throw new Error(started.error ?? "The replay did not start.");
      return started.jobId;
    },
    logger: options.logger,
  });
  // Row 2813: the OpenAI-compatible fine-tuning API; nothing listens until the user turns it on.
  const fineTuneApi = new FineTuneApi({
    root: join(trainingRoot, "studio"),
    now,
    handle: (request) => answer(request as NonPreparationTrainingRequest, 0),
    jobs: () => store.list(),
    models: async () => (await options.models()).filter((model) => model.kind === "chat" && (model.format === "mlx" || model.format === "safetensors")).map((model) => ({ id: model.id, name: model.name })),
    logger: options.logger,
  });
  void fineTuneApi.resume();
  // Row 2812: compatible LoRA jobs trained in one batch.
  const together = new TogetherRunner(join(trainingRoot, "studio", "together.json"));
  const verifiedData = new VerifiedDataBuilder(join(trainingRoot, "studio", "verified-data.json"), join(trainingRoot, "studio", "verified-data"), options.syntheticGenerator ?? { async generate() { throw new Error("Selected-model generation is unavailable in this build."); } }, now);
  const asyncRl = new AsyncRlRunner(join(trainingRoot, "studio", "async-rl.json"));
  const blindPanels = new BlindPanelRunner(join(trainingRoot, "studio", "blind-panels.json"));
  const runEvals = new RunEvals(join(trainingRoot, "studio", "run-evals.json"));
  const studioProjects = new StudioProjects(join(trainingRoot, "studio", "projects.json"), now);
  const familyHealth = new FamilyHealthFeed(join(dirname(trainingRoot), "family-health"));
  // Row 2810: sweeps queue ordinary training jobs through this supervisor, one at a time.
  const sweepRunner = new SweepRunner({
    file: join(trainingRoot, "studio", "sweeps.json"),
    now,
    ...(options.sweepPollMs !== undefined ? { tickMs: options.sweepPollMs } : {}),
    logger: options.logger,
    startJob: async (request) => {
      const started = await answer({ op: "startTraining", ...request }, 0);
      if (!started.ok || !started.jobId) throw new Error(started.error ?? "The sweep run did not start.");
      return started.jobId;
    },
    job: (id) => store.get(id),
    busy: () => {
      try { refuseWhenBusy(); return false; } catch { return true; }
    },
    stopJob: (id) => runner.stop(id),
    deleteAdapter: async (adapterId) => { await answer({ op: "deleteAdapter", adapterId }, 0); },
  });

  return {
    applyPowerPolicy: power.apply,
    applyActivity: power.applyActivity,
    applySavedPowerMode: power.applySavedMode,
    onSystemResume() {
      if (disposed) return;
      if (background.idleOnly && power.hasWork()) {
        power.applyActivity(userIsActive(background, options.sampleIdleSeconds?.()));
      }
      power.onSystemResume();
      syncBackgroundTimer();
      syncGpuTimer();
      sweepRunner.onSystemResume();
      lineage.onSystemResume();
    },
    async handle(raw, callerId = 0, callerSignal) {
      const parsed = trainingRequestSchema.safeParse(raw);
      if (!parsed.success) return { ok: false, error: "Train sent an invalid request." };
      try {
        await store.load();
        await backgroundReady;
        if (background.idleOnly) {
          power.applyActivity(userIsActive(background, options.sampleIdleSeconds?.()));
        }
        const catalogRequest = datasetCatalogRequestSchema.safeParse(parsed.data);
        if (catalogRequest.success) {
          return { ok: true, datasetCatalogResult: await datasetCatalog.handle(catalogRequest.data) };
        }
        const researchRequest = researchLibraryRequestSchema.safeParse(parsed.data);
        if (researchRequest.success) {
          return { ok: true, researchLibraryResult: await researchLibrary.handle(researchRequest.data, callerSignal) };
        }
        return await licenceContext.run({}, async () => {
          const result = await routeDatasetPreparation(preparation, parsed.data, (request) => answer(request, callerId, callerSignal));
          const warned = licenceContext.getStore()?.verdict;
          return warned && result.ok ? { ...result, licence: warned } : result;
        });
      } catch (error) {
        return { ok: false, error: (error instanceof Error ? error.message : String(error)).slice(0, 4000) };
      }
    },
    dispose: async () => {
      disposed = true;
      unsubscribeGpuTimer();
      unsubscribeBackgroundTimer();
      for (const generation of syntheticGenerations.values()) generation.controller.abort(new Error("Orvlet is closing."));
      for (const verification of syntheticVerifications.values()) verification.controller.abort(new Error("Orvlet is closing."));
      distributed.dispose();
      await metalKernels.dispose();
      await externalTraining.dispose();
      runnerTraining.dispose();
      if (externalTransport) await (await externalTransport).disposeAndWait().catch(() => undefined);
      power.dispose();
      sweepRunner.dispose();
      await fineTuneApi.dispose();
      lineage.dispose();
      if (backgroundTimer !== undefined) {
        clearInterval(backgroundTimer);
        backgroundTimer = undefined;
      }
      if (gpuTimer !== undefined) {
        clearInterval(gpuTimer);
        gpuTimer = undefined;
      }
      await datasetCatalog.dispose();
      await runner.dispose();
    },
  };
}
