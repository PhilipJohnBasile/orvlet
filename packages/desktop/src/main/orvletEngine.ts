import { pickOrvletEngineAdditionalLoadFields } from "@orvlet/shared/orvlet-engine-runtime";
import { warmEngineCache } from "./orvletEngineCacheWarm.js";
import { draftEngineReadAhead } from "./orvletEngineDraftReadAhead.js";
import { readModelCardFromFolder } from "./orvletEngineModelCard.js";
import {
  orvletEngineSampledValueSchema,
  orvletEngineTuningHistoryEntrySchema,
  orvletEngineTuningProgressSchema,
  orvletEngineTuningRequestSchema,
  type OrvletEngineTuningRequest,
  type OrvletEngineTuningView,
} from "@orvlet/shared/orvlet-engine-tuning";
import { DEFAULT_TASK_TUNING_BUDGET_MINUTES, TASK_SUITE_CATEGORIES } from "@orvlet/shared/task-tuning";
import type {
  OrvletEngineDraftReceipt,
  OrvletEngineDraftRequest,
  OrvletEngineWarmRequest,
  OrvletEngineWarmReceipt,
} from "@orvlet/shared/orvlet-engine";
import {
  orvletEngineQuantizationMatrixReceiptSchema,
  type OrvletEngineQuantizationMatrixReceipt,
  type OrvletEngineQuantizationMatrixRequest,
} from "@orvlet/shared/orvlet-engine";
/* eslint-disable max-lines -- Wave 8 integration: the engine supervisor keeps start, restart backoff, reattach and every engine request method together so the owner and its generation checks stay in one place. */
import { randomBytes } from "node:crypto";
import {
  orvletEngineFlintCheckpointsSchema,
  type OrvletEngineFlintCheckpoints,
  type OrvletFlintCheckpointsUpdate,
} from "@orvlet/shared/orvlet-engine-flint-checkpoints";
import { createOrvletEngineApiAccess } from "./orvletEngineApi.js";
import type { OrvletEngineApiKey, OrvletEngineApiSnapshot } from "@orvlet/shared/orvlet-engine-api";
import { access, readdir, readFile, rm } from "node:fs/promises";
import { constants } from "node:fs";
import { join } from "node:path";
import {
  type OrvletEngineDownload,
  orvletEngineBandwidthReferenceSchema,
  type OrvletEngineBandwidthReference,
  type OrvletEngineCoreMLArtifactImport,
  orvletEngineDownloadSchema,
  orvletEnginePowerSchema,
  orvletEngineModelSchema,
  type OrvletEnginePower,
  type OrvletEngineActivity,
  type OrvletEngineLoadProgress,
  orvletEngineStatusSchema,
  orvletEngineBufferCacheClearSchema,
  type OrvletEngineBufferCacheClear,
  orvletEngineDraftHeadResetSchema,
  type OrvletEngineDraftHeadReset,
  type OrvletEngineEndpoint,
  type OrvletEngineModel,
  type OrvletEngineOptions,
  type OrvletEngineStatus,
  type OrvletEngineSupervisorState,
  orvletEngineTopologyTuneRequestSchema,
  orvletEngineTopologyTuneReceiptSchema,
  type OrvletEngineTopologyTuneRequest,
  type OrvletEngineTopologyTuneReceipt,
} from "@orvlet/shared/orvlet-engine";
import {
  orvletEngineMonitorSnapshotSchema,
  orvletEngineRequestFlowSchema,
  orvletEngineRequestFlowStatusSchema,
  type OrvletEngineMonitorSnapshot,
  type OrvletEngineRequestFlow,
  type OrvletEngineRequestFlowStatus,
} from "@orvlet/shared/orvlet-engine-monitor";
import {
  orvletEngineBenchmarkReceiptSchema,
  orvletEngineMtpTuneRequestSchema,
  orvletEngineMtpTuneReceiptSchema,
  orvletEngineDraftTreeCalibrationSchema,
  type OrvletEngineDraftTreeCalibration,
  type OrvletEngineMtpTuneRequest,
  type OrvletEngineMtpTuneReceipt,
  type OrvletEngineBenchmarkReceipt,
  type OrvletEngineBenchmarkSettings,
  type OrvletEngineLoadOptions,
} from "@orvlet/shared/orvlet-engine-runtime";
import { RestartBackoff, waitForRestartDelay } from "@orvlet/shared/restart-backoff";
import { startOrvletEngineProcess, type OrvletEngineProcess } from "./orvletEngineProcess.js";
import { importCoreMLArtifact } from "./orvletEngineCoreMLArtifact.js";
import type { LanSharingMethod } from "./orvletEngineLanSharing.js";

/**
 * Main's owner of this instance's Orvlet Engine (specs/orvlet-engine.md, "Supervision").
 *
 * - One engine per Main. It starts on demand: when a model request or the Local models page needs
 *   it, or the user presses Start. Nothing starts it at application startup.
 * - Each start chooses a new 256-bit token (handed over on the engine's stdin) and gets a new
 *   kernel-chosen port, so two Orvlet instances never share an engine or a credential.
 * - An engine that exits unexpectedly, or fails to start, is reported as failed with its exit
 *   status. The next request that needs it starts a new one: at once after the first failure, then
 *   only after a growing delay (0.5 s doubling to 30 s); after three failures within a minute the
 *   engine stays stopped until the user starts it again (`@orvlet/shared/restart-backoff`). Nothing
 *   retries in the background.
 * - `dispose` (application quit) stops it and resolves once its exit is observed.
 */
export interface OrvletEngineSupervisor {
  apiSnapshot(): Promise<OrvletEngineApiSnapshot>;
  apiKey(expectedEpoch: string): Promise<OrvletEngineApiKey>;
  state(): OrvletEngineSupervisorState;
  onStateChange(listener: (state: OrvletEngineSupervisorState) => void): () => void;
  /** Starts the engine when it is not running and returns its endpoint and token. */
  endpoint(): Promise<OrvletEngineEndpoint>;
  /** Starts the engine on the user's request (clears a crash-loop stop). */
  start(): Promise<OrvletEngineSupervisorState>;
  stop(): Promise<OrvletEngineSupervisorState>;
  /** Checks this build and the explicit opt-out without starting the engine. */
  unavailableReason(): Promise<string | null>;
  listModels(refresh?: boolean): Promise<OrvletEngineModel[]>;
  /** The models of an engine that already runs (menu bar extra); undefined without one. Never starts it. */
  listModelsIfRunning(): Promise<OrvletEngineModel[] | undefined>;
  load(model: string, contextTokens?: number, loadOptions?: OrvletEngineLoadOptions): Promise<OrvletEngineSupervisorState>;
  unload(model?: string): Promise<OrvletEngineSupervisorState>;
  /**
   * Cancels the chat-model load in progress (specs/orvlet-engine-load-progress.md). Never starts the
   * engine; refuses an engine without the `load-progress` capability.
   */
  cancelLoad(model?: string): Promise<OrvletEngineSupervisorState>;
  /**
   * Measures the loaded (or named) model in the engine and returns its receipt
   * (specs/orvlet-engine-runtime-parity.md, "Benchmark"). Never starts the engine.
   */
  benchmark(settings: OrvletEngineBenchmarkSettings): Promise<{ state: OrvletEngineSupervisorState; receipt: OrvletEngineBenchmarkReceipt }>;
  /** Measures one Q4_K_M, Q8_0 and BF16 artifact (specs/quantization-matrix-v153-row-1097.md). Never starts the engine. */
  quantizationMatrix(request: OrvletEngineQuantizationMatrixRequest): Promise<{ state: OrvletEngineSupervisorState; receipt: OrvletEngineQuantizationMatrixReceipt }>;
  tuneMTPDepth(request: OrvletEngineMtpTuneRequest): Promise<{ state: OrvletEngineSupervisorState; receipt: OrvletEngineMtpTuneReceipt }>;
  cancelMTPDepth(tuningId: string): Promise<boolean>;
  /** Per-model tuning and model-card sampling values (rows 2303, 2304); never starts the engine. */
  tuning(request: OrvletEngineTuningRequest): Promise<OrvletEngineTuningView>;
  /** EAGLE-3 draft-tree Calibrate on the loaded pair (specs/orvlet-engine-dynamic-draft-trees.md); never starts the engine. */
  calibrateDraftTree(model: string): Promise<{ state: OrvletEngineSupervisorState; receipt: OrvletEngineDraftTreeCalibration }>;
  /** Measured GGUF layer map sweep (specs/orvlet-engine-gguf-device-topology-v153-row-1275.md); never starts the engine. */
  tuneGGUFTopology(request: OrvletEngineTopologyTuneRequest): Promise<{ state: OrvletEngineSupervisorState; receipt: OrvletEngineTopologyTuneReceipt }>;
  cancelGGUFTopology(tuningId: string): Promise<boolean>;
  /** Refreshes `status` from a running engine; never starts one. */
  refreshStatus(): Promise<OrvletEngineSupervisorState>;
  /**
   * The engine monitor (specs/orvlet-engine.md, "Engine monitor"): status, metrics, system memory
   * and the log tail of a running engine, over the control channel. Never starts one.
   */
  monitor(logLimit?: number): Promise<{ state: OrvletEngineSupervisorState; snapshot?: OrvletEngineMonitorSnapshot }>;
  /** What a chat request is doing now (menu bar extra); at most once a second while generating. */
  onPower?(listener: (power: OrvletEnginePower) => void): () => void;
  onActivity(listener: (activity: OrvletEngineActivity | undefined) => void): () => void;
  /** Sends the current options (models folder) to a running engine; never starts one. */
  reconfigure(): Promise<void>;
  /**
   * One Model library request (specs/orvlet-engine.md, "Model library, Browse and Downloads").
   * Starts the engine when needed; the engine validates the parameters again.
   */
  library(method: OrvletEngineLibraryMethod, params?: Record<string, unknown>): Promise<unknown>;
  /** Pauses every active download of a running engine (menu bar extra); never starts one. */
  pauseAllDownloads(): Promise<void>;
  /**
   * Drops the running engine's kept prompt caches, all or one partition (Engine page, Clear cache;
   * specs/orvlet-engine-cache-and-reasoning.md). Never starts the engine; undefined when none runs.
   */
  warmCache(request: OrvletEngineWarmRequest): Promise<OrvletEngineWarmReceipt>;
  /**
   * Row 2142: prefills the message being typed up to its last whitespace (specs/orvlet-engine-
   * draft-read-ahead-row-2142.md). Never starts the engine and never generates a token.
   */
  draftReadAhead(request: OrvletEngineDraftRequest): Promise<OrvletEngineDraftReceipt>;
  clearMLXBufferCache(): Promise<OrvletEngineBufferCacheClear | undefined>;
  /**
   * Row 2765: cancels any running idle draft-head training round, deletes learned corpus and
   * promoted draft-head artifacts without touching base model weights, and detaches active heads.
   * Never starts a stopped engine.
   */
  resetDraftHeadSelfTraining(model?: string): Promise<{ state: OrvletEngineSupervisorState; reset: OrvletEngineDraftHeadReset }>;
  /**
   * Row 1110: the controlled reference read on the running engine, in an exclusive turn
   * (specs/orvlet-engine-effective-bandwidth-v153-row-1110.md). Never starts the engine.
   */
  bandwidthReference(): Promise<OrvletEngineBandwidthReference>;
  /**
   * Row 2473: import one prebuilt Neural Engine artifact after the engine compiles it, replays its
   * parity reference and reports compute-plan placement at the final folder.
   * (specs/coreml-artifact-import.md). Never starts the engine.
   */
  importCoreMLArtifact(source: string, name?: string): Promise<OrvletEngineCoreMLArtifactImport>;
  /**
   * Row 1346: arms one Metal GPU capture of the next request into `directory`, or cancels it
   * (specs/orvlet-engine-power-and-diagnostics.md). Never starts the engine.
   */
  gpuCapture(directory: string): Promise<void>;
  gpuCaptureCancel(): Promise<boolean>;
  /**
   * Row 1591: a recent request's measured flow, and arming or cancelling the model-stage
   * measurement of the next request (specs/orvlet-engine-request-flow-row-1591.md). Never start the engine.
   */
  requestFlow?(requestId: string): Promise<OrvletEngineRequestFlow>;
  requestFlowArm?(): Promise<OrvletEngineRequestFlowStatus>;
  requestFlowCancel?(): Promise<boolean>;
  clearCache(partition?: string): Promise<{ cleared: number; tokens: number } | undefined>;
  apiExample(expectedEpoch: string, request: import("@orvlet/shared/orvlet-engine-api").OrvletEngineExampleRequest): Promise<import("@orvlet/shared/orvlet-engine-api").OrvletEngineExampleResult>;
  cacheAction(request: import("@orvlet/shared/orvlet-engine").OrvletEngineCacheAction): Promise<import("@orvlet/shared/orvlet-engine").OrvletEngineCacheResult>;
  rotateAccessToken(expectedEpoch: string): Promise<OrvletEngineApiSnapshot>;
  /**
   * LAN model sharing (specs/orvlet-engine-lan-sharing.md). `lanSharingStart` starts the engine when
   * needed (the user turned sharing on); stop and status answer undefined when it is not running.
   */
  lanSharing(method: LanSharingMethod, params?: Record<string, unknown>): Promise<unknown>;
  /**
   * API keys (specs/orvlet-engine-api-keys.md): `apiKeysSet` / `apiKeysStatus` (and the agent-key
   * methods) on a running engine; never starts one. Undefined when none runs.
   */
  apiKeys(method: ApiKeysMethod, params?: Record<string, unknown>): Promise<unknown>;
  /**
   * The cold-tier sealing key (`promptCacheKeySet`, specs/orvlet-engine-cache-and-reasoning.md,
   * "Encrypted cold snapshots") for a running engine; null drops it. Never starts one; undefined when
   * none runs. The key travels only on the private control channel and is never logged.
   */
  setPromptCacheKey(key: { keyId: string; key: string } | null): Promise<unknown>;
  /**
   * The loaded Flint model's retained prefill checkpoints (`flintCheckpoints`, row 2161); an update changes the caps or
   * clears them. Null when no engine runs or the loaded model is not Flint.
   */
  flintCheckpoints(update?: OrvletFlintCheckpointsUpdate): Promise<OrvletEngineFlintCheckpoints | null>;
  /** Each time an engine becomes running (started or reattached), after `running` is published. */
  onRunning(listener: () => void): () => void;
  /** An API key id the running engine saw used (at most once a minute per key). */
  onKeyUsed(listener: (id: string) => void): () => void;
  /** The running engine asks Main about an MCP tool (specs/engine-api-mcp-tools.md); raw, validated by the listener. */
  onApiTools(listener: (event: unknown) => void): () => void;
  /** Main's answer to an `apiTools` event, to the running engine; dropped when none runs. */
  apiToolsResult(result: { id: string; tools?: unknown[]; output?: string; sources?: unknown[]; artifacts?: unknown[]; refused?: string }): Promise<void>;
  /** The running engine relays a `/v1/videos` request (row 1630); raw, validated by the listener. */
  onApiVideos(listener: (event: unknown) => void): () => void;
  /** Main's answer to an `apiVideos` event; dropped when no engine runs. */
  apiVideosResult(result: { id: string; status: number; json?: string; file?: string; filename?: string }): Promise<void>;
  dispose(): Promise<void>;
}

interface Logger {
  info(message: string): void;
  warn(message: string): void;
}

export type ApiKeysMethod = "apiKeysSet" | "apiKeysStatus" | "agentKeysSet" | "agentKeysStatus";

export type OrvletEngineLibraryMethod =
  | "modelSignature"
  | "chatTemplate"
  | "previewChatTemplate"
  | "saveChatTemplate"
  | "resetChatTemplate"
  | "reloadChatTemplate"
  | "searchModels"
  | "modelDetails"
  | "listDownloads"
  | "startDownload"
  | "pauseDownload"
  | "pauseAllDownloads"
  | "resumeDownload"
  | "cancelDownload"
  | "removeDownload"
  | "deleteModel"
  | "upgradeModel"
  | "rollbackModel"
  | "datasetsList"
  | "datasetDownload"
  | "datasetImport"
  | "datasetSample"
  | "datasetDelete";

/** Search and model cards reach the selected hub; allow for a slow network. */
const LIBRARY_TIMEOUT_MS = 90_000;

export const ORVLET_ENGINE_DISABLE_ENV = "ORVLET_DISABLE_ORVLET_ENGINE";
/** `ORVLET_READ_AHEAD=0` turns the draft read-ahead off, so a test can run the no-read-ahead control (row 2142). */
export const ORVLET_READ_AHEAD_ENV = "ORVLET_READ_AHEAD";
const CRASH_WINDOW_MS = 60_000;
const CRASH_LIMIT = 3;
/** Engine restarts: an engine that ran for a minute counts as healthy (specs/orvlet-engine.md). */
const ENGINE_RESTART_BACKOFF = {
  failureWindowMs: CRASH_WINDOW_MS,
  maxFailuresInWindow: CRASH_LIMIT,
  healthyAfterMs: CRASH_WINDOW_MS,
};
/** Loading reads and checks every weight file; large models take a while. */
const LOAD_TIMEOUT_MS = 15 * 60_000;
/** After this warning, Main cancels the queued request before safely re-admitting current options. */
const CONFIGURE_PENDING_NOTICE_MS = 10_000;
/** A benchmark runs up to 20 requests of up to 32K prompt tokens (specs/orvlet-engine-runtime-parity.md). */
const BENCHMARK_TIMEOUT_MS = 20 * 60_000;
/** Three loads, scores and benchmarks (specs/quantization-matrix-v153-row-1097.md). */
const QUANTIZATION_MATRIX_TIMEOUT_MS = 3 * BENCHMARK_TIMEOUT_MS;
/** A layer map sweep loads up to four placements, each warmed up and measured up to eight times. */
const TOPOLOGY_TUNE_TIMEOUT_MS = 30 * 60_000;

type ConfigureOutcome =
  | { configureRequestId: string; state: "completed"; mutationApplied: true; status: OrvletEngineStatus }
  | { configureRequestId: string; state: "failed"; mutationApplied: boolean; error: string; status?: OrvletEngineStatus }
  | { configureRequestId: string; state: "cancelled"; mutationApplied: false; status?: OrvletEngineStatus }
  | { configureRequestId: string; state: "unknown"; mutationApplied: null; error?: string; status?: OrvletEngineStatus };

function parseConfigureOutcome(value: unknown, configureRequestId: string): ConfigureOutcome {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("The Orvlet Engine returned an unreadable configure outcome.");
  }
  const result = value as Record<string, unknown>;
  if (result.configureRequestId !== configureRequestId) {
    throw new Error("The Orvlet Engine returned a configure outcome for a different request.");
  }
  const status = result.status === undefined ? undefined : orvletEngineStatusSchema.safeParse(result.status);
  if (status && !status.success) throw new Error("The Orvlet Engine returned unreadable status with its configure outcome.");
  const parsedStatus = status?.success ? status.data : undefined;
  if (result.state === "completed" && result.mutationApplied === true && parsedStatus) {
    return { configureRequestId, state: "completed", mutationApplied: true, status: parsedStatus };
  }
  if (result.state === "failed" && typeof result.error === "string" && result.error.length > 0 &&
    typeof result.mutationApplied === "boolean") {
    return {
      configureRequestId,
      state: "failed",
      mutationApplied: result.mutationApplied,
      error: result.error,
      ...(parsedStatus ? { status: parsedStatus } : {}),
    };
  }
  if (result.state === "cancelled" && result.mutationApplied === false) {
    return { configureRequestId, state: "cancelled", mutationApplied: false, ...(parsedStatus ? { status: parsedStatus } : {}) };
  }
  if (result.state === "unknown" && result.mutationApplied === null) {
    return {
      configureRequestId,
      state: "unknown",
      mutationApplied: null,
      ...(typeof result.error === "string" ? { error: result.error } : {}),
      ...(parsedStatus ? { status: parsedStatus } : {}),
    };
  }
  throw new Error("The Orvlet Engine returned an invalid configure outcome.");
}

function sameConfigureOutcome(left: ConfigureOutcome, right: ConfigureOutcome): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

async function waitForConfigureNotice(
  response: Promise<unknown>,
  noticeMs: number,
): Promise<{ kind: "response"; value: unknown } | { kind: "pending" }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pending = new Promise<{ kind: "pending" }>((resolve) => {
    timer = setTimeout(() => resolve({ kind: "pending" }), noticeMs);
  });
  try {
    return await Promise.race([
      response.then((value) => ({ kind: "response" as const, value })),
      pending,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function isTruthy(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
}

async function isExecutable(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function createOrvletEngineSupervisor(options: {
  /** The engine executable, or null when this build has none. */
  executablePath: string | null;
  env: NodeJS.ProcessEnv;
  logger: Logger;
  engineOptions: () => OrvletEngineOptions | Promise<OrvletEngineOptions>;
  startTimeoutMs?: number;
  /** Testable limit for one model load (15 minutes in production); past it a stuck load is stopped. */
  loadTimeoutMs?: number;
  /** Testable notice threshold; production keeps the configure request tracked after this elapses. */
  configurePendingNoticeMs?: number;
  startProcess?: typeof startOrvletEngineProcess;
  /** Whether quitting leaves a kept engine running (specs/persistent-provider-hosts.md). */
  keepRunningOnQuit?: () => boolean;
  /**
   * Settings → Model library → Engine → Allow GPU capture, read at each start: only then is the
   * engine started with `MTL_CAPTURE_ENABLED=1` (specs/orvlet-engine-power-and-diagnostics.md).
   */
  gpuCaptureEnabled?: () => boolean | Promise<boolean>;
  /** Row 2473: the folder whose manifest names the imported Neural Engine artifacts. */
  artifactRegistry: string;
}): OrvletEngineSupervisor {
  const startProcess = options.startProcess ?? startOrvletEngineProcess;
  // The capture switch comes only from the saved setting; an inherited value is never passed on.
  const engineEnvironment = async (): Promise<NodeJS.ProcessEnv> => {
    const env: NodeJS.ProcessEnv = { ...options.env };
    delete env.MTL_CAPTURE_ENABLED;
    const capture = await (async () => options.gpuCaptureEnabled?.())().catch(() => false);
    if (capture === true) env.MTL_CAPTURE_ENABLED = "1";
    return env;
  };
  const configurePendingNoticeMs = Math.max(1, options.configurePendingNoticeMs ?? CONFIGURE_PENDING_NOTICE_MS);
  const listeners = new Set<(state: OrvletEngineSupervisorState) => void>();
  const activityListeners = new Set<(activity: OrvletEngineActivity | undefined) => void>();
  const runningListeners = new Set<() => void>();
  let lastPower: OrvletEnginePower | undefined;
  const powerListeners = new Set<(power: OrvletEnginePower) => void>();
  const keyUsedListeners = new Set<(id: string) => void>();
  const apiToolsListeners = new Set<(event: unknown) => void>();
  const apiVideosListeners = new Set<(event: unknown) => void>();
  let generation = 0;
  let current: { process: OrvletEngineProcess; token: string; generation: number } | null = null;
  let starting: Promise<{ process: OrvletEngineProcess; token: string; generation: number }> | null = null;
  let configureUnknownGeneration: number | undefined;
  const loadsInFlight = new Map<string, Promise<OrvletEngineSupervisorState>>();
  let disposed = false;
  const restartBackoff = new RestartBackoff(ENGINE_RESTART_BACKOFF);
  let state: OrvletEngineSupervisorState = { process: "stopped", generation: 0 };

  let downloadsNotice: ReturnType<typeof setTimeout> | null = null;
  const publish = (next: OrvletEngineSupervisorState) => {
    state = next;
    if (downloadsNotice) {
      clearTimeout(downloadsNotice);
      downloadsNotice = null;
    }
    for (const listener of listeners) listener(state);
  };
  // A monitor read refreshes the status the menus show without rebuilding them on every poll; the
  // menus hear about it only when the model or its load state changed.
  const publishQuietly = (next: OrvletEngineSupervisorState) => {
    const before = state.status;
    const changed =
      before?.state !== next.status?.state ||
      before?.model?.id !== next.status?.model?.id ||
      before?.loadingModel !== next.status?.loadingModel;
    if (changed) publish(next);
    else state = next;
  };
  // Download progress arrives several times a second; listeners (the menu bar extra) hear about it
  // at most once a second, while `state()` is always current.
  const publishDownloads = (downloads: OrvletEngineDownload[]) => {
    state = { ...state, downloads };
    if (downloadsNotice) return;
    downloadsNotice = setTimeout(() => {
      downloadsNotice = null;
      for (const listener of listeners) listener(state);
    }, 1_000);
    downloadsNotice.unref?.();
  };

  // Load events (specs/orvlet-engine-load-progress.md): started, evicting and terminal events reach
  // listeners at once; progress values at most once a second, while `state()` is always current.
  let loadProgressNotice: ReturnType<typeof setTimeout> | null = null;
  const publishLoadProgress = (incoming: OrvletEngineLoadProgress) => {
    const previous = state.loadProgress;
    // A late event of an older load never replaces a newer load's state.
    if (previous && previous.loadId !== incoming.loadId && previous.at > incoming.at) return;
    // The last eviction of this load stays visible while its progress continues.
    const event =
      previous?.loadId === incoming.loadId && previous.evictedModel && !incoming.evictedModel && !incoming.error
        ? { ...incoming, evictedModel: previous.evictedModel }
        : incoming;
    if (event.phase !== "progress") {
      if (loadProgressNotice) {
        clearTimeout(loadProgressNotice);
        loadProgressNotice = null;
      }
      publish({ ...state, loadProgress: event });
      return;
    }
    state = { ...state, loadProgress: event };
    if (loadProgressNotice) return;
    loadProgressNotice = setTimeout(() => {
      loadProgressNotice = null;
      for (const listener of listeners) listener(state);
    }, 1_000);
    loadProgressNotice.unref?.();
  };

  const unavailable = async (): Promise<string | null> => {
    if (process.platform !== "darwin" || process.arch !== "arm64") {
      return "The Orvlet Engine runs on Macs with Apple silicon.";
    }
    if (isTruthy(options.env[ORVLET_ENGINE_DISABLE_ENV])) {
      return `The Orvlet Engine is turned off for this instance (${ORVLET_ENGINE_DISABLE_ENV}).`;
    }
    if (!options.executablePath || !(await isExecutable(options.executablePath))) {
      return "This build does not include the Orvlet Engine. Build it with `pnpm --filter @orvlet/desktop prepare:orvlet-engine`, then restart Orvlet.";
    }
    return null;
  };

  const ensureStarted = async (userInitiated: boolean) => {
    if (disposed) throw new Error("Orvlet is quitting.");
    if (current) return current;
    if (starting) return starting;
    if (userInitiated) {
      // Start (or Load) clears a crash-loop stop; a fast failure of this start stops it again.
      restartBackoff.reset();
    }
    const restart = restartBackoff.nextStart();
    if (restart.kind === "blocked") {
      throw new Error(
        "The Orvlet Engine stopped unexpectedly several times. Start it again from Settings → Local models.",
      );
    }
    if (restart.delayMs > 0) {
      // The request that needs the engine waits out the delay (nothing starts in the background), so
      // a caller that asks again at once, such as the 1-second download poll, cannot start an engine
      // per call. Concurrent callers then share the one start below.
      await waitForRestartDelay(restart.delayMs);
      return ensureStarted(userInitiated);
    }
    const reason = await unavailable();
    if (reason) {
      publish({ process: "unavailable", detail: reason, generation });
      throw new Error(reason);
    }
    const nextGeneration = ++generation;
    const token = randomBytes(32).toString("hex");
    publish({ process: "starting", generation: nextGeneration });
    const attemptStartedAt = Date.now();
    const attempt = (async () => {
      try {
        const engineProcess = await startProcess({
          executablePath: options.executablePath!,
          token,
          engineOptions: await options.engineOptions(),
          env: await engineEnvironment(),
          logger: options.logger,
          ...(options.startTimeoutMs ? { startTimeoutMs: options.startTimeoutMs } : {}),
        });
        // A reattached engine (specs/persistent-provider-hosts.md) keeps the token it was started with.
        const entry = { process: engineProcess, token: engineProcess.accessToken ?? token, generation: nextGeneration };
        current = entry;
        const startedAt = Date.now();
        publish({
          process: "running",
          pid: engineProcess.pid,
          port: engineProcess.port,
          version: engineProcess.version,
          generation: nextGeneration,
          startedAt,
        });
        options.logger.info(
          `[orvlet-engine] generation ${nextGeneration} running (pid ${engineProcess.pid}, port ${engineProcess.port})`,
        );
        engineProcess.onStatus((status) => {
          if (current?.generation !== nextGeneration) return;
          publish({ ...state, status: parseStatus(status) ?? state.status });
        });
        engineProcess.onDownloads((downloads) => {
          if (current?.generation !== nextGeneration) return;
          publishDownloads(downloads);
        });
        engineProcess.onActivity?.((activity) => {
          if (current?.generation !== nextGeneration) return;
          const next: OrvletEngineSupervisorState = { ...state };
          delete next.activity;
          state = activity.generating ? { ...next, activity } : next;
          for (const listener of activityListeners) listener(activity.generating ? activity : undefined);
        });
        engineProcess.onLoadProgress?.((event) => {
          if (current?.generation !== nextGeneration) return;
          publishLoadProgress(event);
        });
        let powerRevision = 0;
        engineProcess.onPower?.((power) => {
          powerRevision += 1;
          if (current?.generation !== nextGeneration) return;
          lastPower = power;
          for (const listener of powerListeners) listener(power);
        });
        const initialPowerRevision = powerRevision;
        if (engineProcess.capabilities.includes("power-modes")) {
          void engineProcess.request("power", undefined, { timeoutMs: 5_000 }).then((value) => {
            if (current?.generation !== nextGeneration || powerRevision !== initialPowerRevision) return;
            const parsed = orvletEnginePowerSchema.safeParse(value);
            if (!parsed.success) return;
            lastPower = parsed.data;
            for (const listener of powerListeners) listener(parsed.data);
          }).catch(() => undefined);
        }
        engineProcess.onKeyUsed?.((id) => {
          if (current?.generation !== nextGeneration) return;
          for (const listener of keyUsedListeners) listener(id);
        });
        engineProcess.onApiTools?.((event) => {
          if (current?.generation !== nextGeneration) return;
          for (const listener of apiToolsListeners) listener(event);
        });
        engineProcess.onApiVideos?.((event) => {
          if (current?.generation !== nextGeneration) return;
          for (const listener of apiVideosListeners) listener(event);
        });
        // Owners of engine-side state that does not survive a restart (API keys) send it again.
        for (const listener of runningListeners) listener();
        engineProcess.onExit((exit) => {
          if (current?.generation === nextGeneration) current = null;
          for (const listener of activityListeners) listener(undefined);
          if (exit.expected || disposed) {
            if (state.generation === nextGeneration) publish({ process: "stopped", generation: nextGeneration });
            return;
          }
          restartBackoff.recordExit({ startedAt: attemptStartedAt, unexpected: true });
          const heldAfterCrashes = restartBackoff.blocked;
          const detail = `The Orvlet Engine stopped unexpectedly (${exit.signal ?? `exit code ${exit.code ?? "unknown"}`}).${
            heldAfterCrashes ? " It stopped several times, so it stays off until you start it again." : " The next request starts it again."
          }`;
          options.logger.warn(`[orvlet-engine] ${detail}`);
          publish({ process: "failed", detail, generation: nextGeneration });
        });
        return entry;
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        // A start that failed (early exit, no readiness) counts like a crash; before, only exits after
        // a successful start did, so a broken engine was started again by every request.
        if (!disposed) restartBackoff.recordExit({ startedAt: attemptStartedAt, unexpected: true });
        options.logger.warn(`[orvlet-engine] start failed: ${detail}`);
        publish({ process: "failed", detail, generation: nextGeneration });
        throw error;
      } finally {
        starting = null;
      }
    })();
    starting = attempt;
    return attempt;
  };

  const parseStatus = (value: unknown): OrvletEngineStatus | undefined => {
    const parsed = orvletEngineStatusSchema.safeParse(value);
    if (!parsed.success) {
      options.logger.warn("[orvlet-engine] ignored a status that does not match the protocol");
      return undefined;
    }
    return parsed.data;
  };

  // Read persisted options inside the serial queue, so a slow older read cannot overwrite a
  // newer acknowledged settings update (specs/model-library-folders.md).
  let configurationTail: Promise<void> = Promise.resolve();
  const configureCurrentOptions = (entry: { process: OrvletEngineProcess; generation: number }) => {
    const applied = configurationTail.catch(() => {}).then(async () => {
      if (configureUnknownGeneration === entry.generation) {
        throw new Error("The Orvlet Engine's configure result is unknown for this generation. Restart it to reconcile saved settings.");
      }
      if (current?.generation !== entry.generation) throw new Error("The Orvlet Engine restarted while applying settings. Refresh to retry.");
      const next = await options.engineOptions();
      if (current?.generation !== entry.generation) throw new Error("The Orvlet Engine restarted while reading settings. Refresh to retry.");
      const requestTracked = entry.process.requestTracked;
      if (!requestTracked) throw new Error("The Orvlet Engine process cannot track configure requests safely.");
      const sendTracked = (method: string, params?: Record<string, unknown>) =>
        requestTracked.call(entry.process, method, params);
      const markUnknown = (reason: string) => {
        configureUnknownGeneration = entry.generation;
        options.logger.warn(`[orvlet-engine] configure outcome unknown for generation ${entry.generation}: ${reason}`);
      };
      const acknowledge = async (configureRequestId: string) => {
        try {
          await entry.process.request("ackConfigureOutcome", { configureRequestId }, { timeoutMs: 5_000 });
        } catch (error) {
          options.logger.warn(
            `[orvlet-engine] could not acknowledge configure ${configureRequestId}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      };
      const publishOutcomeStatus = async (outcome: ConfigureOutcome) => {
        if (outcome.status && current?.generation === entry.generation) await withStatus(entry, outcome.status);
      };
      const finish = async (requestId: string, outcome: ConfigureOutcome): Promise<void> => {
        await acknowledge(requestId);
        await publishOutcomeStatus(outcome);
        if (outcome.state === "unknown") {
          markUnknown(outcome.error ?? "the native registry could not establish whether the mutation applied");
          throw new Error("The configure request completed with an unknown apply state; restart the Engine to reconcile it.");
        }
        if (outcome.state === "failed") {
          if (outcome.mutationApplied) {
            options.logger.warn(`[orvlet-engine] configure applied settings but reported a post-apply error: ${outcome.error}`);
            throw new Error(`The Engine applied the saved settings, but a follow-up operation failed: ${outcome.error}`);
          }
          throw new Error(`The Engine rejected the saved settings before applying them: ${outcome.error}`);
        }
        if (outcome.state === "cancelled") {
          throw new Error("The Engine cancelled configuration before applying it.");
        }
      };

      const first = sendTracked("configure", { options: next });
      let unresolvedRequestId: string | undefined = first.id;
      try {
        const firstNotice = await waitForConfigureNotice(first.response, configurePendingNoticeMs);
        if (firstNotice.kind === "response") {
          const outcome = parseConfigureOutcome(firstNotice.value, first.id);
          unresolvedRequestId = undefined;
          await finish(first.id, outcome);
          return;
        }

        options.logger.warn(
          `[orvlet-engine] configure ${first.id} is still pending after ${configurePendingNoticeMs} ms; cancelling admission to determine its apply state.`,
        );
        const cancellation = sendTracked("cancelConfigure", { configureRequestId: first.id });
        const cancellationResult = cancellation.response.then(
          (value) => ({ kind: "response" as const, value }),
          (error: unknown) => ({ kind: "error" as const, error }),
        );
        const [originalValue, cancellationResultValue] = await Promise.all([first.response, cancellationResult]);
        const original = parseConfigureOutcome(originalValue, first.id);
        if (cancellationResultValue.kind === "response") {
          const cancelled = parseConfigureOutcome(cancellationResultValue.value, first.id);
          if (!sameConfigureOutcome(original, cancelled)) {
            markUnknown("the configure response and cancellation response disagree");
            await acknowledge(first.id);
            throw new Error("The Engine returned conflicting configure outcomes; restart it to reconcile saved settings.");
          }
        } else {
          options.logger.warn(
            `[orvlet-engine] cancelConfigure ${first.id} did not return an outcome: ${cancellationResultValue.error instanceof Error ? cancellationResultValue.error.message : String(cancellationResultValue.error)}; awaiting the original configure result.`,
          );
        }
        unresolvedRequestId = undefined;
        if (original.state === "cancelled") {
          await acknowledge(first.id);
          if (current?.generation !== entry.generation) {
            throw new Error("The Engine restarted after cancelling configuration; its next start will read saved settings.");
          }
          const latest = await options.engineOptions();
          if (current?.generation !== entry.generation) {
            throw new Error("The Engine restarted while reading settings after cancellation; refresh to retry.");
          }
          options.logger.info("[orvlet-engine] configure was cancelled before mutation; re-admitting the latest saved settings and keeping the request pending.");
          const retry = sendTracked("configure", { options: latest });
          unresolvedRequestId = retry.id;
          const retryNotice = await waitForConfigureNotice(retry.response, configurePendingNoticeMs);
          if (retryNotice.kind === "pending") {
            options.logger.warn(
              `[orvlet-engine] configure ${retry.id} remains pending behind active engine work; awaiting its terminal outcome without a local timeout.`,
            );
          }
          const retryOutcome = parseConfigureOutcome(await retry.response, retry.id);
          unresolvedRequestId = undefined;
          await finish(retry.id, retryOutcome);
          return;
        }
        await finish(first.id, original);
      } catch (error) {
        if (unresolvedRequestId && configureUnknownGeneration !== entry.generation) {
          markUnknown(error instanceof Error ? error.message : String(error));
        }
        throw error;
      }
    });
    configurationTail = applied;
    return applied;
  };

  const withStatus = async (entry: { process: OrvletEngineProcess; generation: number }, value: unknown) => {
    const status = parseStatus(value);
    if (status && state.generation === entry.generation && state.process === "running") {
      publish({ ...state, status });
    }
    return state;
  };

  return {
    state: () => state,
    ...createOrvletEngineApiAccess({
      current: () => current,
      state: () => state,
      replaceToken: (entry, token) => { if (current === entry) current.token = token; },
    }),
    onStateChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onPower(listener) {
      powerListeners.add(listener);
      if (lastPower && current) listener(lastPower);
      return () => powerListeners.delete(listener);
    },
    onActivity(listener) {
      activityListeners.add(listener);
      return () => activityListeners.delete(listener);
    },
    async monitor(logLimit = 200) {
      if (!current) return { state };
      const entry = current;
      const parsed = orvletEngineMonitorSnapshotSchema.safeParse(
        await entry.process.request("monitor", { logLimit }, { timeoutMs: 5_000 }),
      );
      if (!parsed.success) throw new Error("The Orvlet Engine returned monitor data Orvlet cannot read.");
      const snapshot = parsed.data;
      if (snapshot.status && state.generation === entry.generation && state.process === "running") {
        publishQuietly({ ...state, status: snapshot.status });
      }
      return { state, snapshot };
    },
    async endpoint() {
      const entry = await ensureStarted(false);
      return {
        baseUrl: `http://127.0.0.1:${entry.process.port}/v1`,
        token: entry.token,
        generation: entry.generation,
      };
    },
    async start() {
      const entry = await ensureStarted(true);
      return withStatus(entry, await entry.process.request("status"));
    },
    async stop() {
      const entry = current ?? (starting ? await starting.catch(() => null) : null);
      if (entry) await entry.process.stop();
      return state;
    },
    unavailableReason: unavailable,
    async listModels(refresh = false) {
      const entry = await ensureStarted(false);
      // A user-requested refresh must observe saved options, not race the settings IPC event.
      if (refresh) await configureCurrentOptions(entry);
      // A models folder with many large GGUFs takes minutes to scan; the old two-minute cap turned a
      // slow but healthy scan into "the engine did not answer".
      const result = await entry.process.request("listModels", { refresh }, { timeoutMs: 300_000 });
      const parsed = orvletEngineModelSchema.array().safeParse(result);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const where = issue ? `${issue.path.join(".")}: ${issue.message}` : "no detail";
        throw new Error(`The Orvlet Engine returned a model list Orvlet cannot read (${where}).`);
      }
      return parsed.data;
    },
    async listModelsIfRunning() {
      if (!current) return undefined;
      const result = await current.process.request("listModels", { refresh: false }, { timeoutMs: 10_000 });
      const parsed = orvletEngineModelSchema.array().safeParse(result);
      return parsed.success ? parsed.data : undefined;
    },
    async load(model, contextTokens, loadOptions) {
      // One load per distinct request: a caller asking for the same model with the same options while it is already
      // loading shares that load instead of reading the weights again (row 2740).
      const loadKey = JSON.stringify([model, contextTokens ?? null, loadOptions ?? null]);
      const sharedLoad = loadsInFlight.get(loadKey);
      if (sharedLoad) return sharedLoad;
      const runLoad = async (): Promise<OrvletEngineSupervisorState> => {
      const entry = await ensureStarted(true);
      const loadTimeoutMs = options.loadTimeoutMs ?? LOAD_TIMEOUT_MS;
      let result: unknown;
      try {
        result = await entry.process.request(
        "load",
        {
          model,
          ...(contextTokens ? { contextTokens } : {}),
          ...(loadOptions?.acknowledgeBeyondRecommendedContext ? { acknowledgeBeyondRecommendedContext: true } : {}),
          ...(loadOptions?.kvBits !== undefined ? { kvBits: loadOptions.kvBits } : {}),
          ...(loadOptions?.weightBits !== undefined && loadOptions.weightBits !== 16
            ? { weightBits: loadOptions.weightBits }
            : {}),
          ...(loadOptions?.kvCacheMode ? { kvCacheMode: loadOptions.kvCacheMode } : {}),
          ...(loadOptions?.draftModel ? { draftModel: loadOptions.draftModel } : {}),
          ...(loadOptions?.draftModel && loadOptions.draftTokens !== undefined ? { draftTokens: loadOptions.draftTokens } : {}),
          ...(loadOptions?.mtpDepth !== undefined ? { mtpDepth: loadOptions.mtpDepth } : {}),
          ...(loadOptions?.mtpDepth !== undefined && loadOptions.mtpAssistant ? { mtpAssistant: loadOptions.mtpAssistant } : {}),
          ...(loadOptions?.mtpDepth !== undefined && loadOptions.mtpAdapter && !loadOptions.mtpAssistant ? { mtpAdapter: loadOptions.mtpAdapter } : {}),
          ...(loadOptions?.adapter ? { adapter: loadOptions.adapter } : {}),
          ...(loadOptions?.adapters ? { adapters: loadOptions.adapters } : {}),
          ...(loadOptions?.parallel !== undefined ? { parallel: loadOptions.parallel } : {}),
          ...(loadOptions?.flashAttention ? { flashAttention: loadOptions.flashAttention } : {}),
          ...(loadOptions?.prefillChunk !== undefined ? { prefillChunk: loadOptions.prefillChunk } : {}),
          ...(loadOptions?.contextShift ? { contextShift: true } : {}),
          ...(loadOptions?.compiledGraphs ? { compiledGraphs: true } : {}),
          ...(loadOptions?.batchInvariant ? { batchInvariant: true } : {}),
          ...(loadOptions?.pagedKVCache ? { pagedKVCache: true } : {}),
          ...pickOrvletEngineAdditionalLoadFields(loadOptions),
          ...(loadOptions?.gpuLayers !== undefined ? { gpuLayers: loadOptions.gpuLayers } : {}),
          ...(loadOptions?.cpuThreads !== undefined ? { cpuThreads: loadOptions.cpuThreads } : {}),
          ...(loadOptions?.mmap && loadOptions.mmap !== "auto" ? { mmap: loadOptions.mmap } : {}),
          ...(loadOptions?.mlock ? { mlock: true } : {}),
          ...(loadOptions?.draftModel && loadOptions.draftMinContinueProbability !== undefined
            ? { draftMinContinueProbability: loadOptions.draftMinContinueProbability }
            : {}),
          ...(loadOptions?.draftModel && loadOptions.draftMinTokens !== undefined
            ? { draftMinTokens: loadOptions.draftMinTokens }
            : {}),
          ...(loadOptions?.selfSpeculation ? { selfSpeculation: loadOptions.selfSpeculation } : {}),
        },
        { timeoutMs: loadTimeoutMs },
      );
      } catch (error) {
        if (!(error instanceof Error) || !/did not answer load in time/u.test(error.message)) throw error;
        // A load that never reaches serving is stopped instead of waited on (specs/orvlet-engine-load-progress.md): ask the
        // engine to cancel it, and when it does not acknowledge, stop the engine process so one stuck load never stalls it.
        options.logger.warn(`[orvlet-engine] a model load did not finish within ${Math.round(loadTimeoutMs / 1000)} s; stopping it`);
        const cancelled = await entry.process
          .request("cancelLoad", { model }, { timeoutMs: 5_000 })
          .then(() => true, () => false);
        if (!cancelled) await entry.process.stop().catch(() => undefined);
        throw new Error(
          `Loading ${model} took longer than ${Math.round(loadTimeoutMs / 60_000)} minutes and was stopped. The engine is ${cancelled ? "ready for another try" : "restarting"}; check that the model files are complete.`,
        );
      }
      return withStatus(entry, result);
      };
      const startedLoad = runLoad().finally(() => loadsInFlight.delete(loadKey));
      loadsInFlight.set(loadKey, startedLoad);
      return startedLoad;
    },
    async tuneMTPDepth(raw) {
      const request = orvletEngineMtpTuneRequestSchema.parse(raw);
      if (!current) throw new Error("The Orvlet Engine is not running. Load a native MTP target first.");
      const entry = current;
      try {
        const value = await entry.process.request("tuneMTPDepth", {
          id: request.tuningId, model: request.model, ...request.settings,
        }, { timeoutMs: BENCHMARK_TIMEOUT_MS });
        if (current !== entry) throw new Error("The Engine restarted during MTP tuning; this receipt is stale.");
        const receipt = orvletEngineMtpTuneReceiptSchema.parse(value);
        const status = await entry.process.request("status", undefined, { timeoutMs: 5_000 });
        if (current !== entry) throw new Error("The Engine changed before returning MTP tuning results.");
        return { state: await withStatus(entry, status), receipt };
      } catch (error) {
        if (current === entry) await entry.process.request("cancelMTPDepth", { id: request.tuningId },
          { timeoutMs: 5_000 }).catch(() => undefined);
        throw error;
      }
    },
    async calibrateDraftTree(model) {
      if (!current) throw new Error("The Orvlet Engine is not running. Load a Qwen3 model with an EAGLE-3 head first.");
      const entry = current;
      const value = await entry.process.request("calibrateDraftTree", { model }, { timeoutMs: BENCHMARK_TIMEOUT_MS });
      if (current !== entry) throw new Error("The Engine restarted during draft-tree calibration; this result is stale.");
      const receipt = orvletEngineDraftTreeCalibrationSchema.parse(value);
      const status = await entry.process.request("status", undefined, { timeoutMs: 5_000 });
      if (current !== entry) throw new Error("The Engine changed before returning the calibration.");
      return { state: await withStatus(entry, status), receipt };
    },
    async tuneGGUFTopology(raw) {
      const request = orvletEngineTopologyTuneRequestSchema.parse(raw);
      if (!current) throw new Error("The Orvlet Engine is not running. Load a GGUF model first.");
      const entry = current;
      try {
        const value = await entry.process.request("tuneGGUFTopology", {
          id: request.tuningId, model: request.model, ...request.settings,
        }, { timeoutMs: TOPOLOGY_TUNE_TIMEOUT_MS });
        if (current !== entry) throw new Error("The Engine restarted during the layer map sweep; this receipt is stale.");
        const receipt = orvletEngineTopologyTuneReceiptSchema.parse(value);
        const status = await entry.process.request("status", undefined, { timeoutMs: 5_000 });
        if (current !== entry) throw new Error("The Engine changed before returning layer map results.");
        return { state: await withStatus(entry, status), receipt };
      } catch (error) {
        if (current === entry) await entry.process.request("cancelGGUFTopology", { id: request.tuningId },
          { timeoutMs: 5_000 }).catch(() => undefined);
        throw error;
      }
    },
    async cancelGGUFTopology(tuningId) {
      if (!current) return false;
      const entry = current;
      const value = await entry.process.request("cancelGGUFTopology", { id: tuningId }, { timeoutMs: 5_000 });
      return current === entry && typeof value === "object" && value !== null &&
        "cancelled" in value && value.cancelled === true;
    },
    async tuning(raw) {
      const request = orvletEngineTuningRequestSchema.parse(raw);
      if (!current) throw new Error("The Orvlet Engine is not running. Load a model first.");
      const entry = current;
      const ask = async (method: string, params?: Record<string, unknown>): Promise<unknown> => {
        const value = await entry.process.request(method, params, { timeoutMs: 30_000 });
        if (current !== entry) throw new Error("The Engine restarted during tuning; this result is stale.");
        return value;
      };
      const model = request.model;
      switch (request.action) {
        case "start":
          return { progress: orvletEngineTuningProgressSchema.parse(await ask("tuneModel", { model, tuningGoal: request.goal, tuningBudget: request.budget })) };
        case "apply":
          // Tuner v2: switch the saved profile to another goal's pick (tv2-engine implements tuneApply).
          return { progress: orvletEngineTuningProgressSchema.parse(await ask("tuneApply", { model, tuningGoal: request.goal })) };
        case "history": {
          // Row 2763: the frozen-state A/B history of adopted, rejected and rolled-back changes.
          const value = await ask("tuneHistory", { model });
          const entries = typeof value === "object" && value !== null && "entries" in value ? value.entries : [];
          return { history: orvletEngineTuningHistoryEntrySchema.array().parse(entries) };
        }
        case "ab":
          // Row 2763: run one frozen-state A/B of the chosen candidate and append its judged entry.
          if (!request.candidate) throw new Error("Choose the settings candidate to measure.");
          return { progress: orvletEngineTuningProgressSchema.parse(await ask("tuneAB", { model, tuningCandidate: request.candidate })) };
        case "canary":
          // Row 2763: re-run the adopted setting against the arm measured at adoption time.
          return { progress: orvletEngineTuningProgressSchema.parse(await ask("tuneCanary", { model })) };
        case "taskTune":
        case "taskPresets":
        case "taskPresetRemove":
          // The settings service owns the preset store and runs `taskSearch` for these.
          throw new Error("Task presets are handled by the Host settings service.");
        case "taskSearch": {
          // Row 2927: one task kind's staged knob search on the loaded model (specs/task-knob-tuning.md).
          // A warm-up suite run pays first-use kernel compilation before anything is timed.
          if (!request.task) throw new Error("Choose the task kind to tune.");
          const category = TASK_SUITE_CATEGORIES[request.task];
          const budgetSeconds = Math.round((request.taskBudgetMinutes ?? DEFAULT_TASK_TUNING_BUDGET_MINUTES) * 60);
          const long = async (method: string, params: Record<string, unknown>, seconds: number): Promise<unknown> => {
            const value = await entry.process.request(method, params, { timeoutMs: seconds * 1000 });
            if (current !== entry) throw new Error("The Engine restarted during tuning; this result is stale.");
            return value;
          };
          await long("qualityRun", { model, qualityCategory: category, qualityConfig: JSON.stringify({ profile: "full" }), runs: 1 }, 600);
          return {
            taskSearch: await long("qualitySearch", { model, qualityCategory: category, qualityBudgetSeconds: budgetSeconds,
              qualityRepeats: 2, qualityTolerance: 0, qualityThinking: false, qualityThinkingBudget: false, runs: 1 }, budgetSeconds + 600),
          };
        }
        case "status":
          return { progress: orvletEngineTuningProgressSchema.parse(await ask("tuneStatus")) };
        case "result":
          return { progress: orvletEngineTuningProgressSchema.parse(await ask("tuneResult", { model })) };
        case "cancel": {
          const value = await ask("tuneCancel");
          return { cancelled: typeof value === "object" && value !== null && "cancelled" in value && value.cancelled === true };
        }
        case "revert": {
          const value = await ask("tuneRevert", { model });
          return { reverted: typeof value === "object" && value !== null && "reverted" in value && value.reverted === true };
        }
        case "sampling": {
          const sampling = orvletEngineSampledValueSchema.array().parse(await ask("samplingDefaults", { model }));
          const listed = orvletEngineModelSchema.array().safeParse(await ask("listModels", { refresh: false }));
          const folder = listed.success ? listed.data.find((item) => item.id === model)?.path : undefined;
          const card = folder ? await readModelCardFromFolder(folder).catch(() => undefined) : undefined;
          return { sampling, ...(card && Object.keys(card).length > 0 ? { card } : {}) };
        }
      }
    },
    async cancelMTPDepth(tuningId) {
      if (!current) return false;
      const entry = current;
      const value = await entry.process.request("cancelMTPDepth", { id: tuningId }, { timeoutMs: 5_000 });
      return current === entry && typeof value === "object" && value !== null &&
        "cancelled" in value && value.cancelled === true;
    },
    async benchmark(settings) {
      if (!current) throw new Error("The Orvlet Engine is not running. Load a model first.");
      const entry = current;
      const result = await entry.process.request("benchmark", settings, { timeoutMs: BENCHMARK_TIMEOUT_MS });
      if (current !== entry) throw new Error("The Engine restarted during the benchmark; its results are stale.");
      const parsed = orvletEngineBenchmarkReceiptSchema.safeParse(result);
      if (!parsed.success) throw new Error("The Orvlet Engine returned a benchmark receipt Orvlet cannot read.");
      const status = await entry.process.request("status", undefined, { timeoutMs: 5_000 }).catch(() => undefined);
      return { state: status === undefined ? state : await withStatus(entry, status), receipt: parsed.data };
    },
    async quantizationMatrix(request) {
      if (!current) throw new Error("The Orvlet Engine is not running. Start it before comparing quantizations.");
      const entry = current;
      if (!entry.process.capabilities.includes("quantization-matrix")) {
        throw new Error("This engine cannot compare quantizations. Update Orvlet to compare them.");
      }
      const result = await entry.process.request("quantizationMatrix", { ...request },
        { timeoutMs: QUANTIZATION_MATRIX_TIMEOUT_MS });
      if (current !== entry) throw new Error("The Engine restarted during the comparison; its results are stale.");
      const parsed = orvletEngineQuantizationMatrixReceiptSchema.safeParse(result);
      if (!parsed.success) throw new Error("The Orvlet Engine returned a quantization comparison Orvlet cannot read.");
      const status = await entry.process.request("status", undefined, { timeoutMs: 5_000 }).catch(() => undefined);
      return { state: status === undefined ? state : await withStatus(entry, status), receipt: parsed.data };
    },
    async unload(model) {
      if (!current) return state;
      const entry = current;
      const params = model?.trim() ? { model: model.trim() } : undefined;
      return withStatus(entry, await entry.process.request("unload", params, { timeoutMs: 60_000 }));
    },
    async cancelLoad(model) {
      if (!current) return state;
      const entry = current;
      if (!entry.process.capabilities.includes("load-progress")) {
        throw new Error("This engine cannot cancel a load. Update Orvlet to cancel loads.");
      }
      await entry.process.request("cancelLoad", model ? { model } : undefined, { timeoutMs: 5_000 });
      return state;
    },
    async refreshStatus() {
      if (!current) return state;
      const entry = current;
      try {
        return await withStatus(entry, await entry.process.request("status", undefined, { timeoutMs: 5_000 }));
      } catch {
        return state;
      }
    },
    async reconfigure() {
      if (!current) return;
      const entry = current;
      try {
        await configureCurrentOptions(entry);
      } catch (error) {
        options.logger.warn(`[orvlet-engine] configure failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
    async library(method, params) {
      const entry = await ensureStarted(false);
      const result = await entry.process.request(method, params, { timeoutMs: (method === "reloadChatTemplate" || method === "modelSignature") ? LOAD_TIMEOUT_MS : LIBRARY_TIMEOUT_MS });
      if (method === "modelSignature" && current?.generation !== entry.generation) throw new Error("The engine changed during signature verification. Inspect it again.");
      if (method === "modelDetails") {
        if (current?.generation !== entry.generation) throw new Error("The engine changed while model details were loading. Inspect the model again.");
        if (result && typeof result === "object" && !Array.isArray(result)) {
          return { ...result, measuredPlanGeneration: entry.generation };
        }
      }
      if (method === "listDownloads" || method === "removeDownload" || method === "pauseAllDownloads") {
        const parsed = orvletEngineDownloadSchema.array().safeParse(result);
        if (parsed.success && current?.generation === entry.generation) publishDownloads(parsed.data);
      }
      return result;
    },
    async pauseAllDownloads() {
      if (!current) return;
      await current.process.request("pauseAllDownloads", undefined, { timeoutMs: 10_000 });
    },
    async warmCache(request) {
      if (!current) throw new Error("The Orvlet Engine is not running. Load a model first.");
      const entry = current;
      const receipt = await warmEngineCache(entry.process.port, entry.token, request);
      if (current?.generation !== entry.generation) throw new Error("The engine changed while warming the cache. Retry on the current engine.");
      return receipt;
    },
    async draftReadAhead(request) {
      if (options.env[ORVLET_READ_AHEAD_ENV] === "0") throw new Error("Draft read-ahead is turned off for this instance (ORVLET_READ_AHEAD=0).");
      if (!current) throw new Error("The Orvlet Engine is not running. Load a model first.");
      const entry = current;
      const receipt = await draftEngineReadAhead(entry.process.port, entry.token, request);
      if (current?.generation !== entry.generation) throw new Error("The engine changed during the draft read-ahead. Retry on the current engine.");
      return receipt;
    },
    async clearMLXBufferCache() {
      const entry = current;
      if (!entry) return undefined;
      const value = await entry.process.request("clearMLXBufferCache", undefined, { timeoutMs: 120_000 });
      if (current !== entry || current.generation !== entry.generation)
        throw new Error("The engine changed while clearing its MLX buffer cache.");
      const result = orvletEngineBufferCacheClearSchema.parse(value);
      return result;
    },
    async resetDraftHeadSelfTraining(model) {
      const entry = current;
      if (entry) {
        const value = await entry.process.request(
          "resetDraftHeadSelfTraining",
          model ? { model } : undefined,
          { timeoutMs: 30_000 },
        );
        if (current !== entry || current.generation !== entry.generation) {
          throw new Error("The engine changed while clearing learned draft-head data.");
        }
        const reset = orvletEngineDraftHeadResetSchema.parse(value);
        const nextState = reset.status ? await withStatus(entry, reset.status) : state;
        return { state: nextState, reset };
      }
      // Engine is stopped: remove learned artifacts under `{stateDirectory}/draft-heads` without
      // starting the engine or touching `modelsDirectory`.
      const engineOpts = await options.engineOptions();
      const stateDirectory = engineOpts.stateDirectory?.trim();
      if (!stateDirectory) {
        return { state, reset: { removedArtifacts: 0, clearedSamples: 0 } };
      }
      const draftHeadsDir = join(stateDirectory, "draft-heads");
      let removedArtifacts = 0;
      let clearedSamples = 0;
      try {
        const entries = await readdir(draftHeadsDir, { withFileTypes: true });
        for (const item of entries) {
          const itemPath = join(draftHeadsDir, item.name);
          if (model) {
            if (!item.isDirectory()) continue;
            try {
              const rawManifest = await readFile(join(itemPath, "manifest.json"), "utf8");
              const parsed = JSON.parse(rawManifest) as { modelId?: unknown; checkpointIdentity?: unknown };
              if (parsed.modelId !== model && parsed.checkpointIdentity !== model) continue;
            } catch {
              continue;
            }
          }
          if (item.isDirectory()) {
            try {
              const rawCorpus = await readFile(join(itemPath, "corpus.json"), "utf8");
              const corpus = JSON.parse(rawCorpus) as { samples?: unknown };
              if (Array.isArray(corpus.samples)) clearedSamples += corpus.samples.length;
            } catch {
              // Corpus file may not exist yet or may be unreadable; still remove the checkpoint directory.
            }
          }
          await rm(itemPath, { recursive: true, force: true });
          removedArtifacts += 1;
        }
      } catch {
        // Directory does not exist yet: nothing stored to clear.
      }
      return { state, reset: { removedArtifacts, clearedSamples } };
    },
    async bandwidthReference() {
      const entry = current;
      if (!entry) throw new Error("The Orvlet Engine is not running. Load a model and generate, then measure.");
      if (!entry.process.capabilities.includes("bandwidth-reference")) {
        throw new Error("This Orvlet Engine cannot measure a reference read. Restart it after updating Orvlet.");
      }
      const value = await entry.process.request("bandwidthReference", undefined, { timeoutMs: 120_000 });
      if (current?.generation !== entry.generation) throw new Error("The engine changed while measuring. Measure again.");
      return orvletEngineBandwidthReferenceSchema.parse(value);
    },
    async importCoreMLArtifact(source, name) {
      const reason = await unavailable();
      if (reason) throw new Error(reason);
      if (!options.executablePath) throw new Error("This build does not include the Orvlet Engine.");
      return importCoreMLArtifact({
        executablePath: options.executablePath,
        registry: options.artifactRegistry,
        source,
        env: await engineEnvironment(),
        ...(name ? { name } : {}),
      });
    },
    async gpuCapture(directory) {
      const entry = current;
      if (!entry) throw new Error("The Orvlet Engine is not running. Load an MLX model, then capture.");
      if (!entry.process.capabilities.includes("gpu-capture")) {
        throw new Error("The running Orvlet Engine was started without GPU capture. Turn on Allow GPU capture, then stop and start the engine.");
      }
      await entry.process.request("gpuCapture", { directory }, { timeoutMs: 15_000 });
    },
    async gpuCaptureCancel() {
      const entry = current;
      if (!entry) return false;
      const value = await entry.process.request("gpuCaptureCancel", undefined, { timeoutMs: 15_000 });
      return typeof value === "object" && value !== null && (value as { cancelled?: unknown }).cancelled === true;
    },
    async requestFlow(requestId) {
      const entry = current;
      if (!entry) throw new Error("The Orvlet Engine is not running; it keeps request flows only while it runs.");
      if (!entry.process.capabilities.includes("request-flow")) {
        throw new Error("This Orvlet Engine does not report request flows. Restart it after updating Orvlet.");
      }
      const value = await entry.process.request("requestFlow", { requestId }, { timeoutMs: 15_000 });
      return orvletEngineRequestFlowSchema.parse(value);
    },
    async requestFlowArm() {
      const entry = current;
      if (!entry) throw new Error("The Orvlet Engine is not running. Load an MLX model, then measure.");
      if (!entry.process.capabilities.includes("request-flow")) {
        throw new Error("This Orvlet Engine cannot measure model stages. Restart it after updating Orvlet.");
      }
      const value = await entry.process.request("requestFlowArm", undefined, { timeoutMs: 15_000 });
      return orvletEngineRequestFlowStatusSchema.parse(value);
    },
    async requestFlowCancel() {
      const entry = current;
      if (!entry) return false;
      const value = await entry.process.request("requestFlowCancel", undefined, { timeoutMs: 15_000 });
      return typeof value === "object" && value !== null && (value as { cancelled?: unknown }).cancelled === true;
    },
    async clearCache(partition) {
      if (!current) return undefined;
      const result = (await current.process.request("clearCache", partition ? { id: partition } : undefined, {
        timeoutMs: 10_000,
      })) as { cleared?: unknown; tokens?: unknown } | undefined;
      const cleared = typeof result?.cleared === "number" ? result.cleared : 0;
      const tokens = typeof result?.tokens === "number" ? result.tokens : 0;
      return { cleared, tokens };
    },
    async apiKeys(method, params) {
      if (!current) return undefined;
      return current.process.request(method, params, { timeoutMs: 15_000 });
    },
    async flintCheckpoints(update) {
      const entry = current;
      if (!entry) return null;
      try {
        const value = await entry.process.request("flintCheckpoints", update ? { flintCheckpoints: update } : undefined, { timeoutMs: 15_000 });
        return orvletEngineFlintCheckpointsSchema.parse(value);
      } catch (error) {
        // A model that is not Flint keeps no checkpoints: that is "none", not a failure.
        if (/not a Flint model/u.test(error instanceof Error ? error.message : String(error))) return null;
        throw error;
      }
    },
    async setPromptCacheKey(key) {
      if (!current) return undefined;
      return current.process.request("promptCacheKeySet", { promptCacheKey: key }, { timeoutMs: 30_000 });
    },
    onRunning(listener) {
      runningListeners.add(listener);
      return () => runningListeners.delete(listener);
    },
    onKeyUsed(listener) {
      keyUsedListeners.add(listener);
      return () => keyUsedListeners.delete(listener);
    },
    onApiTools(listener) {
      apiToolsListeners.add(listener);
      return () => apiToolsListeners.delete(listener);
    },
    async apiToolsResult(result) {
      if (!current) return;
      await current.process.request("apiToolsResult", { apiToolsResult: result }, { timeoutMs: 10_000 });
    },
    onApiVideos(listener) {
      apiVideosListeners.add(listener);
      return () => apiVideosListeners.delete(listener);
    },
    async apiVideosResult(result) {
      if (!current) return;
      await current.process.request("apiVideosResult", { apiVideosResult: result }, { timeoutMs: 10_000 });
    },
    async lanSharing(method, params) {
      const entry = method === "lanSharingStart" ? await ensureStarted(true) : current;
      if (!entry) return undefined;
      return entry.process.request(method, params, { timeoutMs: 15_000 });
    },
    async dispose() {
      disposed = true;
      const entry = current ?? (starting ? await starting.catch(() => null) : null);
      if (!entry) return;
      // With "Keep the Orvlet Engine running after Orvlet quits" on, a kept engine is left to its keeper;
      // a daemon started with `orvlet engine up` is always left running (its owner is the command line).
      if (entry.process.detach && (entry.process.keepOnQuit === true || options.keepRunningOnQuit?.())) {
        await entry.process.detach();
      } else await entry.process.stop();
    },
  };
}

/**
 * The options Main hands the engine in `hello` and `configure` (shared with the CLI's engine daemon,
 * `@orvlet/shared/orvlet-engine-options`).
 */
export { buildOrvletEngineOptions } from "@orvlet/shared/orvlet-engine-options";

export { answerOrvletEngineRequest } from "./orvletEngineRequests.js";
