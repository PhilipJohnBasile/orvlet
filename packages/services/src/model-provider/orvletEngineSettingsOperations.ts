import { createOrvletEngineDesktopOperations, type OrvletEngineDesktopOperations } from "./orvletEngineDesktopOperations.js";
import type { OrvletEngineTuningRequest, OrvletEngineTuningView } from "@orvlet/shared/orvlet-engine-tuning";
import { orvletEngineTaskPresets } from "../task-tuning/orvletEngineTaskPresets.js";
import {
  orvletEngineBandwidthReferenceSchema,
  orvletEngineBufferCacheClearSchema,
  type OrvletEngineBandwidthReference,
  type OrvletEngineBufferCacheClear,
  type OrvletEngineCoreMLArtifactImport,
  type OrvletEngineDownload,
  type OrvletEngineDraftReceipt,
  type OrvletEngineDraftRequest,
  type OrvletEngineModel,
  type OrvletEngineModelDetails,
  type OrvletEngineModelFormat,
  type OrvletEngineModelHubSource,
  type OrvletEngineQuantizationMatrixRequest,
  type OrvletEngineSearchResult,
  type OrvletEngineSupervisorState,
  type OrvletEngineTopologyTuneReceipt,
  type OrvletEngineTopologyTuneRequest,
  type OrvletEngineWarmReceipt,
  type OrvletEngineWarmRequest,
} from "@orvlet/shared/orvlet-engine";
import {
  modelSignatureRequestSchema,
  modelSignatureViewSchema,
  type ModelSignatureRequest,
  type ModelSignatureView,
} from "@orvlet/shared";
import {
  orvletEngineRequestFlowSchema,
  type OrvletEngineRequestFlow,
} from "@orvlet/shared/orvlet-engine-monitor";
import {
  createOrvletEngineRelevanceOperations,
  type OrvletEngineRelevanceOperations,
} from "./orvletEngineRelevance.js";
import {
  createOrvletEngineDraftHeadOperations,
  type OrvletEngineDraftHeadOperations,
} from "./orvletEngineDraftHeadOperations.js";
/**
 * This instance's Orvlet Engine on Settings → Local models and Settings → Model library
 * (specs/orvlet-engine.md). Each call is a user action or a page refresh. Only Start, Load, the
 * model list and the Model library start the engine; source-tagged search and model cards reach only
 * the selected hub because the user asked.
 */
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
  OrvletChatTemplateAction,
  OrvletChatTemplateEdit,
  OrvletChatTemplateResult,
} from "@orvlet/shared/orvlet-engine-templates";
import type {
  OrvletEngineBenchmarkSettings,
  OrvletEngineMtpTuneRequest,
  OrvletEngineMtpTuneReceipt,
  OrvletEngineDraftTreeCalibration,
  OrvletEngineLoadOptions,
} from "@orvlet/shared/orvlet-engine-runtime";
import type {
  OrvletEngineBenchmarkView,
  OrvletEngineDownloadRequest,
  OrvletEngineModelSearch,
  OrvletEngineMonitorView,
  OrvletEnginePort,
  OrvletEngineQuantizationMatrixView,
} from "./orvletEnginePort.js";

export type { OrvletEngineBenchmarkView, OrvletEngineDownloadRequest, OrvletEngineModelSearch, OrvletEngineMonitorView, OrvletEngineQuantizationMatrixView } from "./orvletEnginePort.js";

export interface OrvletEngineSettingsOperations extends OrvletEngineRelevanceOperations, OrvletEngineDraftHeadOperations, OrvletEngineDesktopOperations {
  modelSignature(request: ModelSignatureRequest): Promise<ModelSignatureView>;
  orvletEngineChatTemplate(
    action: OrvletChatTemplateAction,
    model: string,
    edit?: OrvletChatTemplateEdit,
  ): Promise<OrvletChatTemplateResult>;
  getOrvletEngineState(): Promise<OrvletEngineSupervisorState>;
  /** Settings → Model library → Engine: read-only; never starts the engine. */
  getOrvletEngineMonitor(logLimit?: number): Promise<OrvletEngineMonitorView>;
  startOrvletEngine(): Promise<OrvletEngineSupervisorState>;
  stopOrvletEngine(): Promise<OrvletEngineSupervisorState>;
  listOrvletEngineModels(refresh?: boolean): Promise<readonly OrvletEngineModel[]>;
  loadOrvletEngineModel(
    model: string,
    contextTokens?: number,
    options?: OrvletEngineLoadOptions,
  ): Promise<OrvletEngineSupervisorState>;
  unloadOrvletEngineModel(model?: string): Promise<OrvletEngineSupervisorState>;
  /** Settings → Local models → Cancel load (specs/orvlet-engine-load-progress.md). */
  cancelOrvletEngineLoad(model?: string): Promise<OrvletEngineSupervisorState>;
  /** Settings → Local models → Benchmark (specs/orvlet-engine-runtime-parity.md); never starts the engine. */
  benchmarkOrvletEngineModel(
    settings?: OrvletEngineBenchmarkSettings,
  ): Promise<OrvletEngineBenchmarkView>;
  /** Settings → Local models → Quantization trade-offs (specs/quantization-matrix-v153-row-1097.md); never starts the engine. */
  compareOrvletEngineQuantizations(
    request: OrvletEngineQuantizationMatrixRequest,
  ): Promise<OrvletEngineQuantizationMatrixView>;
  tuneOrvletEngineMTPDepth(
    request: OrvletEngineMtpTuneRequest,
  ): Promise<{
    readonly state: OrvletEngineSupervisorState;
    readonly receipt: OrvletEngineMtpTuneReceipt;
  }>;
  cancelOrvletEngineMTPDepth(tuningId: string): Promise<boolean>;
  /** Settings → Local models → Tune for this Mac, and the model-card sampling sources (rows 2303, 2304); never starts the engine. */
  orvletEngineTuning(request: OrvletEngineTuningRequest): Promise<OrvletEngineTuningView>;
  /** Settings → Local models → Calibrate draft trees (specs/orvlet-engine-dynamic-draft-trees.md); never starts the engine. */
  calibrateOrvletEngineDraftTree(model: string): Promise<{
    readonly state: OrvletEngineSupervisorState;
    readonly receipt: OrvletEngineDraftTreeCalibration;
  }>;
  /** Settings → Local models → Recommend layer map (row 1275); never starts the engine. */
  tuneOrvletEngineGGUFTopology(
    request: OrvletEngineTopologyTuneRequest,
  ): Promise<{
    readonly state: OrvletEngineSupervisorState;
    readonly receipt: OrvletEngineTopologyTuneReceipt;
  }>;
  cancelOrvletEngineGGUFTopology(tuningId: string): Promise<boolean>;
  // Settings → Model library (specs/orvlet-engine.md, "Model library, Browse and Downloads").
  searchOrvletEngineModels(
    query: OrvletEngineModelSearch,
  ): Promise<readonly OrvletEngineSearchResult[]>;
  getOrvletEngineModelDetails(
    repository: string,
    format: OrvletEngineModelFormat,
    source: OrvletEngineModelHubSource,
  ): Promise<OrvletEngineModelDetails>;
  listOrvletEngineDownloads(): Promise<readonly OrvletEngineDownload[]>;
  startOrvletEngineDownload(request: OrvletEngineDownloadRequest): Promise<OrvletEngineDownload>;
  controlOrvletEngineDownload(
    action: "pause" | "resume" | "cancel",
    downloadId: string,
  ): Promise<OrvletEngineDownload>;
  removeOrvletEngineDownload(downloadId: string): Promise<readonly OrvletEngineDownload[]>;
  deleteOrvletEngineModel(model: string): Promise<readonly OrvletEngineModel[]>;
  /** Row 2666: previous revisions kept on disk, and clearing them. */
  listOrvletEngineModelBackups(): Promise<import("@orvlet/shared/orvlet-engine").OrvletEngineModelBackups>;
  clearOrvletEngineModelBackups(): Promise<import("@orvlet/shared/orvlet-engine").OrvletEngineModelBackups>;
  /** Row 2666: the last background model-upgrade check, and running one now. */
  getOrvletEngineModelUpgrades(): Promise<import("@orvlet/shared/orvlet-engine").OrvletEngineModelUpgrades>;
  checkOrvletEngineModelUpgrades(): Promise<import("@orvlet/shared/orvlet-engine").OrvletEngineModelUpgrades>;
  /** Row 2666: upgrades one installed model, keeping its previous revision as the backup. */
  upgradeOrvletEngineModel(request: {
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
  rollbackOrvletEngineModel(folder: string): Promise<readonly OrvletEngineModel[]>;
  /** Engine page → Clear cache: all kept prompt caches, or one partition id. Never starts the engine. */
  warmOrvletEngineCache(request: OrvletEngineWarmRequest): Promise<OrvletEngineWarmReceipt>;
  /**
   * Row 2142: the composer's read-ahead while typing; the running engine prefills the draft's
   * finished words. Never starts the engine, and a failure is the caller's to ignore.
   */
  draftOrvletEngineReadAhead(request: OrvletEngineDraftRequest): Promise<OrvletEngineDraftReceipt>;
  clearOrvletEngineMLXBufferCache(): Promise<OrvletEngineBufferCacheClear>;
  /** Engine page → Measure reference read (row 1110). Never starts the engine. */
  measureOrvletEngineBandwidthReference(): Promise<OrvletEngineBandwidthReference>;
  /** Engine page → Import Neural Engine artifact (row 2473). Never starts the engine. */
  importOrvletEngineCoreMLArtifact(source: string, name?: string): Promise<OrvletEngineCoreMLArtifactImport>;
  /** Engine page → Metal GPU capture (row 1346): capture the next request, or cancel. Never starts the engine. */
  armOrvletEngineGpuCapture(directory: string): Promise<void>;
  cancelOrvletEngineGpuCapture(): Promise<boolean>;
  /**
   * Engine page → Recent requests → Flow (row 1591): one request's measured flow, and measuring the
   * model stages of the next request. Never start the engine.
   */
  getOrvletEngineRequestFlow(requestId: string): Promise<OrvletEngineRequestFlow>;
  armOrvletEngineRequestFlow(): Promise<void>;
  cancelOrvletEngineRequestFlow(): Promise<boolean>;
  clearOrvletEngineCache(
    partition?: string,
  ): Promise<{ readonly cleared: number; readonly tokens: number }>;
  // Settings → Model library → Engine → Share on the local network (specs/orvlet-engine-lan-sharing.md).
  getOrvletEngineLanSharing(): Promise<OrvletEngineLanView>;
  startOrvletEngineLanSharing(request: OrvletEngineLanStartRequest): Promise<OrvletEngineLanView>;
  stopOrvletEngineLanSharing(): Promise<OrvletEngineLanView>;
  regenerateOrvletEngineLanKey(): Promise<OrvletEngineLanView>;
  /** A further named key (row 2369); its text is in `key`, once. */
  addOrvletEngineLanNamedKey(create: OrvletEngineLanNamedKeyCreate): Promise<{ view: OrvletEngineLanView; key: string }>;
  /** Revokes one named key on its own. */
  revokeOrvletEngineLanNamedKey(name: string): Promise<OrvletEngineLanView>;
  /** The LAN key, for Copy key only. While passkey gating is on, a session token is required. */
  getOrvletEngineLanKey(passkeySessionToken?: string): Promise<string>;
  // Passkey gating for LAN sharing (specs/passkey-shared-access-row1515.md, wave 4).
  getOrvletEngineLanPasskeyStatus(): Promise<OrvletEngineLanPasskeyStatus | null>;
  setOrvletEngineLanPasskeyEnabled(enabled: boolean): Promise<OrvletEngineLanPasskeyStatus | null>;
  beginOrvletEngineLanPasskeyRegistration(label: string): Promise<OrvletEngineLanPasskeyRegistrationOptions>;
  finishOrvletEngineLanPasskeyRegistration(input: OrvletEngineLanPasskeyFinishRegistration): Promise<OrvletEngineLanPasskeyCredential>;
  beginOrvletEngineLanPasskeyAuthentication(): Promise<OrvletEngineLanPasskeyAuthenticationOptions>;
  finishOrvletEngineLanPasskeyAuthentication(input: OrvletEngineLanPasskeyFinishAuthentication): Promise<OrvletEngineLanPasskeySessionResult>;
  revokeOrvletEngineLanPasskeyCredential(credentialId: string): Promise<OrvletEngineLanPasskeyStatus | null>;
  revokeOrvletEngineLanPasskeySession(sessionId: string): Promise<OrvletEngineLanPasskeyStatus | null>;
  generateOrvletEngineLanPasskeyRecoveryCode(): Promise<string>;
  redeemOrvletEngineLanPasskeyRecoveryCode(code: string): Promise<OrvletEngineLanPasskeySessionResult>;
  /** HTTPS for sharing: Regenerate certificate, and the certificate (PEM, public) for Export certificate. */
  regenerateOrvletEngineLanCertificate(): Promise<OrvletEngineLanView>;
  getOrvletEngineLanCertificate(): Promise<string>;
  // Settings → Local models → Engine → API keys (specs/orvlet-engine-api-keys.md).
  getOrvletEngineApiKeys(): Promise<OrvletEngineApiKeysView>;
  /** Creates a key; its text is in `key`, shown once. */
  createOrvletEngineApiKey(
    request: OrvletEngineApiKeyCreate,
  ): Promise<{ readonly view: OrvletEngineApiKeysView; readonly key: string }>;
  revokeOrvletEngineApiKey(id: string): Promise<OrvletEngineApiKeysView>;
  setOrvletEngineApiKeysPort(port: OrvletEngineApiKeysPort): Promise<OrvletEngineApiKeysView>;
  /** Clears a key's "Allow for this key" tool rules and unblocks its tool calls. */
  resetOrvletEngineApiKeyTools(id: string): Promise<OrvletEngineApiKeysView>;
}

/** The operations over a Host's engine port; without one (remote, web) every call fails closed. */
export function createOrvletEngineSettingsOperations(
  orvletEngine?: OrvletEnginePort,
): OrvletEngineSettingsOperations {
  const engineUnavailable = () =>
    Promise.reject(new Error("The Orvlet Engine runs only in the Orvlet desktop app on this Mac."));
  if (!orvletEngine) {
    return {
      ...createOrvletEngineRelevanceOperations(),
      ...createOrvletEngineDraftHeadOperations(),
      ...createOrvletEngineDesktopOperations(undefined, engineUnavailable),
      modelSignature: engineUnavailable,
      orvletEngineChatTemplate: engineUnavailable,
      getOrvletEngineState: engineUnavailable,
      getOrvletEngineMonitor: engineUnavailable,
      startOrvletEngine: engineUnavailable,
      stopOrvletEngine: engineUnavailable,
      listOrvletEngineModels: engineUnavailable,
      loadOrvletEngineModel: engineUnavailable,
      unloadOrvletEngineModel: engineUnavailable,
      cancelOrvletEngineLoad: engineUnavailable,
      benchmarkOrvletEngineModel: engineUnavailable,
      compareOrvletEngineQuantizations: engineUnavailable,
      tuneOrvletEngineMTPDepth: engineUnavailable,
      cancelOrvletEngineMTPDepth: engineUnavailable,
      orvletEngineTuning: engineUnavailable,
      calibrateOrvletEngineDraftTree: engineUnavailable,
      tuneOrvletEngineGGUFTopology: engineUnavailable,
      cancelOrvletEngineGGUFTopology: engineUnavailable,
      searchOrvletEngineModels: engineUnavailable,
      getOrvletEngineModelDetails: engineUnavailable,
      listOrvletEngineDownloads: engineUnavailable,
      startOrvletEngineDownload: engineUnavailable,
      controlOrvletEngineDownload: engineUnavailable,
      removeOrvletEngineDownload: engineUnavailable,
      deleteOrvletEngineModel: engineUnavailable,
      listOrvletEngineModelBackups: engineUnavailable,
      clearOrvletEngineModelBackups: engineUnavailable,
      getOrvletEngineModelUpgrades: engineUnavailable,
      checkOrvletEngineModelUpgrades: engineUnavailable,
      upgradeOrvletEngineModel: engineUnavailable,
      rollbackOrvletEngineModel: engineUnavailable,
      clearOrvletEngineCache: engineUnavailable,
      clearOrvletEngineMLXBufferCache: engineUnavailable,
      measureOrvletEngineBandwidthReference: engineUnavailable,
      importOrvletEngineCoreMLArtifact: engineUnavailable,
      armOrvletEngineGpuCapture: engineUnavailable,
      cancelOrvletEngineGpuCapture: engineUnavailable,
      getOrvletEngineRequestFlow: engineUnavailable,
      armOrvletEngineRequestFlow: engineUnavailable,
      cancelOrvletEngineRequestFlow: engineUnavailable,
      warmOrvletEngineCache: engineUnavailable,
      draftOrvletEngineReadAhead: engineUnavailable,
      getOrvletEngineLanSharing: engineUnavailable,
      startOrvletEngineLanSharing: engineUnavailable,
      stopOrvletEngineLanSharing: engineUnavailable,
      regenerateOrvletEngineLanKey: engineUnavailable,
      addOrvletEngineLanNamedKey: engineUnavailable,
      revokeOrvletEngineLanNamedKey: engineUnavailable,
      getOrvletEngineLanKey: engineUnavailable,
      getOrvletEngineLanPasskeyStatus: engineUnavailable,
      setOrvletEngineLanPasskeyEnabled: engineUnavailable,
      beginOrvletEngineLanPasskeyRegistration: engineUnavailable,
      finishOrvletEngineLanPasskeyRegistration: engineUnavailable,
      beginOrvletEngineLanPasskeyAuthentication: engineUnavailable,
      finishOrvletEngineLanPasskeyAuthentication: engineUnavailable,
      revokeOrvletEngineLanPasskeyCredential: engineUnavailable,
      revokeOrvletEngineLanPasskeySession: engineUnavailable,
      generateOrvletEngineLanPasskeyRecoveryCode: engineUnavailable,
      redeemOrvletEngineLanPasskeyRecoveryCode: engineUnavailable,
      regenerateOrvletEngineLanCertificate: engineUnavailable,
      getOrvletEngineLanCertificate: engineUnavailable,
      getOrvletEngineApiKeys: engineUnavailable,
      createOrvletEngineApiKey: engineUnavailable,
      revokeOrvletEngineApiKey: engineUnavailable,
      setOrvletEngineApiKeysPort: engineUnavailable,
      resetOrvletEngineApiKeyTools: engineUnavailable,
    };
  }
  return {
    ...createOrvletEngineRelevanceOperations(orvletEngine),
    ...createOrvletEngineDraftHeadOperations(orvletEngine),
    ...createOrvletEngineDesktopOperations(orvletEngine, engineUnavailable),
    modelSignature: async (request) =>
      modelSignatureViewSchema.parse(
        await (orvletEngine.modelSignature?.(modelSignatureRequestSchema.parse(request)) ??
          engineUnavailable()),
      ),
    orvletEngineChatTemplate: (action, model, edit) =>
      orvletEngine.chatTemplate(action, model, edit),
    getOrvletEngineState: () => orvletEngine.state(),
    getOrvletEngineMonitor: (logLimit) => orvletEngine.monitor(logLimit),
    startOrvletEngine: () => orvletEngine.start(),
    stopOrvletEngine: () => orvletEngine.stop(),
    listOrvletEngineModels: (refresh) => orvletEngine.listModels(refresh),
    loadOrvletEngineModel: (model, contextTokens, options) =>
      orvletEngine.load(model, contextTokens, options),
    unloadOrvletEngineModel: (model) => orvletEngine.unload(model),
    cancelOrvletEngineLoad: (model) => orvletEngine.cancelLoad?.(model) ?? engineUnavailable(),
    benchmarkOrvletEngineModel: (settings) => orvletEngine.benchmark(settings),
    compareOrvletEngineQuantizations: (request) =>
      orvletEngine.quantizationMatrix?.(request) ?? engineUnavailable(),
    tuneOrvletEngineMTPDepth: (request) =>
      orvletEngine.tuneMTPDepth?.(request) ?? engineUnavailable(),
    // Row 2927: task presets live in the Host's store; the engine only runs the search.
    orvletEngineTuning: (request) =>
      request.action === "taskTune" || request.action === "taskPresets" || request.action === "taskPresetRemove"
        ? orvletEngineTaskPresets(request, orvletEngine)
        : orvletEngine.tuning?.(request) ?? engineUnavailable(),
    cancelOrvletEngineMTPDepth: (tuningId) =>
      orvletEngine.cancelMTPDepth?.(tuningId) ?? engineUnavailable(),
    calibrateOrvletEngineDraftTree: (model) =>
      orvletEngine.calibrateDraftTree?.(model) ?? engineUnavailable(),
    tuneOrvletEngineGGUFTopology: (request) =>
      orvletEngine.tuneGGUFTopology?.(request) ?? engineUnavailable(),
    cancelOrvletEngineGGUFTopology: (tuningId) =>
      orvletEngine.cancelGGUFTopology?.(tuningId) ?? engineUnavailable(),
    searchOrvletEngineModels: (query) => orvletEngine.searchModels(query),
    getOrvletEngineModelDetails: (repository, format, source) =>
      orvletEngine.modelDetails(repository, format, source),
    listOrvletEngineDownloads: () => orvletEngine.listDownloads(),
    startOrvletEngineDownload: (request) => orvletEngine.startDownload(request),
    controlOrvletEngineDownload: (action, downloadId) =>
      orvletEngine.controlDownload(action, downloadId),
    removeOrvletEngineDownload: (downloadId) => orvletEngine.removeDownload(downloadId),
    deleteOrvletEngineModel: (model) => orvletEngine.deleteModel(model),
    listOrvletEngineModelBackups: async () =>
      (await orvletEngine.modelBackups?.()) ?? engineUnavailable(),
    clearOrvletEngineModelBackups: async () =>
      (await orvletEngine.clearModelBackups?.()) ?? engineUnavailable(),
    getOrvletEngineModelUpgrades: async () =>
      (await orvletEngine.modelUpgrades?.()) ?? engineUnavailable(),
    checkOrvletEngineModelUpgrades: async () =>
      (await orvletEngine.checkModelUpgrades?.()) ?? engineUnavailable(),
    upgradeOrvletEngineModel: async (upgrade) =>
      (await orvletEngine.upgradeModel?.(upgrade)) ?? engineUnavailable(),
    rollbackOrvletEngineModel: async (folder) =>
      (await orvletEngine.rollbackModel?.(folder)) ?? engineUnavailable(),
    warmOrvletEngineCache: (request) =>
      orvletEngine.warmCache ? orvletEngine.warmCache(request) : engineUnavailable(),
    draftOrvletEngineReadAhead: (request) =>
      orvletEngine.draftReadAhead ? orvletEngine.draftReadAhead(request) : engineUnavailable(),
    clearOrvletEngineMLXBufferCache: async () =>
      orvletEngineBufferCacheClearSchema.parse(
        await (orvletEngine.clearMLXBufferCache?.() ?? engineUnavailable()),
      ),
    measureOrvletEngineBandwidthReference: async () =>
      orvletEngineBandwidthReferenceSchema.parse(
        await (orvletEngine.bandwidthReference?.() ?? engineUnavailable()),
      ),
    importOrvletEngineCoreMLArtifact: async (source, name) =>
      orvletEngine.importCoreMLArtifact?.(source, name) ?? engineUnavailable(),
    armOrvletEngineGpuCapture: async (directory) => {
      if (!orvletEngine.armGpuCapture) return engineUnavailable();
      await orvletEngine.armGpuCapture(directory);
    },
    cancelOrvletEngineGpuCapture: async () =>
      orvletEngine.cancelGpuCapture ? orvletEngine.cancelGpuCapture() : false,
    getOrvletEngineRequestFlow: async (requestId) =>
      orvletEngineRequestFlowSchema.parse(
        await (orvletEngine.requestFlow?.(requestId) ?? engineUnavailable()),
      ),
    armOrvletEngineRequestFlow: async () => {
      if (!orvletEngine.armRequestFlow) return engineUnavailable();
      await orvletEngine.armRequestFlow();
    },
    cancelOrvletEngineRequestFlow: async () =>
      orvletEngine.cancelRequestFlow ? orvletEngine.cancelRequestFlow() : false,
    clearOrvletEngineCache: (partition) =>
      orvletEngine.clearCache
        ? orvletEngine.clearCache(partition)
        : Promise.reject(new Error("This Orvlet Engine cannot clear its prompt cache.")),
    getOrvletEngineLanSharing: () => orvletEngine.lanSharing(),
    startOrvletEngineLanSharing: (request) => orvletEngine.startLanSharing(request),
    stopOrvletEngineLanSharing: () => orvletEngine.stopLanSharing(),
    regenerateOrvletEngineLanKey: () => orvletEngine.regenerateLanKey(),
    addOrvletEngineLanNamedKey: (create) => orvletEngine.addLanNamedKey(create),
    revokeOrvletEngineLanNamedKey: (name) => orvletEngine.revokeLanNamedKey(name),
    getOrvletEngineLanKey: (passkeySessionToken) => orvletEngine.lanKey(passkeySessionToken),
    getOrvletEngineLanPasskeyStatus: () => orvletEngine.lanPasskeyStatus?.() ?? engineUnavailable(),
    setOrvletEngineLanPasskeyEnabled: (enabled) => orvletEngine.lanPasskeySetEnabled?.(enabled) ?? engineUnavailable(),
    beginOrvletEngineLanPasskeyRegistration: (label) => orvletEngine.lanPasskeyBeginRegistration?.(label) ?? engineUnavailable(),
    finishOrvletEngineLanPasskeyRegistration: (input) => orvletEngine.lanPasskeyFinishRegistration?.(input) ?? engineUnavailable(),
    beginOrvletEngineLanPasskeyAuthentication: () => orvletEngine.lanPasskeyBeginAuthentication?.() ?? engineUnavailable(),
    finishOrvletEngineLanPasskeyAuthentication: (input) => orvletEngine.lanPasskeyFinishAuthentication?.(input) ?? engineUnavailable(),
    revokeOrvletEngineLanPasskeyCredential: (id) => orvletEngine.lanPasskeyRevokeCredential?.(id) ?? engineUnavailable(),
    revokeOrvletEngineLanPasskeySession: (id) => orvletEngine.lanPasskeyRevokeSession?.(id) ?? engineUnavailable(),
    generateOrvletEngineLanPasskeyRecoveryCode: () => orvletEngine.lanPasskeyGenerateRecoveryCode?.() ?? engineUnavailable(),
    redeemOrvletEngineLanPasskeyRecoveryCode: (code) => orvletEngine.lanPasskeyRedeemRecoveryCode?.(code) ?? engineUnavailable(),
    regenerateOrvletEngineLanCertificate: () => orvletEngine.regenerateLanCertificate(),
    getOrvletEngineLanCertificate: () => orvletEngine.lanCertificate(),
    getOrvletEngineApiKeys: () => orvletEngine.apiKeys(),
    createOrvletEngineApiKey: (request) => orvletEngine.createApiKey(request),
    revokeOrvletEngineApiKey: (id) => orvletEngine.revokeApiKey(id),
    setOrvletEngineApiKeysPort: (port) => orvletEngine.setApiKeysPort(port),
    resetOrvletEngineApiKeyTools: (id) => orvletEngine.resetApiKeyTools(id),
  };
}
