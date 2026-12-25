import type { OrvletEngineExampleRequest, OrvletEngineExampleResult } from "@orvlet/shared/orvlet-engine-api";
import type { OrvletEngineCacheAction, OrvletEngineCacheResult, OrvletEngineUpgradeReview } from "@orvlet/shared/orvlet-engine";
import {
  type OrvletEngineBandwidthReference,
  type OrvletEngineBufferCacheClear,
  type OrvletEngineCoreMLArtifactImport,
  type OrvletEngineDraftHeadReset,
} from "@orvlet/shared/orvlet-engine";
import type { OrvletEngineTuningRequest, OrvletEngineTuningView } from "@orvlet/shared/orvlet-engine-tuning";
import {
  kvCacheBytesPerToken,
  type ModelSignatureRequest,
  type ModelSignatureView,
} from "@orvlet/shared";
import type { OrvletEngineRequestFlow } from "@orvlet/shared/orvlet-engine-monitor";
import type { AgentLauncherProtocol, AgentLauncherTargetId } from "@orvlet/shared/agent-launchers";
import type {
  OrvletEngineDraftReceipt,
  OrvletEngineDraftRequest,
  OrvletEngineQuantizationMatrixReceipt,
  OrvletEngineQuantizationMatrixRequest,
  OrvletEngineWarmRequest,
  OrvletEngineWarmReceipt,
} from "@orvlet/shared/orvlet-engine";
/**
 * The Host's view of this instance's Orvlet Engine (specs/orvlet-engine.md). Main owns the engine
 * process; a desktop Host reaches it through a private message bridge. Other hosts (remote, web)
 * have no engine and leave the port out.
 */
import type { OrvletEngineUsage } from "@orvlet/shared/orvlet-engine-usage";
import type {
  OrvletEngineDownload,
  OrvletEngineDownloadPlan,
  OrvletEngineEndpoint,
  OrvletEngineModel,
  OrvletEngineModelDetails,
  OrvletEngineModelFormat,
  OrvletEngineModelHubSource,
  OrvletEngineSearchResult,
  OrvletEngineSupervisorState,
  HostOrvletEngineAgentLauncherCredential,
} from "@orvlet/shared/orvlet-engine";
import type { OrvletAgentKeySummary } from "@orvlet/shared/orvlet-engine-agent-keys";
import type { OrvletEngineMonitorSnapshot } from "@orvlet/shared/orvlet-engine-monitor";
import type { OrvletEngineApiKey, OrvletEngineApiSnapshot } from "@orvlet/shared/orvlet-engine-api";
import type {
  OrvletEngineLanPasskeyAuthenticationOptions,
  OrvletEngineLanPasskeyCredential,
  OrvletEngineLanPasskeyFinishAuthentication,
  OrvletEngineLanPasskeyFinishRegistration,
  OrvletEngineLanPasskeyRegistrationOptions,
  OrvletEngineLanPasskeySessionResult,
  OrvletEngineLanPasskeyStatus,
  OrvletEngineLanNamedKeyCreate,
  OrvletEngineLanStartRequest,
  OrvletEngineLanView,
} from "@orvlet/shared/orvlet-engine-lan";
import type {
  OrvletEngineApiKeyCreate,
  OrvletEngineApiKeysPort,
  OrvletEngineApiKeysView,
} from "@orvlet/shared/orvlet-engine-api-keys";
import type {
  OrvletEngineBenchmarkReceipt,
  OrvletEngineBenchmarkSettings,
  OrvletEngineMtpTuneRequest,
  OrvletEngineMtpTuneReceipt,
  OrvletEngineDraftTreeCalibration,
  OrvletEngineLoadOptions,
} from "@orvlet/shared/orvlet-engine-runtime";
import type {
  OrvletEngineTopologyTuneRequest,
  OrvletEngineTopologyTuneReceipt,
} from "@orvlet/shared/orvlet-engine";
import { flintClientLimits } from "@orvlet/shared/agent-launchers";
import type { DiscoveredModel } from "./providerModelDiscoveryTypes.js";
import type {
  OrvletChatTemplateAction,
  OrvletChatTemplateEdit,
  OrvletChatTemplateResult,
} from "@orvlet/shared/orvlet-engine-templates";

import type { MemoryLeaseHostRequest, MemoryLeaseHostResult } from "@orvlet/shared/memory-lease-broker";

export interface OrvletEnginePort {
  modelSignature?(request: ModelSignatureRequest): Promise<ModelSignatureView>;
  /** Read only; never starts the Engine or returns its access token. */
  apiSnapshot?(): Promise<OrvletEngineApiSnapshot>;
  /** Explicit user disclosure, refused when the captured process epoch no longer matches. */
  apiExample?(epoch: string, request: OrvletEngineExampleRequest): Promise<OrvletEngineExampleResult>;
  cacheAction?(request: OrvletEngineCacheAction): Promise<OrvletEngineCacheResult>;
  rotateAccessToken?(expectedEpoch: string): Promise<OrvletEngineApiSnapshot>;
  apiKey?(expectedEpoch: string): Promise<OrvletEngineApiKey>;
  chatTemplate(
    action: OrvletChatTemplateAction,
    model: string,
    edit?: OrvletChatTemplateEdit,
  ): Promise<OrvletChatTemplateResult>;
  /** Main's view of the engine, refreshed from a running engine; never starts it. */
  state(): Promise<OrvletEngineSupervisorState>;
  /** The engine monitor of a running engine; never starts it (specs/orvlet-engine.md, "Engine monitor"). */
  monitor(logLimit?: number): Promise<OrvletEngineMonitorView>;
  /** Starts the engine when needed and returns where a model request reaches it, with its token. */
  endpoint(): Promise<OrvletEngineEndpoint>;
  /**
   * A unified-memory lease before a model request (specs/unified-memory-lease-broker.md). Main's
   * broker may wait for another engine to drain; it never throws (fails open as `unprotected`).
   */
  memoryLease?(request: MemoryLeaseHostRequest): Promise<MemoryLeaseHostResult>;
  start(): Promise<OrvletEngineSupervisorState>;
  stop(): Promise<OrvletEngineSupervisorState>;
  /** Models on this Mac the engine found (starts the engine). */
  listModels(refresh?: boolean): Promise<readonly OrvletEngineModel[]>;
  load(
    model: string,
    contextTokens?: number,
    options?: OrvletEngineLoadOptions,
  ): Promise<OrvletEngineSupervisorState>;
  unload(model?: string): Promise<OrvletEngineSupervisorState>;
  /** Cancels the chat-model load in progress (specs/orvlet-engine-load-progress.md); never starts the engine. */
  cancelLoad?(model?: string): Promise<OrvletEngineSupervisorState>;
  /** Measures the loaded model (specs/orvlet-engine-runtime-parity.md, "Benchmark"); never starts the engine. */
  benchmark(settings?: OrvletEngineBenchmarkSettings): Promise<OrvletEngineBenchmarkView>;
  /** Measures one Q4_K_M, Q8_0 and BF16 artifact (specs/quantization-matrix-v153-row-1097.md); never starts the engine. */
  quantizationMatrix?(request: OrvletEngineQuantizationMatrixRequest): Promise<OrvletEngineQuantizationMatrixView>;
  tuneMTPDepth?(request: OrvletEngineMtpTuneRequest): Promise<{ readonly state: OrvletEngineSupervisorState; readonly receipt: OrvletEngineMtpTuneReceipt }>;
  cancelMTPDepth?(tuningId: string): Promise<boolean>;
  /** Per-model tuning and sampling-default sources (rows 2303, 2304); never starts the engine. */
  tuning?(request: OrvletEngineTuningRequest): Promise<OrvletEngineTuningView>;
  /** EAGLE-3 draft-tree Calibrate (specs/orvlet-engine-dynamic-draft-trees.md); never starts the engine. */
  calibrateDraftTree?(model: string): Promise<{ readonly state: OrvletEngineSupervisorState; readonly receipt: OrvletEngineDraftTreeCalibration }>;
  /** Measured GGUF CPU/Metal layer map sweep on the loaded model (row 1275); never starts the engine. */
  tuneGGUFTopology?(request: OrvletEngineTopologyTuneRequest): Promise<{ readonly state: OrvletEngineSupervisorState; readonly receipt: OrvletEngineTopologyTuneReceipt }>;
  cancelGGUFTopology?(tuningId: string): Promise<boolean>;
  /** Model library (specs/orvlet-engine.md, "Model library, Browse and Downloads"). */
  searchModels(query: OrvletEngineModelSearch): Promise<readonly OrvletEngineSearchResult[]>;
  modelDetails(
    repository: string,
    format: OrvletEngineModelFormat,
    source: OrvletEngineModelHubSource,
  ): Promise<OrvletEngineModelDetails>;
  listDownloads(): Promise<readonly OrvletEngineDownload[]>;
  startDownload(request: OrvletEngineDownloadRequest): Promise<OrvletEngineDownload>;
  controlDownload(
    action: "pause" | "resume" | "cancel",
    downloadId: string,
  ): Promise<OrvletEngineDownload>;
  removeDownload(downloadId: string): Promise<readonly OrvletEngineDownload[]>;
  /** Deletes a model from Orvlet's own models folder; returns the refreshed Library. */
  deleteModel(model: string): Promise<readonly OrvletEngineModel[]>;
  /** Row 2666: previous revisions kept on disk, and clearing them; absent on older hosts. */
  modelBackups?(): Promise<import("@orvlet/shared/orvlet-engine").OrvletEngineModelBackups>;
  clearModelBackups?(): Promise<import("@orvlet/shared/orvlet-engine").OrvletEngineModelBackups>;
  /** Row 2666: the last background check, and running one now. */
  modelUpgrades?(): Promise<import("@orvlet/shared/orvlet-engine").OrvletEngineModelUpgrades>;
  checkModelUpgrades?(): Promise<import("@orvlet/shared/orvlet-engine").OrvletEngineModelUpgrades>;
  /** Row 2666: downloads a newer revision beside the installed one and swaps it after verification. */
  reviewModelUpgrade?(model: string): Promise<OrvletEngineUpgradeReview>;
  upgradeModel?(request: {
    repository: string;
    folder: string;
    installedRevision?: string;
    reviewedModelId?: string;
    format: OrvletEngineModelFormat;
    revision?: string;
    source?: OrvletEngineModelHubSource;
    expectedRevision?: string;
    acceptCompanionLicense?: string;
  }): Promise<OrvletEngineDownload>;
  /** Row 2666: points an upgraded model back at its previous revision. */
  rollbackModel?(folder: string): Promise<readonly OrvletEngineModel[]>;
  /**
   * Drops the running engine's kept prompt caches, all or one partition id (Engine page, Clear
   * cache; specs/orvlet-engine-cache-and-reasoning.md). Never starts the engine.
   */
  warmCache?(request: OrvletEngineWarmRequest): Promise<OrvletEngineWarmReceipt>;
  /**
   * Row 2142: prefills the message being typed up to its last whitespace; never starts the engine and
   * never generates a token. An engine that cannot read ahead has no method.
   */
  draftReadAhead?(request: OrvletEngineDraftRequest): Promise<OrvletEngineDraftReceipt>;
  /** Explicit buffer-only clear; never starts or unloads the Engine. */
  clearMLXBufferCache?(): Promise<OrvletEngineBufferCacheClear>;
  /** Row 2765: clear learned draft-head corpus and artifacts without touching base model weights. Never starts the engine. */
  resetDraftHeadSelfTraining?(model?: string): Promise<{
    readonly state: OrvletEngineSupervisorState;
    readonly reset: OrvletEngineDraftHeadReset;
  }>;
  /** Row 1110: the controlled reference read on the running, idle engine. Never starts the engine. */
  bandwidthReference?(): Promise<OrvletEngineBandwidthReference>;
  /** Row 2473: import a prebuilt Neural Engine artifact after compile, parity and placement checks. */
  importCoreMLArtifact?(source: string, name?: string): Promise<OrvletEngineCoreMLArtifactImport>;
  /** Row 1346: arms one Metal GPU capture into an existing absolute folder. Never starts the engine. */
  armGpuCapture?(directory: string): Promise<void>;
  /** Cancels an armed or running GPU capture; false when there was none. */
  cancelGpuCapture?(): Promise<boolean>;
  /** Row 1591: a recent request's measured flow from the running engine. Never starts the engine. */
  requestFlow?(requestId: string): Promise<OrvletEngineRequestFlow>;
  /** Row 1591: measures the model stages of the next request. Never starts the engine. */
  armRequestFlow?(): Promise<void>;
  /** Disarms a measurement no request has taken yet; false when none was armed. */
  cancelRequestFlow?(): Promise<boolean>;
  clearCache?(partition?: string): Promise<{ readonly cleared: number; readonly tokens: number }>;
  /**
   * LAN model sharing (specs/orvlet-engine-lan-sharing.md). `lanSharing` never starts the engine;
   * `startLanSharing` does (the user turned sharing on). `lanKey` is only for Copy key.
   */
  lanSharing(): Promise<OrvletEngineLanView>;
  startLanSharing(request: OrvletEngineLanStartRequest): Promise<OrvletEngineLanView>;
  stopLanSharing(): Promise<OrvletEngineLanView>;
  regenerateLanKey(): Promise<OrvletEngineLanView>;
  /** A further named key (row 2369); its text is in `key`, once. */
  addLanNamedKey(create: OrvletEngineLanNamedKeyCreate): Promise<{ view: OrvletEngineLanView; key: string }>;
  /** Revokes one named key on its own. */
  revokeLanNamedKey(name: string): Promise<OrvletEngineLanView>;
  lanKey(passkeySessionToken?: string): Promise<string>;
  /** Passkey gating for LAN sharing (row 1515, wave 4); optional on older Hosts. */
  lanPasskeyStatus?(): Promise<OrvletEngineLanPasskeyStatus | null>;
  lanPasskeySetEnabled?(enabled: boolean): Promise<OrvletEngineLanPasskeyStatus | null>;
  lanPasskeyBeginRegistration?(label: string): Promise<OrvletEngineLanPasskeyRegistrationOptions>;
  lanPasskeyFinishRegistration?(input: OrvletEngineLanPasskeyFinishRegistration): Promise<OrvletEngineLanPasskeyCredential>;
  lanPasskeyBeginAuthentication?(): Promise<OrvletEngineLanPasskeyAuthenticationOptions>;
  lanPasskeyFinishAuthentication?(input: OrvletEngineLanPasskeyFinishAuthentication): Promise<OrvletEngineLanPasskeySessionResult>;
  lanPasskeyRevokeCredential?(credentialId: string): Promise<OrvletEngineLanPasskeyStatus | null>;
  lanPasskeyRevokeSession?(sessionId: string): Promise<OrvletEngineLanPasskeyStatus | null>;
  lanPasskeyGenerateRecoveryCode?(): Promise<string>;
  lanPasskeyRedeemRecoveryCode?(code: string): Promise<OrvletEngineLanPasskeySessionResult>;
  /** HTTPS: a new certificate (a running HTTPS share restarts with it), and the certificate's PEM. */
  regenerateLanCertificate(): Promise<OrvletEngineLanView>;
  lanCertificate(): Promise<string>;
  /**
   * Named API keys (specs/orvlet-engine-api-keys.md). None of these starts the engine. The key's
   * text is only in `createApiKey`'s answer.
   */
  apiKeys(): Promise<OrvletEngineApiKeysView>;
  createApiKey(request: OrvletEngineApiKeyCreate): Promise<{ readonly view: OrvletEngineApiKeysView; readonly key: string }>;
  revokeApiKey(id: string): Promise<OrvletEngineApiKeysView>;
  setApiKeysPort(port: OrvletEngineApiKeysPort): Promise<OrvletEngineApiKeysView>;
  resetApiKeyTools(id: string): Promise<OrvletEngineApiKeysView>;
  /** Safe summaries only; plaintext is returned only by explicit operations below. */
  agentLauncherKeys(): Promise<OrvletAgentKeySummary[]>;
  /** Target key and running-model gateway for a Launch or Check; never starts the Engine. */
  agentLauncherKeyForLaunch(input: { targetId: AgentLauncherTargetId; model: string; protocol: AgentLauncherProtocol }): Promise<HostOrvletEngineAgentLauncherCredential>;
  /** Target key at the configured fixed gateway for Set up; never starts the Engine. */
  agentLauncherKeyForSetup(input: { targetId: AgentLauncherTargetId }): Promise<HostOrvletEngineAgentLauncherCredential>;
  /** Explicit Copy key only. */
  agentLauncherKeyCopy(id: string): Promise<string>;
  /** Revokes the key and updates the running Engine's hash-only allowlist. */
  agentLauncherKeyRevoke(id: string): Promise<void>;
}

/** Main's state after a benchmark, and its receipt. */
export interface OrvletEngineBenchmarkView {
  readonly state: OrvletEngineSupervisorState;
  readonly receipt: OrvletEngineBenchmarkReceipt;
}

/** Main's state after a quantization comparison, and its receipt. */
export interface OrvletEngineQuantizationMatrixView {
  readonly state: OrvletEngineSupervisorState;
  readonly receipt: OrvletEngineQuantizationMatrixReceipt;
}

/** Main's state and, when the engine runs, its monitor snapshot. */
export interface OrvletEngineMonitorView {
  readonly state: OrvletEngineSupervisorState;
  readonly snapshot?: OrvletEngineMonitorSnapshot;
  /** Requests per hour from the engine log (Model library → Engine, Usage); also while stopped. */
  readonly usage?: OrvletEngineUsage;
}

export interface OrvletEngineModelSearch {
  readonly source: OrvletEngineModelHubSource;
  readonly query: string;
  readonly format: OrvletEngineModelFormat;
  readonly author?: string;
  readonly task?: string;
  readonly sort?: "downloads" | "likes" | "lastModified" | "trendingScore";
}

export interface OrvletEngineDownloadRequest {
  readonly runPlan?: OrvletEngineDownloadPlan;
  readonly source: OrvletEngineModelHubSource;
  readonly repository: string;
  readonly format: OrvletEngineModelFormat;
  readonly variant?: string;
  /** A GGUF variant's vision projector comes with it (row 2457). */
  readonly withProjector?: boolean;
  /** The exact Hub file paths the user picked (row 2457); a variant's required files always stay. */
  readonly files?: readonly string[];
  /** The license id the user accepted, for licenses that need acceptance. */
  readonly acceptLicense?: string;
  readonly acceptCompanionLicense?: string;
  readonly expectedRevision?: string;
  /** One pinned 40-hex Hub commit (Flint, row 2131); an unavailable pin fails instead of using another. */
  readonly revision?: string;
}

/** GGUF models get this context unless loaded with another (llama.cpp allocates it whole). */
const GGUF_DEFAULT_CONTEXT = 32_768;

/** An engine catalog entry as a discovered model for Fetch models and Local models. */
export function discoveredModelFromEngine(
  model: OrvletEngineModel,
  loaded?: { id: string; contextTokens: number },
): DiscoveredModel {
  const trained =
    typeof model.contextTokens === "number" && model.contextTokens > 0
      ? model.contextTokens
      : undefined;
  const serving =
    loaded?.id === model.id
      ? loaded.contextTokens
      : trained && model.format === "gguf"
        ? Math.min(trained, GGUF_DEFAULT_CONTEXT)
        : trained;
  const kvPerToken =
    typeof model.kvBytesPerToken === "number" && model.kvBytesPerToken > 0
      ? model.kvBytesPerToken
      : kvCacheBytesPerToken({
          layers: model.layers ?? undefined,
          kvHeads: model.kvHeads ?? undefined,
          keyLength: model.headSize ?? undefined,
        });
  return {
    modelId: model.id,
    displayName: model.name,
    ...(serving ? { contextWindow: serving } : {}),
    // A Flint model's generation budget stays inside the context it is served with (row 2194).
    ...(serving && model.kind !== "embedding" && /flint/iu.test(model.id) ? { maxOutputTokens: flintClientLimits(serving).output } : {}),
    ...(trained && serving && trained > serving ? { maxContextWindow: trained } : {}),
    ...(model.sizeBytes > 0 ? { sizeBytes: model.sizeBytes } : {}),
    ...(kvPerToken ? { kvCacheBytesPerToken: kvPerToken } : {}),
    loaded: loaded?.id === model.id,
    kind: model.kind === "embedding" ? "embedding" : "chat",
    // The engine constrains every chat model's answer to a JSON Schema on request.
    ...(model.kind === "embedding" ? {} : { supportsJsonSchemaOutput: true }),
    // Thinking can be switched on per request, and ended early by Stop thinking
    // (specs/orvlet-engine-cache-and-reasoning.md).
    ...(model.kind === "chat" && model.capabilities?.includes("reasoning")
      ? { supportsReasoning: true }
      : {}),
    // Images are accepted for any chat model the engine lists with `vision` (MLX vision loader or
    // GGUF with a discovered sibling `mmproj*.gguf` projector via llama.cpp mtmd; specs/orvlet-engine-vision.md).
    ...(model.kind === "chat"
      ? {
          supportsImage: model.capabilities?.includes("vision") === true,
          // Audio input: a Gemma 4 Unified MLX checkpoint with audio (specs/orvlet-engine-audio-input.md).
          supportsAudio: model.format !== "gguf" && model.capabilities?.includes("audio") === true,
        }
      : {}),
    // Native tool calling only where the engine accepts tools: a model whose chat template renders
    // them (specs/orvlet-engine.md, `supports_tools`). Any other chat model runs agent tasks through
    // Text tool calls. An older engine that lists no capabilities leaves it to the catalog rules.
    ...(model.kind === "chat" && model.capabilities
      ? { supportsToolCall: model.capabilities.includes("tools") }
      : {}),
  };
}
