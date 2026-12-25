import { orvletEngineCacheResultSchema, orvletEngineUpgradeReviewSchema } from "@orvlet/shared/orvlet-engine";
/* eslint-disable max-lines -- One bridge for the whole engine surface: one method per engine operation, kept together so limits and failure wording do not drift. */
import { modelSignatureRequestSchema, modelSignatureViewSchema } from "@orvlet/shared/model-signatures";
import { randomUUID } from "node:crypto";
import { HostResponseTypes } from "@orvlet/shared/channels";
import {
  hostOrvletEngineRequestSchema,
  orvletEngineBandwidthReferenceSchema,
  orvletEngineBufferCacheClearSchema,
  orvletEngineCoreMLArtifactImportSchema,
  orvletEngineDraftHeadResetSchema,
  type HostOrvletEngineRequest,
  type HostOrvletEngineResult,
  type OrvletEngineDownload,
  type OrvletEngineEndpoint,
  type OrvletEngineModel,
  type OrvletEngineOperation,
  type OrvletEngineSupervisorState,
  hostOrvletEngineAgentLauncherCredentialSchema,
  hostOrvletEngineAgentLauncherKeySummarySchema,
  orvletEnginePowerSchema,
  type OrvletEnginePower,
} from "@orvlet/shared/orvlet-engine";
import { isOrvletAgentKey, type OrvletAgentKeySummary } from "@orvlet/shared/orvlet-engine-agent-keys";
import {
  orvletEngineMonitorSnapshotSchema,
  orvletEngineRequestFlowSchema,
} from "@orvlet/shared/orvlet-engine-monitor";
import { orvletEngineApiKeySchema, orvletEngineApiSnapshotSchema, orvletEngineExampleResultSchema } from "@orvlet/shared/orvlet-engine-api";
import {
  orvletEngineLanPasskeySessionResultSchema,
  orvletEngineLanPasskeyStatusSchema,
  type OrvletEngineLanNamedKeyCreate,
  type OrvletEngineLanView,
} from "@orvlet/shared/orvlet-engine-lan";
import type { OrvletEngineApiKeysView } from "@orvlet/shared/orvlet-engine-api-keys";
import type { OrvletEnginePort } from "@orvlet/services/model-provider/orvletEnginePort";
import {
  orvletChatTemplatePreviewSchema,
  orvletChatTemplateViewSchema,
} from "@orvlet/shared/orvlet-engine-templates";

/**
 * The window Host's port to this instance's Orvlet Engine, which Main owns
 * (specs/orvlet-engine.md, "Host bridge"). Each call is one private request to Main, correlated by
 * a fresh id; a reply that arrives after its timeout or after the Host is disposed is ignored.
 * The token reaches request-scoped `endpoint()` and explicit expected-epoch `apiKey()` only.
 */
export function createOrvletEngineMainBridge(options: {
  postToMain(message: HostOrvletEngineRequest): void;
  timeoutMs?: number;
}): OrvletEnginePort & {
  handleResult(message: HostOrvletEngineResult): void;
  handlePower(policy: OrvletEnginePower | undefined): void;
  onPower(listener: (policy: OrvletEnginePower | undefined) => void): () => void;
  dispose(): void;
} {
  const pending = new Map<
    string,
    {
      resolve(value: HostOrvletEngineResult): void;
      reject(error: Error): void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  let disposed = false;
  let currentPowerPolicy: OrvletEnginePower | undefined;
  const powerListeners = new Set<(policy: OrvletEnginePower | undefined) => void>();
  const handlePower = (policy: OrvletEnginePower | undefined): void => {
    currentPowerPolicy = policy === undefined ? undefined : orvletEnginePowerSchema.parse(policy);
    for (const listener of powerListeners) listener(currentPowerPolicy);
  };
  const onPower = (listener: (policy: OrvletEnginePower | undefined) => void): (() => void) => {
    if (disposed) {
      listener(undefined);
      return () => {};
    }
    powerListeners.add(listener);
    listener(currentPowerPolicy);
    return () => powerListeners.delete(listener);
  };

  const request = (
    operation: OrvletEngineOperation,
    extra: Omit<HostOrvletEngineRequest, "type" | "requestId" | "operation"> = {},
    timeoutMs = options.timeoutMs ?? 120_000,
  ): Promise<HostOrvletEngineResult> => {
    if (disposed) return Promise.reject(new Error("This window is closing."));
    const requestId = randomUUID();
    const message = hostOrvletEngineRequestSchema.parse({
      type: HostResponseTypes.OrvletEngineRequest,
      requestId,
      operation,
      ...extra,
    });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(requestId);
        reject(new Error("The Orvlet Engine did not answer in time."));
      }, timeoutMs);
      pending.set(requestId, { resolve, reject, timer });
      try {
        options.postToMain(message);
      } catch {
        pending.delete(requestId);
        clearTimeout(timer);
        reject(new Error("The Orvlet Engine is not reachable from this window."));
      }
    });
  };

  const state = async (
    operation: OrvletEngineOperation,
    extra?: Omit<HostOrvletEngineRequest, "type" | "requestId" | "operation">,
    timeoutMs?: number,
  ): Promise<OrvletEngineSupervisorState> => {
    const result = await request(operation, extra, timeoutMs);
    if (!result.ok || !result.state)
      throw new Error(result.error ?? "The Orvlet Engine request failed.");
    return result.state;
  };

  const lanView = async (
    operation: OrvletEngineOperation,
    extra: Omit<HostOrvletEngineRequest, "type" | "requestId" | "operation"> = {},
    timeoutMs = 20_000,
  ): Promise<OrvletEngineLanView> => {
    const result = await request(operation, extra, timeoutMs);
    if (!result.ok || !result.lanSharing)
      throw new Error(result.error ?? "Sharing on the network did not answer.");
    return result.lanSharing;
  };

  const apiKeysView = (result: HostOrvletEngineResult): OrvletEngineApiKeysView => {
    if (!result.ok || !result.apiKeys) throw new Error(result.error ?? "API keys did not answer.");
    return result.apiKeys;
  };

  const agentLauncherCredential = (result: HostOrvletEngineResult) => {
    if (!result.ok || !result.agentLauncherCredential) {
      throw new Error(result.error ?? "The built-in Orvlet Engine launcher is unavailable.");
    }
    return hostOrvletEngineAgentLauncherCredentialSchema.parse(result.agentLauncherCredential);
  };

  return {
    async apiSnapshot() {
      const result = await request("apiSnapshot", {}, 10_000);
      if (!result.ok) throw new Error(result.error ?? "The Engine API is unavailable.");
      return orvletEngineApiSnapshotSchema.parse(result.apiSnapshot);
    },
    async apiKey(apiEpoch) {
      const result = await request("apiKey", { apiEpoch }, 5_000);
      if (!result.ok) throw new Error(result.error ?? "The Engine API key is unavailable.");
      return orvletEngineApiKeySchema.parse(result.apiKey);
    },
    async apiExample(apiEpoch, apiExample) {
      const result = await request("apiExample", { apiEpoch, apiExample }, 125_000);
      if (!result.ok) throw new Error(result.error ?? "The Engine example request failed.");
      return orvletEngineExampleResultSchema.parse(result.apiExampleResult);
    },
    async cacheAction(cacheAction) {
      const result = await request("cacheAction", { cacheAction }, 95_000);
      if (!result.ok) throw new Error(result.error ?? "The Engine cache action failed.");
      return orvletEngineCacheResultSchema.parse(result.cacheResult);
    },
    async rotateAccessToken(apiEpoch) {
      const result = await request("rotateAccessToken", { apiEpoch }, 20_000);
      if (!result.ok) throw new Error(result.error ?? "The Engine API key could not be rotated.");
      return orvletEngineApiSnapshotSchema.parse(result.apiSnapshot);
    },
    async modelSignature(input) {
      const result = await request("modelSignature", { signature: modelSignatureRequestSchema.parse(input) }, 16 * 60_000);
      if (!result.ok) throw new Error(result.error ?? "Model signature verification failed.");
      return modelSignatureViewSchema.parse(result.modelSignature);
    },
    async chatTemplate(action, model, edit) {
      const operation = {
        read: "chatTemplate",
        preview: "previewChatTemplate",
        save: "saveChatTemplate",
        reset: "resetChatTemplate",
        reload: "reloadChatTemplate",
      } as const;
      const result = await request(
        operation[action],
        { model, ...(edit ? { templateEdit: edit } : {}) },
        action === "reload" ? 16 * 60_000 : 120_000,
      );
      if (!result.ok) throw new Error(result.error ?? "The template request failed.");
      return action === "preview"
        ? orvletChatTemplatePreviewSchema.parse(result.templatePreview)
        : orvletChatTemplateViewSchema.parse(result.chatTemplate);
    },
    state: () => state("state", undefined, 15_000),
    async monitor(logLimit) {
      const result = await request("monitor", logLimit !== undefined ? { logLimit } : {}, 10_000);
      if (!result.ok || !result.state)
        throw new Error(result.error ?? "The engine monitor could not be read.");
      // Usage by hour was validated with the result (`hostOrvletEngineResultSchema`).
      const usage = result.usage ? { usage: result.usage } : {};
      if (result.monitor === undefined) return { state: result.state, ...usage };
      const snapshot = orvletEngineMonitorSnapshotSchema.safeParse(result.monitor);
      if (!snapshot.success)
        throw new Error("The engine monitor answer does not match the protocol.");
      return { state: result.state, snapshot: snapshot.data, ...usage };
    },
    start: () => state("start"),
    stop: () => state("stop"),
    // Loading reads and checks every weight file; large models take minutes.
    load: (model, contextTokens, loadOptions) =>
      state(
        "load",
        {
          model,
          ...(contextTokens ? { contextTokens } : {}),
          ...loadOptions,
          ...(loadOptions?.draftModel ? { draftModel: loadOptions.draftModel } : {}),
          ...(loadOptions?.adapter ? { adapter: loadOptions.adapter } : {}),
          ...(loadOptions?.draftModel && loadOptions.draftTokens !== undefined
            ? { draftTokens: loadOptions.draftTokens }
            : {}),
        },
        16 * 60_000,
      ),
    unload: (model?: string) => state("unload", model ? { model } : undefined),
    cancelLoad: (model) => state("cancelLoad", model ? { model } : undefined),
    async tuneMTPDepth(mtpTune) {
      const result = await request("tuneMTPDepth", { mtpTune }, 21 * 60_000);
      if (!result.ok || !result.state || !result.mtpTuning)
        throw new Error(result.error ?? "The MTP depth sweep did not finish.");
      return { state: result.state, receipt: result.mtpTuning };
    },
    async tuning(tuning) {
      const result = await request("tuning", { tuning }, 60_000);
      if (!result.ok || !result.tuning) throw new Error(result.error ?? "The tuning request did not finish.");
      return result.tuning;
    },
    async calibrateDraftTree(model) {
      const result = await request("calibrateDraftTree", { model }, 21 * 60_000);
      if (!result.ok || !result.state || !result.draftTreeCalibration)
        throw new Error(result.error ?? "The draft-tree calibration did not finish.");
      return { state: result.state, receipt: result.draftTreeCalibration };
    },
    async cancelMTPDepth(tuningId) {
      const result = await request("cancelMTPDepth", { tuningId });
      if (!result.ok) throw new Error(result.error ?? "The MTP depth sweep could not be cancelled.");
      return result.mtpTuningCancelled ?? false;
    },
    async tuneGGUFTopology(topologyTune) { // Up to four loads, each warmed up and run up to eight times.
      const { ok, state, topologyTuning: receipt, error } = await request("tuneGGUFTopology", { topologyTune }, 31 * 60_000);
      return ok && state && receipt ? { state, receipt } : Promise.reject(new Error(error ?? "The layer map sweep did not finish."));
    },
    async cancelGGUFTopology(tuningId) {
      const result = await request("cancelGGUFTopology", { tuningId });
      return result.ok ? result.topologyTuningCancelled ?? false : Promise.reject(new Error(result.error ?? "The layer map sweep could not be cancelled."));
    },
    async benchmark(settings = {}) {
      // Up to 20 requests of up to 32K prompt tokens (specs/orvlet-engine-runtime-parity.md).
      const result = await request("benchmark", { ...settings }, 21 * 60_000);
      if (!result.ok || !result.state || !result.benchmark)
        throw new Error(result.error ?? "The benchmark did not finish.");
      return { state: result.state, receipt: result.benchmark };
    },
    async quantizationMatrix(quantizationMatrix) {
      // Three loads, scores and benchmarks (specs/quantization-matrix-v153-row-1097.md).
      const result = await request("quantizationMatrix", { quantizationMatrix }, 61 * 60_000);
      if (!result.ok || !result.state || !result.quantizationMatrix)
        throw new Error(result.error ?? "The quantization comparison did not finish.");
      return { state: result.state, receipt: result.quantizationMatrix };
    },
    async memoryLease(lease) {
      // A drain can take a while (boundary, unload, measured release); Main bounds the wait itself.
      try {
        const result = await request("memoryLease", { memoryLease: lease }, 175_000);
        return result.ok && result.memoryLease
          ? result.memoryLease
          : { outcome: "unprotected", reason: result.error ?? "The memory lease broker did not answer." };
      } catch (error) {
        return { outcome: "unprotected", reason: error instanceof Error ? error.message : String(error) };
      }
    },
    async endpoint(): Promise<OrvletEngineEndpoint> {
      const result = await request("endpoint");
      if (!result.ok || !result.endpoint)
        throw new Error(result.error ?? "The Orvlet Engine did not start.");
      return result.endpoint;
    },
    async listModels(refresh = false): Promise<readonly OrvletEngineModel[]> {
      const result = await request("listModels", { refresh });
      if (!result.ok || !result.models)
        throw new Error(result.error ?? "The Orvlet Engine could not list models.");
      return result.models;
    },
    async searchModels(query) {
      const result = await request("searchModels", {
        source: query.source,
        query: query.query,
        format: query.format,
        ...(query.author ? { author: query.author } : {}),
        ...(query.task ? { task: query.task } : {}),
        ...(query.sort ? { sort: query.sort } : {}),
      });
      if (!result.ok || !result.searchResults)
        throw new Error(result.error ?? "The search failed.");
      return result.searchResults;
    },
    async modelDetails(repository, format, source) {
      const result = await request("modelDetails", { repository, format, source });
      if (!result.ok || !result.details)
        throw new Error(result.error ?? "The model card could not be read.");
      return result.details;
    },
    async listDownloads() {
      const result = await request("listDownloads");
      if (!result.ok || !result.downloads)
        throw new Error(result.error ?? "The downloads could not be read.");
      return result.downloads;
    },
    async startDownload(download) {
      const result = await request("startDownload", {
        source: download.source,
        repository: download.repository,
        format: download.format,
        ...(download.variant ? { variant: download.variant } : {}),
        ...(download.withProjector ? { withProjector: true } : {}),
        ...(Array.isArray(download.files) ? { files: [...download.files] } : {}),
        ...(download.acceptLicense ? { acceptLicense: download.acceptLicense } : {}),
        ...(download.acceptCompanionLicense ? { acceptCompanionLicense: download.acceptCompanionLicense } : {}),
        ...(download.expectedRevision ? { expectedRevision: download.expectedRevision } : {}),
        ...(download.runPlan ? { runPlan: download.runPlan } : {}),
        ...(download.revision ? { revision: download.revision } : {}),
      });
      if (!result.ok || !result.download)
        throw new Error(result.error ?? "The download did not start.");
      return result.download;
    },
    async controlDownload(action, downloadId): Promise<OrvletEngineDownload> {
      const operation =
        action === "pause"
          ? "pauseDownload"
          : action === "resume"
            ? "resumeDownload"
            : "cancelDownload";
      const result = await request(operation, { downloadId });
      if (!result.ok || !result.download)
        throw new Error(result.error ?? "The download did not change.");
      return result.download;
    },
    async removeDownload(downloadId) {
      const result = await request("removeDownload", { downloadId });
      if (!result.ok || !result.downloads)
        throw new Error(result.error ?? "The download was not removed.");
      return result.downloads;
    },
    async deleteModel(model) {
      const result = await request("deleteModel", { model });
      if (!result.ok || !result.models)
        throw new Error(result.error ?? "The model was not deleted.");
      return result.models;
    },
    async modelBackups() {
      const result = await request("modelBackups");
      if (!result.ok || !result.modelBackups)
        throw new Error(result.error ?? "The model backups could not be read.");
      return result.modelBackups;
    },
    async clearModelBackups() {
      const result = await request("clearModelBackups");
      if (!result.ok || !result.modelBackups)
        throw new Error(result.error ?? "The model backups were not cleared.");
      return result.modelBackups;
    },
    async modelUpgrades() {
      const result = await request("modelUpgrades");
      if (!result.ok || !result.modelUpgrades)
        throw new Error(result.error ?? "The model upgrade status could not be read.");
      return result.modelUpgrades;
    },
    async checkModelUpgrades() {
      const result = await request("checkModelUpgrades", {}, 10 * 60_000);
      if (!result.ok || !result.modelUpgrades)
        throw new Error(result.error ?? "The model upgrade check failed.");
      return result.modelUpgrades;
    },
    async reviewModelUpgrade(model) {
      const result = await request("reviewModelUpgrade", { model });
      if (!result.ok) throw new Error(result.error ?? "The model upgrade could not be reviewed.");
      return orvletEngineUpgradeReviewSchema.parse(result.upgradeReview);
    },
    async upgradeModel(upgrade) {
      const result = await request("upgradeModel", {
        source: upgrade.source ?? "huggingface",
        repository: upgrade.repository,
        model: upgrade.folder,
        format: upgrade.format,
        ...(upgrade.revision ? { revision: upgrade.revision } : {}),
        ...(upgrade.reviewedModelId ? { reviewedModelId: upgrade.reviewedModelId } : {}),
        ...(upgrade.installedRevision ? { installedRevision: upgrade.installedRevision } : {}),
        ...(upgrade.expectedRevision ? { expectedRevision: upgrade.expectedRevision } : {}),
        ...(upgrade.acceptCompanionLicense ? { acceptCompanionLicense: upgrade.acceptCompanionLicense } : {}),
      }, 10 * 60_000);
      if (!result.ok || !result.download)
        throw new Error(result.error ?? "The model upgrade did not start.");
      return result.download;
    },
    async rollbackModel(folder) {
      const result = await request("rollbackModel", { model: folder });
      if (!result.ok || !result.models)
        throw new Error(result.error ?? "The model was not rolled back.");
      return result.models;
    },
    async warmCache(warmCache) {
      const result = await request("warmCache", { warmCache }, 65_000);
      if (!result.ok || !result.warmed) throw new Error(result.error ?? "The prompt cache was not warmed.");
      return result.warmed;
    },
    async draftReadAhead(draftReadAhead) {
      // Row 2142: a typed read-ahead is background work; a short timeout keeps typing responsive.
      const result = await request("draftReadAhead", { draftReadAhead }, 20_000);
      if (!result.ok || !result.drafted) throw new Error(result.error ?? "The draft was not read ahead.");
      return result.drafted;
    },
    async clearMLXBufferCache() {
      const result = await request("clearMLXBufferCache", {}, 120_000);
      if (!result.ok || !result.bufferCacheClear)
        throw new Error(result.error ?? "The MLX buffer cache was not cleared.");
      return orvletEngineBufferCacheClearSchema.parse(result.bufferCacheClear);
    },
    async resetDraftHeadSelfTraining(model) {
      const result = await request("resetDraftHeadSelfTraining", model ? { model } : {}, 35_000);
      if (!result.ok || !result.state || !result.draftHeadReset)
        throw new Error(result.error ?? "Learned draft-head data was not cleared.");
      return {
        state: result.state,
        reset: orvletEngineDraftHeadResetSchema.parse(result.draftHeadReset),
      };
    },
    async bandwidthReference() {
      const result = await request("bandwidthReference", {}, 130_000);
      if (!result.ok || !result.bandwidthReference)
        throw new Error(result.error ?? "The reference read was not measured.");
      return orvletEngineBandwidthReferenceSchema.parse(result.bandwidthReference);
    },
    async importCoreMLArtifact(source, name) {
      const result = await request(
        "importCoreMLArtifact",
        { artifactSource: source, ...(name ? { model: name } : {}) },
        11 * 60_000,
      );
      if (!result.coreMLArtifact)
        throw new Error(result.error ?? "The artifact import did not finish.");
      return orvletEngineCoreMLArtifactImportSchema.parse(result.coreMLArtifact);
    },
    async armGpuCapture(gpuCaptureDirectory) {
      const result = await request("gpuCaptureArm", { gpuCaptureDirectory }, 20_000);
      if (!result.ok || result.gpuCapture?.armed !== true)
        throw new Error(result.error ?? "The GPU capture was not armed.");
    },
    async cancelGpuCapture() {
      const result = await request("gpuCaptureCancel", {}, 20_000);
      if (!result.ok) throw new Error(result.error ?? "The GPU capture was not cancelled.");
      return result.gpuCapture?.cancelled === true;
    },
    async requestFlow(flowRequestId) {
      const result = await request("requestFlow", { flowRequestId }, 20_000);
      if (!result.ok || result.requestFlow === undefined)
        throw new Error(result.error ?? "The request flow was not read.");
      return orvletEngineRequestFlowSchema.parse(result.requestFlow);
    },
    async armRequestFlow() {
      const result = await request("requestFlowArm", {}, 20_000);
      if (!result.ok || result.requestFlowControl?.armed !== true)
        throw new Error(result.error ?? "The model-stage measurement was not armed.");
    },
    async cancelRequestFlow() {
      const result = await request("requestFlowCancel", {}, 20_000);
      if (!result.ok) throw new Error(result.error ?? "The model-stage measurement was not cancelled.");
      return result.requestFlowControl?.cancelled === true;
    },
    async clearCache(partition) {
      const result = await request("clearCache", partition ? { partition } : {}, 15_000);
      if (!result.ok || !result.cleared)
        throw new Error(result.error ?? "The prompt cache was not cleared.");
      return result.cleared;
    },
    lanSharing: () => lanView("lanSharing", {}, 10_000),
    // Starting may start the engine first.
    startLanSharing: (lanSharing) => lanView("lanSharingStart", { lanSharing }, 60_000),
    stopLanSharing: () => lanView("lanSharingStop"),
    regenerateLanKey: () => lanView("lanSharingRegenerateKey"),
    async addLanNamedKey(create: OrvletEngineLanNamedKeyCreate) {
      const result = await request("lanSharingAddNamedKey", { lanNamedKeyCreate: create }, 60_000);
      if (!result.ok || !result.lanSharing || !result.createdLanNamedKey)
        throw new Error(result.error ?? "The named LAN key could not be added.");
      return { view: result.lanSharing, key: result.createdLanNamedKey };
    },
    revokeLanNamedKey: (name: string) => lanView("lanSharingRevokeNamedKey", { lanNamedKeyName: name }, 60_000),
    regenerateLanCertificate: () => lanView("lanSharingRegenerateCertificate", {}, 60_000),
    async lanCertificate() {
      const result = await request("lanSharingCertificate", {}, 20_000);
      if (!result.ok || !result.lanCertificate)
        throw new Error(result.error ?? "The HTTPS certificate could not be read.");
      return result.lanCertificate;
    },
    async lanKey(passkeySessionToken) {
      const result = await request("lanSharingKey", passkeySessionToken ? { lanPasskeySessionToken: passkeySessionToken } : {}, 20_000);
      if (!result.ok || !result.lanKey)
        throw new Error(result.error ?? "The LAN key could not be read.");
      return result.lanKey;
    },
    async lanPasskeyStatus() {
      const result = await request("lanPasskeyStatus", {}, 20_000);
      if (!result.ok || result.lanPasskeyStatus === undefined)
        throw new Error(result.error ?? "Passkey gating did not answer.");
      return result.lanPasskeyStatus === null ? null : orvletEngineLanPasskeyStatusSchema.parse(result.lanPasskeyStatus);
    },
    async lanPasskeySetEnabled(enabled) {
      const result = await request("lanPasskeySetEnabled", { lanPasskeyEnabled: enabled }, 20_000);
      if (!result.ok || result.lanPasskeyStatus === undefined)
        throw new Error(result.error ?? "Passkey gating did not change.");
      return result.lanPasskeyStatus === null ? null : orvletEngineLanPasskeyStatusSchema.parse(result.lanPasskeyStatus);
    },
    async lanPasskeyBeginRegistration(label) {
      const result = await request("lanPasskeyBeginRegistration", { lanPasskeyLabel: label }, 20_000);
      if (!result.ok || !result.lanPasskeyRegistration)
        throw new Error(result.error ?? "Passkey enrollment did not start.");
      return result.lanPasskeyRegistration;
    },
    async lanPasskeyFinishRegistration(input) {
      const result = await request("lanPasskeyFinishRegistration", { lanPasskeyFinishRegistration: input }, 20_000);
      if (!result.ok || !result.lanPasskeyCredential)
        throw new Error(result.error ?? "That passkey was not enrolled.");
      return result.lanPasskeyCredential;
    },
    async lanPasskeyBeginAuthentication() {
      const result = await request("lanPasskeyBeginAuthentication", {}, 20_000);
      if (!result.ok || !result.lanPasskeyAuthentication)
        throw new Error(result.error ?? "Passkey sign-in did not start.");
      return result.lanPasskeyAuthentication;
    },
    async lanPasskeyFinishAuthentication(input) {
      const result = await request("lanPasskeyFinishAuthentication", { lanPasskeyFinishAuthentication: input }, 20_000);
      if (!result.ok || !result.lanPasskeySession)
        throw new Error(result.error ?? "Passkey sign-in did not finish.");
      return orvletEngineLanPasskeySessionResultSchema.parse(result.lanPasskeySession);
    },
    async lanPasskeyRevokeCredential(credentialId) {
      const result = await request("lanPasskeyRevokeCredential", { lanPasskeyCredentialId: credentialId }, 20_000);
      if (!result.ok || result.lanPasskeyStatus === undefined)
        throw new Error(result.error ?? "That passkey was not revoked.");
      return result.lanPasskeyStatus === null ? null : orvletEngineLanPasskeyStatusSchema.parse(result.lanPasskeyStatus);
    },
    async lanPasskeyRevokeSession(sessionId) {
      const result = await request("lanPasskeyRevokeSession", { lanPasskeySessionId: sessionId }, 20_000);
      if (!result.ok || result.lanPasskeyStatus === undefined)
        throw new Error(result.error ?? "That session was not revoked.");
      return result.lanPasskeyStatus === null ? null : orvletEngineLanPasskeyStatusSchema.parse(result.lanPasskeyStatus);
    },
    async lanPasskeyGenerateRecoveryCode() {
      const result = await request("lanPasskeyGenerateRecoveryCode", {}, 20_000);
      if (!result.ok || !result.lanPasskeyRecoveryCode)
        throw new Error(result.error ?? "No recovery code was made.");
      return result.lanPasskeyRecoveryCode;
    },
    async lanPasskeyRedeemRecoveryCode(code) {
      const result = await request("lanPasskeyRedeemRecoveryCode", { lanPasskeyRecoveryCode: code }, 20_000);
      if (!result.ok || !result.lanPasskeySession)
        throw new Error(result.error ?? "That recovery code was not accepted.");
      return orvletEngineLanPasskeySessionResultSchema.parse(result.lanPasskeySession);
    },
    async apiKeys() {
      return apiKeysView(await request("apiKeys", {}, 10_000));
    },
    async createApiKey(apiKeyCreate) {
      const result = await request("apiKeysCreate", { apiKeyCreate }, 20_000);
      if (!result.createdApiKey) throw new Error(result.error ?? "The API key was not created.");
      return { view: apiKeysView(result), key: result.createdApiKey };
    },
    async revokeApiKey(apiKeyId) {
      return apiKeysView(await request("apiKeysRevoke", { apiKeyId }, 20_000));
    },
    async setApiKeysPort(apiKeysPort) {
      return apiKeysView(await request("apiKeysSetPort", { apiKeysPort }, 20_000));
    },
    async resetApiKeyTools(apiKeyId) {
      return apiKeysView(await request("apiKeysResetTools", { apiKeyId }, 20_000));
    },
    async agentLauncherKeys(): Promise<OrvletAgentKeySummary[]> {
      const result = await request("agentLauncherKeys", {}, 10_000);
      if (!result.ok || !result.agentLauncherKeys) {
        throw new Error(result.error ?? "The Engine agent keys are unavailable.");
      }
      return result.agentLauncherKeys.map((entry) => hostOrvletEngineAgentLauncherKeySummarySchema.parse(entry));
    },
    async agentLauncherKeyForLaunch(input) {
      return agentLauncherCredential(await request("agentLauncherKeyForLaunch", {
        agentLauncherTargetId: input.targetId,
        model: input.model,
        agentLauncherProtocol: input.protocol,
      }, 20_000));
    },
    async agentLauncherKeyForSetup(input) {
      return agentLauncherCredential(await request("agentLauncherKeyForSetup", {
        agentLauncherTargetId: input.targetId,
      }, 20_000));
    },
    async agentLauncherKeyCopy(id) {
      const result = await request("agentLauncherKeyCopy", { agentLauncherKeyId: id }, 20_000);
      if (!result.ok || !result.copiedAgentLauncherKey || !isOrvletAgentKey(result.copiedAgentLauncherKey)) {
        throw new Error(result.error ?? "The Engine agent key could not be copied.");
      }
      return result.copiedAgentLauncherKey;
    },
    async agentLauncherKeyRevoke(id) {
      const result = await request("agentLauncherKeyRevoke", { agentLauncherKeyId: id }, 20_000);
      if (!result.ok) throw new Error(result.error ?? "The Engine agent key could not be revoked.");
    },
    onPower,
    handlePower,
    handleResult(message) {
      const entry = pending.get(message.requestId);
      if (!entry) return;
      pending.delete(message.requestId);
      clearTimeout(entry.timer);
      entry.resolve(message);
    },
    dispose() {
      disposed = true;
      for (const entry of pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(new Error("This window is closing."));
      }
      pending.clear();
      powerListeners.clear();
    },
  };
}
