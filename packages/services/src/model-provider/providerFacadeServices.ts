import type { Event } from "@orvlet/rpc";
import { ServiceChannels } from "@orvlet/shared";
import {
  type ModelConfigObject,
  type ModelId,
  type ModelRoleDefaultsView,
  type ModelSelection,
  type ModelSelectionFacade,
  type ModelSelectionView,
  type ModelSelectionViewInput,
  type ProviderConfigObject,
  type ProviderId,
  type ProviderSettingsFacade,
  type ProviderSettingsCreationResult,
  type ModelConfigResolution,
  type ProviderSettingsView,
  type ResolveModelConfigInput,
  type SavePersonalModelDraftInput,
  type ApplyProviderModelMetadataInput,
} from "@orvlet/provider";
import { createServiceDescriptor } from "../descriptors.js";
import type { ModelConnectivityResult } from "@orvlet/shared";
import {
  MODEL_ROLES,
  modelSelectionSchema,
  type ModelRole,
  type ModelRoleDefaults,
} from "@orvlet/shared/model-selection";
import type { WorkspaceProvidersFile } from "@orvlet/shared/workspace-model-providers";
import { modelSelectionViewForWorkspace } from "./workspaceModelProviderPolicy.js";
import { createPredictiveRoutingOperations, type PredictiveRoutingOperations, type PredictiveRoutingSource } from "./predictiveRoutingPolicy.js";
import { createServiceLogger } from "../logger/serviceLogger.js";
import type { ProviderModelDiscoveryOperations } from "./providerModelDiscoveryService.js";
import type { LocalRuntimeOperations } from "./providerLocalRuntimeOperations.js";
import { createLocalRuntimeFacadeOperations } from "./providerLocalRuntimeFacade.js";
import type { OrvletEnginePort } from "./orvletEnginePort.js";
import {
  createOrvletEngineSettingsOperations,
  type OrvletEngineSettingsOperations,
} from "./orvletEngineSettingsOperations.js";
import type { CredentialPoolStatusView } from "./credentialPool.js";
import type { OllamaCloudAccountOperations } from "./ollamaCloudAccount-v153-row-625.js";

export type { CredentialPoolKeyStatus, CredentialPoolStatusView } from "./credentialPool.js";
import type { ProviderEndpointCanaryStatus, ProviderEndpointStatus } from "./providerEndpointPool.v153Row1226.js";
export type { ProviderEndpointCanaryStatus, ProviderEndpointStatus } from "./providerEndpointPool.v153Row1226.js";

export interface EndpointPoolStatusView {
  readonly providerId: string;
  readonly endpoints: readonly ProviderEndpointStatus[];
  readonly canary?: ProviderEndpointCanaryStatus;
}

export type { OrvletEngineSettingsOperations } from "./orvletEngineSettingsOperations.js";
export type { OrvletEngineDownloadRequest, OrvletEngineModelSearch, OrvletEngineMonitorView } from "./orvletEnginePort.js";

export type {
  ProviderModelDiscoveryOperations,
  ProviderModelDiscoveryResponse,
} from "./providerModelDiscoveryService.js";
export type { DiscoveredModel, DiscoveredRuntimeKind } from "./providerModelDiscoveryTypes.js";
export type { DetectedLocalRuntime } from "./providerLocalRuntimeDetection.js";
export type { LocalRuntimeApp } from "./providerLocalRuntimeApps.js";
export type {
  LocalModelPullState,
  LocalModelTarget,
  LocalRuntimeModel,
  LocalRuntimeManagement,
  LocalRuntimeOperations,
  LocalRuntimeStatus,
  ParallelSlotsReading,
} from "./providerLocalRuntimeOperations.js";

export type {
  ProviderSettingsProviderView,
  ModelSelectionView,
  ModelSelectionViewInput,
  ProviderSettingsView,
} from "@orvlet/provider";

export interface IProviderSettingsService
  extends
    ProviderModelDiscoveryOperations,
    LocalRuntimeOperations,
    OrvletEngineSettingsOperations,
    OllamaCloudAccountOperations {
  getAgentProfileProviderSettings(input: {
    sessionId: string; workspacePath: string; workspaceIdentity?: string; remoteSessionId?: string;
  }): Promise<{
    profileName: string; profileRevision: string; providerRevision: string;
    providerId: string; modelId: string; baseUrl: string; hasApiKey: boolean;
  }>;
  saveAgentProfileProvider(input: Parameters<IProviderSettingsService["getAgentProfileProviderSettings"]>[0] & {
    profileRevision: string; providerRevision: string;
    providerId: string; modelId: string; baseUrl: string; apiKey?: string;
  }): ReturnType<IProviderSettingsService["getAgentProfileProviderSettings"]>;
  readonly onDidChange: Event<ProviderSettingsView>;
  getView(): Promise<ProviderSettingsView>;
  refresh(reason: string): Promise<ProviderSettingsView>;
  createPersonalProvider(
    input?: Parameters<ProviderSettingsFacade["createPersonalProvider"]>[0],
  ): Promise<ProviderSettingsCreationResult>;
  resolveModelConfig(input: ResolveModelConfigInput): Promise<ModelConfigResolution>;
  savePersonalProviderOverlay(
    providerId: ProviderId,
    config: ProviderConfigObject,
    metadata?: Parameters<ProviderSettingsFacade["savePersonalProviderOverlay"]>[2],
  ): Promise<ProviderSettingsView>;
  deletePersonalProvider(providerId: ProviderId): Promise<ProviderSettingsView>;
  reorderPersonalProviders(providerIds: readonly ProviderId[]): Promise<ProviderSettingsView>;
  reorderPersonalModels(
    providerId: ProviderId,
    modelIds: readonly ModelId[],
  ): Promise<ProviderSettingsView>;
  addPersonalModel(
    providerId: ProviderId,
    modelId: ModelId,
    config: ModelConfigObject,
    useRecommendedConfig?: boolean,
  ): Promise<ProviderSettingsView>;
  renamePersonalModel(
    providerId: ProviderId,
    currentModelId: ModelId,
    nextModelId: ModelId,
  ): Promise<ProviderSettingsView>;
  deletePersonalModel(providerId: ProviderId, modelId: ModelId): Promise<ProviderSettingsView>;
  savePersonalModelDraft(input: SavePersonalModelDraftInput): Promise<ProviderSettingsView>;
  /** Applies one explicitly previewed metadata batch to model IDs already present for the provider. */
  applyProviderModelMetadata(input: ApplyProviderModelMetadataInput): Promise<ProviderSettingsView>;
  setPersonalModelEnabled(
    providerId: ProviderId,
    modelId: ModelId,
    enabled: boolean,
  ): Promise<ProviderSettingsView>;
  /**
   * The provider's credential pool: key ids, hints, states and times, never key values; null when
   * the provider has no pool (specs/credential-pools.md).
   */
  getCredentialPoolStatus(providerId: ProviderId): Promise<CredentialPoolStatusView | null>;
  /**
   * The local endpoint pool's circuits and canary record on this Host, in memory only; null when
   * the provider has no pool (specs/ollama-endpoint-pools.md, "Circuit and canary").
   */
  getEndpointPoolStatus(providerId: ProviderId): Promise<EndpointPoolStatusView | null>;
  /** Tests are saved once they reach the official model in the target environment registry. */
  testModelConnectivity(
    input: ProviderSettingsConnectivityRequest,
  ): Promise<ModelConnectivityResult>;
}

export const IProviderSettingsService = createServiceDescriptor<IProviderSettingsService>(
  ServiceChannels.ProviderSettings,
);

export interface ProviderSettingsConnectivityTestInput {
  readonly workspacePath: string;
  readonly workspaceIdentity?: string;
  readonly providerId: ProviderId;
  readonly modelId: ModelId;
}

export interface ProviderSettingsConnectivityRequest {
  readonly workspacePath: string;
  readonly workspaceIdentity?: string;
  readonly providerId: ProviderId;
  readonly modelId: ModelId;
}

export type ProviderSettingsConnectivityTester = (
  input: ProviderSettingsConnectivityTestInput,
) => Promise<ModelConnectivityResult>;

export interface IModelSelectionService extends PredictiveRoutingOperations {
  readonly onDidChange: Event<ModelSelectionView>;
  getView(input?: ModelSelectionViewInput): Promise<ModelSelectionView>;
  /** Role defaults with each stored model's current availability; unset roles use the session model. */
  getRoleDefaults(): Promise<ModelRoleDefaultsView>;
  /** Sets a role's default model, or clears it with null. */
  setRoleDefault(role: ModelRole, selection: ModelSelection | null): Promise<ModelRoleDefaultsView>;
}

export interface ModelSelectionConfiguredDefaultSource extends PredictiveRoutingSource {
  read(): Promise<ModelSelection | undefined>;
  readRoleDefaults?(): Promise<ModelRoleDefaults>;
  saveRoleDefault?(
    role: ModelRole,
    selection: ModelSelection | undefined,
  ): Promise<ModelRoleDefaults>;
  onDidChange?(listener: () => void): () => void;
}

export const IModelSelectionService = createServiceDescriptor<IModelSelectionService>(
  ServiceChannels.ModelSelection,
);

export function createProviderSettingsService(
  facade: ProviderSettingsFacade,
  ensureReady: () => Promise<void> = async () => {},
  testConnectivity?: ProviderSettingsConnectivityTester,
  discovery?: ProviderModelDiscoveryOperations,
  localRuntimes?: LocalRuntimeOperations,
  orvletEngine?: OrvletEnginePort,
  credentialPoolStatus?: (providerId: ProviderId) => Promise<CredentialPoolStatusView | null>,
  /** Called after a save that changed the provider's API key (Key 1 of a pool). */
  onProviderApiKeyChanged?: (providerId: ProviderId) => void,
  ollamaCloudAccount?: OllamaCloudAccountOperations,
  agentProfiles?: Pick<IProviderSettingsService, "getAgentProfileProviderSettings" | "saveAgentProfileProvider">,
  endpointPoolStatus?: (providerId: ProviderId) => Promise<EndpointPoolStatusView | null>,
): IProviderSettingsService {
  const discoveryUnavailable = () =>
    Promise.reject(new Error("Model discovery is not available in this environment."));
  const ollamaCloudAccountUnavailable = () =>
    Promise.reject(new Error("Ollama Cloud account controls are not available in this environment."));
  return {
    getAgentProfileProviderSettings: agentProfiles?.getAgentProfileProviderSettings ?? (() => Promise.reject(new Error("Profile provider setup is unavailable."))),
    saveAgentProfileProvider: agentProfiles?.saveAgentProfileProvider ?? (() => Promise.reject(new Error("Profile provider setup is unavailable."))),
    getOllamaCloudAccountStatus: ollamaCloudAccount
      ? (providerId) => ollamaCloudAccount.getOllamaCloudAccountStatus(providerId)
      : ollamaCloudAccountUnavailable,
    getOllamaCloudSignInUrl: ollamaCloudAccount
      ? (providerId) => ollamaCloudAccount.getOllamaCloudSignInUrl(providerId)
      : ollamaCloudAccountUnavailable,
    signOutOllamaCloudAccount: ollamaCloudAccount
      ? (providerId) => ollamaCloudAccount.signOutOllamaCloudAccount(providerId)
      : ollamaCloudAccountUnavailable,
    ...createOrvletEngineSettingsOperations(orvletEngine),
    ...createLocalRuntimeFacadeOperations(localRuntimes),
    discoverModels: discovery
      ? (providerId) => discovery.discoverModels(providerId)
      : discoveryUnavailable,
    addDiscoveredModels: discovery
      ? (providerId, runtime, models) => discovery.addDiscoveredModels(providerId, runtime, models)
      : discoveryUnavailable,
    detectLocalRuntimes: discovery ? () => discovery.detectLocalRuntimes() : discoveryUnavailable,
    getCredentialPoolStatus: credentialPoolStatus ?? (async () => null),
    getEndpointPoolStatus: endpointPoolStatus ?? (async () => null),
    onDidChange: toEvent((listener) => facade.onDidChange(listener)),
    getView: async () => {
      await ensureReady();
      return facade.getView();
    },
    refresh: async (reason) => {
      await ensureReady();
      return facade.refresh(reason);
    },
    createPersonalProvider: async (input) => {
      await ensureReady();
      return facade.createPersonalProvider(input);
    },
    resolveModelConfig: async (input) => {
      await ensureReady();
      return facade.resolveModelConfig(input);
    },
    savePersonalProviderOverlay: async (providerId, config, metadata) => {
      await ensureReady();
      const view = await facade.savePersonalProviderOverlay(providerId, config, metadata);
      // The same test the credential write uses for "Key 1 changed" (replaced or removed).
      if (config.access?.type === "api-key" && config.access.apiKey !== undefined) {
        onProviderApiKeyChanged?.(providerId);
      }
      return view;
    },
    deletePersonalProvider: async (providerId) => {
      await ensureReady();
      return facade.deletePersonalProvider(providerId);
    },
    reorderPersonalProviders: async (providerIds) => {
      await ensureReady();
      return facade.reorderPersonalProviders(providerIds);
    },
    reorderPersonalModels: async (providerId, modelIds) => {
      await ensureReady();
      return facade.reorderPersonalModels(providerId, modelIds);
    },
    addPersonalModel: async (providerId, modelId, config, useRecommendedConfig) => {
      await ensureReady();
      return facade.addPersonalModel(providerId, modelId, config, useRecommendedConfig);
    },
    renamePersonalModel: async (providerId, currentModelId, nextModelId) => {
      await ensureReady();
      return facade.renamePersonalModel(providerId, currentModelId, nextModelId);
    },
    deletePersonalModel: async (providerId, modelId) => {
      await ensureReady();
      return facade.deletePersonalModel(providerId, modelId);
    },
    savePersonalModelDraft: async (input) => {
      await ensureReady();
      return facade.savePersonalModelDraft(input);
    },
    applyProviderModelMetadata: async (input) => {
      await ensureReady();
      return facade.applyProviderModelMetadata(input);
    },
    setPersonalModelEnabled: async (providerId, modelId, enabled) => {
      await ensureReady();
      return facade.setPersonalModelEnabled(providerId, modelId, enabled);
    },
    testModelConnectivity: async (input) => {
      await ensureReady();
      if (!testConnectivity) {
        throw new Error("current Environment Uninstalled model connectivity testing capacity");
      }
      await facade.waitForProviderOperations(input.providerId);
      // Disabled providers stay visible in the configuration view but never enter the execution registry, so a
      // configuration error is not lost. The check runs after pending provider operations complete; it is not a
      // substitute for the final test in the target environment.
      const provider = facade
        .getView()
        .providers.find((item) => item.providerId === input.providerId);
      const model = provider?.models.find((item) => item.modelId === input.modelId);
      const unavailable =
        !provider || !provider.enabled
          ? "provider-unavailable"
          : !model || !model.enabled || model.issues.length > 0
            ? "model-unavailable"
            : !provider.executable
              ? "provider-unavailable"
              : !model.executable
                ? "model-unavailable"
                : undefined;
      if (unavailable) {
        return {
          success: false,
          error: {
            code: unavailable,
            message:
              unavailable === "provider-unavailable"
                ? "This provider is currently unavailable for connectivity testing."
                : "This model is currently unavailable for connectivity testing.",
          },
        };
      }
      return testConnectivity({
        workspacePath: input.workspacePath,
        ...(input.workspaceIdentity ? { workspaceIdentity: input.workspaceIdentity } : {}),
        providerId: input.providerId,
        modelId: input.modelId,
      });
    },
  };
}

export function createModelSelectionService(
  facade: ModelSelectionFacade,
  ensureReady: () => Promise<void> = async () => {},
  configuredDefaultSource?: ModelSelectionConfiguredDefaultSource,
  workspaceProviders?: () => Promise<WorkspaceProvidersFile>,
): IModelSelectionService & { dispose(): void } {
  const log = createServiceLogger("model-selection");
  let revision = 0;
  let disposed = false;
  const listeners = new Set<(view: ModelSelectionView) => void>();
  const getView = async (input?: ModelSelectionViewInput): Promise<ModelSelectionView> => {
    await ensureReady();
    if (disposed) throw new Error("ModelSelectionService already dispose");
    const configuredDefault = await configuredDefaultSource?.read();
    if (disposed) throw new Error("ModelSelectionService already dispose");
    const base = facade.getView(configuredDefault);
    if (revision < base.revision) revision = base.revision;
    const view = facade.getView(configuredDefault, revision, input);
    if (!input?.workspaceKey || !workspaceProviders) return view;
    return modelSelectionViewForWorkspace(view, await workspaceProviders(), input.workspaceKey);
  };
  const emit = (): void => {
    if (disposed) return;
    revision += 1;
    void getView().then(
      (view) => {
        if (disposed) return;
        for (const listener of listeners) listener(view);
      },
      (error: unknown) => {
        // Registry events caused by the incident do not rebuild the view owner; after Host dispose, it will continue.
        // Read the published configuration warehouse and form pending rejections. dispose explicitly deletes them; only within the service.
        // While surviving, record actual read failures.
        if (disposed) return;
        log.warn(undefined, `ModelSelection View Updated failure: ${String(error)}`);
      },
    );
  };
  const disposeFacade = facade.onDidChange(emit);
  const disposeConfiguredDefault = configuredDefaultSource?.onDidChange?.(emit);

  const getRoleDefaults = async (): Promise<ModelRoleDefaultsView> => {
    await ensureReady();
    if (disposed) throw new Error("ModelSelectionService already dispose");
    const defaults = (await configuredDefaultSource?.readRoleDefaults?.()) ?? {};
    return facade.getRoleDefaultsView(defaults);
  };

  return {
    onDidChange: (listener) => {
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) };
    },
    getView,
    getRoleDefaults,
    setRoleDefault: async (role, selection) => {
      await ensureReady();
      if (disposed) throw new Error("ModelSelectionService already dispose");
      if (!(MODEL_ROLES as readonly string[]).includes(role)) {
        throw new Error(`Unknown model role: ${String(role)}`);
      }
      if (!configuredDefaultSource?.saveRoleDefault) {
        throw new Error("Role default models cannot be saved in this environment.");
      }
      // Renderer input is validated at runtime and must name a model the registry can run now.
      const parsed = selection === null ? undefined : modelSelectionSchema.parse(selection);
      if (parsed) {
        const check = facade
          .getRoleDefaultsView({ [role]: parsed })
          .roles.find((entry) => entry.role === role);
        if (check?.status !== "available") {
          throw new Error(`The model ${parsed.providerId}/${parsed.modelId} is not available.`);
        }
      }
      await configuredDefaultSource.saveRoleDefault(role, parsed);
      log.info(undefined, `Role default model ${selection ? "set" : "cleared"}: ${role}`);
      emit();
      return getRoleDefaults();
    },
    ...createPredictiveRoutingOperations(configuredDefaultSource, ensureReady, () => disposed, log),
    dispose() {
      if (disposed) return;
      disposed = true;
      disposeFacade();
      disposeConfiguredDefault?.();
      listeners.clear();
    },
  };
}

function toEvent<T>(subscribe: (listener: (event: T) => void) => () => void): Event<T> {
  return (listener) => {
    const dispose = subscribe(listener);
    return { dispose };
  };
}
