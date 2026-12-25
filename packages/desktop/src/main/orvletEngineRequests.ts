/* oxlint-disable eslint(max-lines) -- row 2142 adds one engine operation to a cohesive dispatcher already at the line cap. */
import { pickOrvletEngineAdditionalLoadFields } from "@orvlet/shared/orvlet-engine-runtime";
import { modelSignatureRequestSchema, modelSignatureViewSchema } from "@orvlet/shared";
import { agentLauncherModelSchema, getAgentLauncherTarget } from "@orvlet/shared/agent-launchers";
import {
  type HostOrvletEngineRequest,
  type HostOrvletEngineResult,
  orvletEngineDownloadSchema,
  orvletEngineBufferCacheClearSchema,
  orvletEngineModelDetailsSchema,
  orvletEngineModelSchema,
  orvletEngineSearchResultSchema,
} from "@orvlet/shared/orvlet-engine";
import { currentOfflineModeState } from "@orvlet/shared/offline-guard";
import { OFFLINE_ERROR_MESSAGE } from "@orvlet/shared/offline-mode";
import { answerMemoryLease, requireLoadLease, type MemoryLeaseHostPort } from "./memoryLease/memoryLeaseEngineRequests.js";
import type { OrvletEngineSupervisor } from "./orvletEngine.js";
import type { OrvletEngineLanSharingService } from "./orvletEngineLanSharing.js";
import { answerLanPasskeyRequest, answerLanSharingRequest } from "./orvletEnginePasskeyRequests.row1515.js";
import type { OrvletEngineUsageReader } from "./orvletEngineUsage.js";
import type { OrvletEngineApiKeys } from "./orvletEngineApiKeys.js";
import type { OrvletEngineAgentKeys } from "./orvletEngineAgentKeys.js";
import { clearModelBackups, readModelBackups } from "./orvletModelBackups.js";
import { installedUpgradeIdentity, reviewEngineModelUpgrade } from "./orvletEngineModelCard.js";
import type { ModelUpgradeScheduler } from "./orvletModelUpgradeScheduler.js";
import {
  orvletChatTemplatePreviewSchema,
  orvletChatTemplateViewSchema,
} from "@orvlet/shared/orvlet-engine-templates";

const OFFLINE_REFUSED_OPERATIONS = new Set<string>([
  "searchModels",
  "modelDetails",
  "startDownload",
  "upgradeModel",
  "reviewModelUpgrade",
  "resumeDownload",
  "lanSharingStart",
]);

/** Answers a window Host's private engine request (specs/orvlet-engine.md, "Host bridge"). */
export async function answerOrvletEngineRequest(
  supervisor: OrvletEngineSupervisor,
  request: HostOrvletEngineRequest,
  lanSharing?: OrvletEngineLanSharingService,
  usage?: OrvletEngineUsageReader,
  apiKeys?: OrvletEngineApiKeys,
  agentKeys?: OrvletEngineAgentKeys,
  /** The unified-memory lease broker (specs/unified-memory-lease-broker.md); absent runs unprotected. */
  memoryLeases?: MemoryLeaseHostPort,
  /** Row 2666: the first-run background check and the previous revisions it keeps. */
  modelUpgrades?: ModelUpgradeScheduler,
): Promise<Omit<HostOrvletEngineResult, "type" | "requestId">> {
  // Work offline (specs/offline-mode.md): the Engine reaches the selected model hub itself, so Main
  // refuses everything that would make it do so, and LAN sharing.
  if (currentOfflineModeState()?.isOffline() === true && (OFFLINE_REFUSED_OPERATIONS.has(request.operation) || (request.operation === "benchmark" && request.planCalibration !== undefined))) {
    return { ok: false, error: OFFLINE_ERROR_MESSAGE, state: supervisor.state() };
  }
  const requireAgentKeys = () => {
    if (!agentKeys) throw new Error("Engine agent keys are not available in this build.");
    return agentKeys;
  };
  const requireAgentTarget = () => {
    const targetId = request.agentLauncherTargetId;
    const target = targetId ? getAgentLauncherTarget(targetId) : undefined;
    if (!target) throw new Error("Choose a supported coding agent.");
    return target;
  };
  const requireFixedAgentGatewayPort = async (): Promise<number> => {
    if (!apiKeys) throw new Error("The Orvlet Engine API-key gateway is unavailable.");
    const view = await apiKeys.view();
    if (!view.port.fixed) {
      throw new Error("Set a fixed Engine API-key gateway port in Settings → Local models → Orvlet Engine → API keys before setting up an agent.");
    }
    if (view.gatewayError || (view.gateway && (view.gateway.fallback || view.gateway.port !== view.port.port))) {
      throw new Error("The configured Engine API-key gateway port is unavailable. Choose an unused fixed port and try again.");
    }
    return view.port.port;
  };
  const loadedEngineGeneration = async (model: string): Promise<number> => {
    const state = await supervisor.refreshStatus();
    if (state.process !== "running" || state.status?.state !== "ready" || state.status.model?.id !== model) {
      throw new Error("Load this exact model in the Orvlet Engine before launching the agent.");
    }
    return state.generation;
  };
  const runningAgentGatewayPort = async (model: string): Promise<{ port: number; generation: number }> => {
    const generation = await loadedEngineGeneration(model);
    if (!apiKeys) throw new Error("The Orvlet Engine API-key gateway is unavailable.");
    const view = await apiKeys.view();
    if (view.gatewayError || !view.gateway || view.gateway.fallback) {
      throw new Error("The running Orvlet Engine API-key gateway is unavailable for agent inference.");
    }
    return { port: view.gateway.port, generation };
  };
  const syncAgentKeyHashes = async () => {
    const params = await requireAgentKeys().engineParams();
    await supervisor.apiKeys("agentKeysSet", { agentKeys: params });
  };
  try {
    switch (request.operation) {
      case "apiSnapshot":
        return { ok: true, apiSnapshot: await supervisor.apiSnapshot() };
      case "apiKey":
        if (!request.apiEpoch) return { ok: false, error: "Refresh the Engine API page before revealing its key." };
        return { ok: true, apiKey: await supervisor.apiKey(request.apiEpoch) };
      case "modelSignature": {
        const signature = modelSignatureRequestSchema.parse(request.signature);
        const result = await supervisor.library("modelSignature", signature);
        return { ok: true, modelSignature: parseLibrary(modelSignatureViewSchema, result), state: supervisor.state() };
      }
      case "chatTemplate":
      case "previewChatTemplate":
      case "saveChatTemplate":
      case "resetChatTemplate":
      case "reloadChatTemplate": {
        if (!request.model) return { ok: false, error: "Choose a model for the template editor." };
        const params = {
          model: request.model,
          ...(request.templateEdit ? { templateEdit: request.templateEdit } : {}),
        };
        if (new TextEncoder().encode(JSON.stringify(params)).length > 60_000)
          return { ok: false, error: "The encoded template request exceeds 60,000 bytes." };
        const result = await supervisor.library(request.operation, params);
        return request.operation === "previewChatTemplate"
          ? { ok: true, templatePreview: parseLibrary(orvletChatTemplatePreviewSchema, result) }
          : {
              ok: true,
              chatTemplate: parseLibrary(orvletChatTemplateViewSchema, result),
              state: supervisor.state(),
            };
      }
      // LAN model sharing (specs/orvlet-engine-lan-sharing.md).
      case "lanSharing":
      case "lanSharingStart":
      case "lanSharingStop":
      case "lanSharingRegenerateKey":
      case "lanSharingKey":
      case "lanSharingAddNamedKey":
      case "lanSharingRevokeNamedKey":
      case "lanSharingCertificate":
      case "lanSharingRegenerateCertificate": {
        if (!lanSharing)
          return { ok: false, error: "Sharing on the network is not available in this build." };
        return await answerLanSharingRequest(lanSharing, request, supervisor.state());
      }
      // Passkey gating for LAN sharing (specs/passkey-shared-access-row1515.md, wave 4).
      case "lanPasskeyStatus":
      case "lanPasskeySetEnabled":
      case "lanPasskeyBeginRegistration":
      case "lanPasskeyFinishRegistration":
      case "lanPasskeyBeginAuthentication":
      case "lanPasskeyFinishAuthentication":
      case "lanPasskeyRevokeCredential":
      case "lanPasskeyRevokeSession":
      case "lanPasskeyGenerateRecoveryCode":
      case "lanPasskeyRedeemRecoveryCode": {
        if (!lanSharing)
          return { ok: false, error: "Sharing on the network is not available in this build." };
        return await answerLanPasskeyRequest(lanSharing, request);
      }
      // Named API keys (specs/orvlet-engine-api-keys.md). None of these starts the engine.
      case "apiKeys":
      case "apiKeysCreate":
      case "apiKeysRevoke":
      case "apiKeysSetPort":
      case "apiKeysResetTools": {
        if (!apiKeys) return { ok: false, error: "API keys are not available in this build." };
        if (request.operation === "apiKeysCreate") {
          const created = await apiKeys.create(request.apiKeyCreate);
          return { ok: true, apiKeys: created.view, createdApiKey: created.key };
        }
        const view =
          request.operation === "apiKeysRevoke"
            ? await apiKeys.revoke(request.apiKeyId)
            : request.operation === "apiKeysSetPort"
              ? await apiKeys.setPort(request.apiKeysPort)
              : request.operation === "apiKeysResetTools"
                ? await apiKeys.resetTools(request.apiKeyId)
                : await apiKeys.view();
        return { ok: true, apiKeys: view };
      }
      // Built-in Orvlet Engine agent launchers. Only the selected target key crosses to the Local Host.
      case "agentLauncherKeys":
        return { ok: true, agentLauncherKeys: await requireAgentKeys().list() };
      case "agentLauncherKeyForSetup": {
        const target = requireAgentTarget();
        if (!target.setup) return { ok: false, error: `${target.title} has no Set up configuration.` };
        const port = await requireFixedAgentGatewayPort();
        const key = await requireAgentKeys().ensure({ targetId: target.id, label: target.title });
        // A repeated Ensure still synchronizes a previously saved key if an earlier control call failed.
        await syncAgentKeyHashes();
        return { ok: true, agentLauncherCredential: { baseUrl: `http://127.0.0.1:${port}/v1`, key: key.key } };
      }
      case "agentLauncherKeyForLaunch": {
        const target = requireAgentTarget();
        const model = agentLauncherModelSchema.parse(request.model);
        const protocol = request.agentLauncherProtocol;
        if (!protocol || !target.protocols.includes(protocol)) throw new Error(`${target.title} does not support this Engine API protocol.`);
        // The key gateway runs only while a key is set, so the first launch creates the target key
        // before it requires the running gateway.
        const initialGeneration = await loadedEngineGeneration(model);
        if (!apiKeys) throw new Error("The Orvlet Engine API-key gateway is unavailable.");
        const key = await requireAgentKeys().ensure({ targetId: target.id, label: target.title });
        await syncAgentKeyHashes();
        const current = await runningAgentGatewayPort(model);
        if (current.generation !== initialGeneration) {
          throw new Error("The Orvlet Engine changed while preparing this agent. Retry after it is ready.");
        }
        return { ok: true, agentLauncherCredential: { baseUrl: `http://127.0.0.1:${current.port}/v1`, key: key.key } };
      }
      case "agentLauncherKeyCopy": {
        if (!request.agentLauncherKeyId) throw new Error("Name the Engine agent key to copy.");
        const key = await requireAgentKeys().reveal(request.agentLauncherKeyId);
        return { ok: true, copiedAgentLauncherKey: key };
      }
      case "agentLauncherKeyRevoke": {
        if (!request.agentLauncherKeyId) throw new Error("Name the Engine agent key to revoke.");
        if (!(await requireAgentKeys().revoke(request.agentLauncherKeyId))) throw new Error("This Engine agent key was already revoked.");
        return { ok: true };
      }
      case "memoryLease": return { ok: true, memoryLease: await answerMemoryLease(memoryLeases, request.memoryLease) };
      case "state":
        return { ok: true, state: await supervisor.refreshStatus() };
      case "monitor": {
        const [{ state, snapshot }, hourly] = await Promise.all([
          supervisor.monitor(request.logLimit),
          // Usage by hour from the log files; a read failure leaves it out (the monitor still answers).
          usage?.read().catch(() => undefined),
        ]);
        return { ok: true, state, ...(snapshot ? { monitor: snapshot } : {}), ...(hourly ? { usage: hourly } : {}) };
      }
      case "endpoint":
        return { ok: true, endpoint: await supervisor.endpoint(), state: supervisor.state() };
      case "start":
        return { ok: true, state: await supervisor.start() };
      case "stop":
        return { ok: true, state: await supervisor.stop() };
      case "listModels":
        return {
          ok: true,
          models: await supervisor.listModels(request.refresh ?? false),
          state: supervisor.state(),
        };
      case "load":
        if (!request.model)
          return { ok: false, error: "Choose a model to load.", state: supervisor.state() };
        // A user-started load takes an interactive lease first (specs/unified-memory-lease-broker.md).
        await requireLoadLease(memoryLeases, request.model);
        return {
          ok: true,
          state: await supervisor.load(request.model, request.contextTokens, {
            ...(request.acknowledgeBeyondRecommendedContext ? { acknowledgeBeyondRecommendedContext: true } : {}),
            ...(request.kvBits !== undefined ? { kvBits: request.kvBits } : {}),
            ...(request.weightBits !== undefined ? { weightBits: request.weightBits } : {}),
            ...(request.kvCacheMode ? { kvCacheMode: request.kvCacheMode } : {}),
            ...(request.mtpDepth !== undefined ? { mtpDepth: request.mtpDepth } : {}),
            ...(request.mtpDepth !== undefined && request.mtpAssistant ? { mtpAssistant: request.mtpAssistant } : {}),
            ...(request.mtpDepth !== undefined && request.mtpAdapter && !request.mtpAssistant ? { mtpAdapter: request.mtpAdapter } : {}),
            ...(request.draftModel ? { draftModel: request.draftModel } : {}),
            ...(request.draftTokens !== undefined ? { draftTokens: request.draftTokens } : {}),
            ...(request.adapter ? { adapter: request.adapter } : {}),
            ...(request.adapters ? { adapters: request.adapters } : {}),
            ...(request.parallel !== undefined ? { parallel: request.parallel } : {}),
            ...(request.flashAttention ? { flashAttention: request.flashAttention } : {}),
            ...(request.prefillChunk !== undefined ? { prefillChunk: request.prefillChunk } : {}),
            ...(request.contextShift ? { contextShift: true } : {}),
            ...(request.compiledGraphs ? { compiledGraphs: true } : {}), ...(request.batchInvariant ? { batchInvariant: true } : {}),
            ...(request.pagedKVCache ? { pagedKVCache: true } : {}),
            ...pickOrvletEngineAdditionalLoadFields(request),
            ...(request.gpuLayers !== undefined ? { gpuLayers: request.gpuLayers } : {}),
            ...(request.cpuThreads !== undefined ? { cpuThreads: request.cpuThreads } : {}),
            ...(request.mmap && request.mmap !== "auto" ? { mmap: request.mmap } : {}),
            ...(request.mlock ? { mlock: true } : {}),
            ...(request.draftMinContinueProbability !== undefined
              ? { draftMinContinueProbability: request.draftMinContinueProbability }
              : {}),
            ...(request.draftMinTokens !== undefined ? { draftMinTokens: request.draftMinTokens } : {}),
            ...(request.selfSpeculation ? { selfSpeculation: request.selfSpeculation } : {}),
          }),
        };
      case "tuneMTPDepth": {
        if (!request.mtpTune) return { ok: false, error: "Choose the loaded MTP target and a sweep id." };
        const view = await supervisor.tuneMTPDepth(request.mtpTune);
        return { ok: true, state: view.state, mtpTuning: view.receipt };
      }
      case "calibrateDraftTree": { const view = request.model ? await supervisor.calibrateDraftTree(request.model) : undefined; // dynamic draft trees
        return view ? { ok: true, state: view.state, draftTreeCalibration: view.receipt } : { ok: false, error: "Choose the loaded model with an EAGLE-3 head." }; }
      case "tuning": // rows 2303, 2304
        return request.tuning ? { ok: true, tuning: await supervisor.tuning(request.tuning) } : { ok: false, error: "Choose a tuning action." };
      case "cancelMTPDepth":
        return request.tuningId ? { ok: true, mtpTuningCancelled: await supervisor.cancelMTPDepth(request.tuningId) } : { ok: false, error: "Choose the sweep to cancel." };
      case "tuneGGUFTopology": {
        if (!request.topologyTune) return { ok: false, error: "Choose the loaded GGUF model and a sweep id." };
        const view = await supervisor.tuneGGUFTopology(request.topologyTune);
        return { ok: true, state: view.state, topologyTuning: view.receipt };
      }
      case "cancelGGUFTopology": {
        if (!request.tuningId) return { ok: false, error: "Choose the sweep to cancel." };
        return { ok: true, topologyTuningCancelled: await supervisor.cancelGGUFTopology(request.tuningId) };
      }
      case "benchmark": {
        const { state, receipt } = await supervisor.benchmark({
          ...(request.planCalibration ? { planCalibration: request.planCalibration } : {}),
          ...(request.model ? { model: request.model } : {}),
          ...(request.promptTokens !== undefined ? { promptTokens: request.promptTokens } : {}),
          ...(request.maxTokens !== undefined ? { maxTokens: request.maxTokens } : {}),
          ...(request.runs !== undefined ? { runs: request.runs } : {}),
          ...(request.followUp !== undefined ? { followUp: request.followUp } : {}),
        });
        return { ok: true, state, benchmark: receipt };
      }
      case "quantizationMatrix": {
        if (!request.quantizationMatrix) return { ok: false, error: "Choose one Q4_K_M, one Q8_0 and one BF16 model." };
        const { state, receipt } = await supervisor.quantizationMatrix(request.quantizationMatrix);
        return { ok: true, state, quantizationMatrix: receipt };
      }
      case "unload":
        return { ok: true, state: await supervisor.unload(request.model) };
      case "cancelLoad":
        return { ok: true, state: await supervisor.cancelLoad(request.model) };
      case "warmCache": {
        if (!request.warmCache) return { ok: false, error: "Choose a model, prompt and cache key." };
        return { ok: true, warmed: await supervisor.warmCache(request.warmCache) };
      }
      case "draftReadAhead": {
        if (!request.draftReadAhead) return { ok: false, error: "Choose a model and a draft to read ahead." };
        return { ok: true, drafted: await supervisor.draftReadAhead(request.draftReadAhead) };
      }
      case "clearMLXBufferCache": {
        const cleared = await supervisor.clearMLXBufferCache();
        return cleared
          ? { ok: true, bufferCacheClear: orvletEngineBufferCacheClearSchema.parse(cleared), state: supervisor.state() }
          : { ok: false, error: "The Orvlet Engine is not running.", state: supervisor.state() };
      }
      case "resetDraftHeadSelfTraining": {
        const view = await supervisor.resetDraftHeadSelfTraining(request.model);
        return { ok: true, state: view.state, draftHeadReset: view.reset };
      }
      case "clearCache": {
        const cleared = await supervisor.clearCache(request.partition);
        return cleared ? { ok: true, cleared, state: supervisor.state() } : { ok: false, error: "The Orvlet Engine is not running.", state: supervisor.state() };
      }
      case "apiExample":
        if (!request.apiEpoch || !request.apiExample) return { ok: false, error: "Choose an example for the current Engine." };
        return { ok: true, apiExampleResult: await supervisor.apiExample(request.apiEpoch, request.apiExample) };
      case "cacheAction":
        if (!request.cacheAction) return { ok: false, error: "Choose an Engine cache action." };
        return { ok: true, cacheResult: await supervisor.cacheAction(request.cacheAction) };
      case "rotateAccessToken":
        if (!request.apiEpoch) return { ok: false, error: "Refresh the Engine API page before rotating its key." };
        return { ok: true, apiSnapshot: await supervisor.rotateAccessToken(request.apiEpoch) };
      case "bandwidthReference":
        return { ok: true, bandwidthReference: await supervisor.bandwidthReference(), state: supervisor.state() };
      case "importCoreMLArtifact": {
        if (!request.artifactSource) return { ok: false, error: "Choose the artifact folder to import.", state: supervisor.state() };
        const imported = await supervisor.importCoreMLArtifact(request.artifactSource, request.model);
        return imported.ok
          ? { ok: true, coreMLArtifact: imported, state: supervisor.state() }
          : { ok: false, error: imported.reason ?? "The artifact import failed.", coreMLArtifact: imported, state: supervisor.state() };
      }
      case "gpuCaptureArm": {
        if (!request.gpuCaptureDirectory) return { ok: false, error: "Choose a folder for the GPU trace.", state: supervisor.state() };
        await supervisor.gpuCapture(request.gpuCaptureDirectory);
        return { ok: true, gpuCapture: { armed: true }, state: supervisor.state() };
      }
      case "gpuCaptureCancel":
        return { ok: true, gpuCapture: { cancelled: await supervisor.gpuCaptureCancel() }, state: supervisor.state() };
      // Row 1591: a request's measured flow and the model-stage measurement of the next request.
      case "requestFlow":
        if (!request.flowRequestId || !supervisor.requestFlow) return { ok: false, error: "Choose a request.", state: supervisor.state() };
        return { ok: true, requestFlow: await supervisor.requestFlow(request.flowRequestId), state: supervisor.state() };
      case "requestFlowArm":
        if (!supervisor.requestFlowArm) return { ok: false, error: "This Orvlet Engine cannot measure model stages.", state: supervisor.state() };
        return { ok: true, requestFlowControl: await supervisor.requestFlowArm(), state: supervisor.state() };
      case "requestFlowCancel":
        return { ok: true, requestFlowControl: { cancelled: (await supervisor.requestFlowCancel?.()) ?? false }, state: supervisor.state() };
      case "searchModels": {
        if (!request.format) return { ok: false, error: "Choose MLX or GGUF." };
        const result = await supervisor.library("searchModels", {
          source: request.source ?? "huggingface",
          query: request.query ?? "",
          format: request.format,
          ...(request.author ? { author: request.author } : {}),
          ...(request.task ? { task: request.task } : {}),
          ...(request.sort ? { sort: request.sort } : {}),
        });
        return {
          ok: true,
          searchResults: parseLibrary(orvletEngineSearchResultSchema.array(), result),
        };
      }
      case "modelDetails": {
        if (!request.repository || !request.format) return { ok: false, error: "Choose a model." };
        const result = await supervisor.library("modelDetails", {
          source: request.source ?? "huggingface",
          repository: request.repository,
          format: request.format,
        });
        return { ok: true, details: parseLibrary(orvletEngineModelDetailsSchema, result) };
      }
      case "startDownload": {
        if (!request.repository || !request.format) return { ok: false, error: "Choose a model." };
        const result = await supervisor.library("startDownload", {
          source: request.source ?? "huggingface",
          repository: request.repository,
          format: request.format,
          ...(request.variant ? { variant: request.variant } : {}),
          ...(request.withProjector ? { withProjector: true } : {}),
          ...(Array.isArray(request.files) ? { files: request.files } : {}),
          ...(request.acceptLicense ? { acceptLicense: request.acceptLicense } : {}), ...(request.revision ? { revision: request.revision } : {}),
          ...(request.acceptCompanionLicense ? { acceptCompanionLicense: request.acceptCompanionLicense } : {}),
          ...(request.expectedRevision ? { expectedRevision: request.expectedRevision } : {}),
        ...(request.runPlan ? { runPlan: request.runPlan } : {}),
        });
        return { ok: true, download: parseLibrary(orvletEngineDownloadSchema, result) };
      }
      case "listDownloads":
      case "pauseAllDownloads": {
        const result = await supervisor.library(request.operation);
        return { ok: true, downloads: parseLibrary(orvletEngineDownloadSchema.array(), result) };
      }
      case "pauseDownload":
      case "resumeDownload":
      case "cancelDownload": {
        if (!request.downloadId) return { ok: false, error: "Name the download." };
        const result = await supervisor.library(request.operation, { id: request.downloadId });
        return { ok: true, download: parseLibrary(orvletEngineDownloadSchema, result) };
      }
      case "removeDownload": {
        if (!request.downloadId) return { ok: false, error: "Name the download." };
        const result = await supervisor.library("removeDownload", { id: request.downloadId });
        return { ok: true, downloads: parseLibrary(orvletEngineDownloadSchema.array(), result) };
      }
      case "deleteModel": {
        if (!request.model) return { ok: false, error: "Choose a model to delete." };
        const result = await supervisor.library("deleteModel", { model: request.model });
        return { ok: true, models: parseLibrary(orvletEngineModelSchema.array(), result) };
      }
      // Row 2666: `model` names the installed model folder.
      case "reviewModelUpgrade":
        if (!request.model) return { ok: false, error: "Choose the installed model to review." };
        return { ok: true, upgradeReview: await reviewEngineModelUpgrade(supervisor, request.model) };
      case "upgradeModel": {
        if (!request.repository || !request.model) return { ok: false, error: "Choose the model to upgrade." };
        if (request.installedRevision) {
          const installed = await installedUpgradeIdentity(supervisor, request.reviewedModelId ?? `orvlet/${request.model}`);
          if (installed.folder !== request.model || installed.revision !== request.installedRevision || installed.repository !== request.repository
            || installed.source !== request.source || installed.format !== request.format) {
            return { ok: false, error: "The installed revision changed. Review this model’s update again." };
          }
        }
        const result = await supervisor.library("upgradeModel", {
          source: request.source ?? "huggingface",
          repository: request.repository,
          id: request.model,
          format: request.format ?? "mlx",
          ...(request.revision ? { revision: request.revision } : {}),
          ...(request.expectedRevision ? { expectedRevision: request.expectedRevision } : {}),
          ...(request.acceptCompanionLicense ? { acceptCompanionLicense: request.acceptCompanionLicense } : {}),
        });
        return { ok: true, download: parseLibrary(orvletEngineDownloadSchema, result) };
      }
      case "rollbackModel": {
        if (!request.model) return { ok: false, error: "Choose the model to roll back." };
        const result = await supervisor.library("rollbackModel", { id: request.model });
        return { ok: true, models: parseLibrary(orvletEngineModelSchema.array(), result) };
      }
      case "modelBackups": {
        return { ok: true, modelBackups: await readModelBackups(await supervisor.listModels()) };
      }
      case "clearModelBackups": {
        return { ok: true, modelBackups: await clearModelBackups(await supervisor.listModels()) };
      }
      case "modelUpgrades": {
        if (!modelUpgrades) return { ok: false, error: "Model upgrades are not available in this build." };
        return { ok: true, modelUpgrades: modelUpgrades.status() };
      }
      case "checkModelUpgrades": {
        if (!modelUpgrades) return { ok: false, error: "Model upgrades are not available in this build." };
        return { ok: true, modelUpgrades: await modelUpgrades.checkNow() };
      }
    }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      state: supervisor.state(),
    };
  }
}

function parseLibrary<T>(
  schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } },
  value: unknown,
): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success)
    throw new Error("The Orvlet Engine returned a Model library answer Orvlet cannot read.");
  return parsed.data;
}
