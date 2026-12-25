import {
  NodeModelSelectionConfigRepository,
  createNodeModelSelectionFacade,
} from "@orvlet/provider-node";
import {
  ProviderRegistryService,
  ProviderSettingsFacade,
  type ProviderSettingsMutationTarget,
} from "@orvlet/provider";
import {
  createProviderConfigRuntime,
  type ProviderConfigRuntime,
  type ProviderConfigRuntimeOptions,
} from "./providerConfigRuntime.js";
import {
  createModelSelectionService,
  createProviderSettingsService,
  type IModelSelectionService,
  type IProviderSettingsService,
  type ModelSelectionConfiguredDefaultSource,
  type ProviderSettingsConnectivityTester,
} from "./providerFacadeServices.js";
import {
  createProviderModelDiscoveryOperations,
  type ProviderModelDiscoveryDependencies,
} from "./providerModelDiscoveryService.js";
import { createLocalRuntimeOperations } from "./providerLocalRuntimeOperations.js";
import { createOllamaCloudAccountOperations } from "./ollamaCloudAccount-v153-row-625.js";
import type { OrvletEnginePort } from "./orvletEnginePort.js";
import {
  createProviderCredentialSourceResolver,
  type ProviderCredentialSourceResolver,
} from "./credentialSources/credentialSourceResolver.js";
import {
  buildCredentialPoolStatusView,
  createCredentialPoolState,
  PRIMARY_POOL_KEY_ID,
  type CredentialPoolState,
} from "./credentialPool.js";
import { ProviderEndpointPoolState } from "./providerEndpointPool.v153Row1226.js";
import type { WorkspaceModelProviderStore } from "./workspaceModelProviderStore.js";

export interface ProviderRuntimeOptions extends ProviderConfigRuntimeOptions {
  readonly testConnectivity?: ProviderSettingsConnectivityTester;
  readonly discovery?: ProviderModelDiscoveryDependencies;
}

export interface ProviderRuntimeDependencies {
  readonly agentProfiles?: Pick<IProviderSettingsService, "getAgentProfileProviderSettings" | "saveAgentProfileProvider">;
  readonly configRuntime: ProviderConfigRuntime;
  readonly testConnectivity?: ProviderSettingsConnectivityTester;
  readonly discovery?: ProviderModelDiscoveryDependencies;
  /** This instance's Orvlet Engine (desktop Host only). */
  readonly orvletEngine?: OrvletEnginePort;
  /** Credential sources of this Host; tests inject one with an isolated home directory. */
  readonly credentialSources?: ProviderCredentialSourceResolver;
  readonly modelSelectionConfiguredDefaultSource?: ModelSelectionConfiguredDefaultSource;
  readonly disposeModelSelectionConfiguredDefaultSource?: () => void;
  /** Per-workspace provider switches (specs/workspace-model-provider-switch.md, row 3182). */
  readonly workspaceProviders?: Pick<WorkspaceModelProviderStore, "read">;
}

/** Combines the provider config, registry and facade within one process. */
export class ProviderRuntime {
  readonly configService: ProviderConfigRuntime["configService"];
  readonly registryService: ProviderRegistryService;
  readonly providerSettings: IProviderSettingsService;
  readonly modelSelection: IModelSelectionService;
  /** Credential pool state of this Host (specs/credential-pools.md); memory only. */
  readonly credentialPools: CredentialPoolState = createCredentialPoolState();
  /** Local endpoint pool leases and health of this Host (specs/ollama-endpoint-pools.md); memory only. */
  readonly endpointPools = new ProviderEndpointPoolState();
  /** Helper, AWS and Google ADC credentials of this Host (specs/cloud-provider-credentials.md); memory only. */
  readonly credentialSources: ProviderCredentialSourceResolver;
  readonly #configRuntime: ProviderConfigRuntime;
  readonly #disposeBuiltinRecovery: () => void;
  readonly #modelSelectionRuntime: IModelSelectionService & { dispose(): void };
  readonly #disposeModelSelectionConfiguredDefaultSource?: () => void;
  #startPromise: ReturnType<ProviderRegistryService["start"]> | null = null;
  #disposed = false;

  constructor(dependencies: ProviderRuntimeDependencies) {
    this.#configRuntime = dependencies.configRuntime;
    this.credentialSources =
      dependencies.credentialSources ??
      createProviderCredentialSourceResolver(
        dependencies.discovery?.fetchImpl ? { fetch: dependencies.discovery.fetchImpl } : {},
      );
    this.#disposeModelSelectionConfiguredDefaultSource =
      dependencies.disposeModelSelectionConfiguredDefaultSource;
    this.configService = this.#configRuntime.configService;
    this.#disposeBuiltinRecovery = () => {};
    this.registryService = new ProviderRegistryService({ configSource: this.configService });
    const mutations = createSettingsMutationTarget(
      this.#configRuntime,
      this.registryService,
    );
    const ensureReady = () => this.start();
    const settingsFacade = new ProviderSettingsFacade(this.registryService, mutations);
    this.providerSettings = createProviderSettingsService(
      settingsFacade,
      ensureReady,
      dependencies.testConnectivity,
      createProviderModelDiscoveryOperations(settingsFacade, ensureReady, {
        credentialSources: this.credentialSources,
        ...dependencies.discovery,
        ...(dependencies.orvletEngine ? { orvletEngine: dependencies.orvletEngine } : {}),
      }),
      createLocalRuntimeOperations(
        dependencies.discovery?.fetchImpl ? { fetchImpl: dependencies.discovery.fetchImpl } : {},
      ),
      dependencies.orvletEngine,
      async (providerId) => {
        await ensureReady();
        const provider = this.registryService.getProvider(providerId);
        return buildCredentialPoolStatusView(
          providerId,
          provider?.config.access.keyPool,
          this.credentialPools,
        );
      },
      (providerId) => {
        this.credentialPools.forget(providerId, PRIMARY_POOL_KEY_ID);
        this.credentialSources.forget(providerId);
      },
      createOllamaCloudAccountOperations(
        settingsFacade,
        ensureReady,
        dependencies.discovery?.fetchImpl,
      ),
      dependencies.agentProfiles,
      async (providerId) => {
        await ensureReady();
        const provider = this.registryService.getProvider(providerId);
        const pool = provider?.config.access.endpointPool;
        if (!pool || pool.providerIds.length === 0) return null;
        const canary = pool.canary ? { endpointId: pool.canary.providerId, percent: pool.canary.percent } : undefined;
        const status = this.endpointPools.canaryStatus(providerId, canary);
        return {
          providerId,
          endpoints: this.endpointPools.status(providerId, [providerId, ...pool.providerIds]),
          ...(status ? { canary: status } : {}),
        };
      },
    );
    this.#modelSelectionRuntime = createModelSelectionService(
      createNodeModelSelectionFacade(this.registryService),
      ensureReady,
      dependencies.modelSelectionConfiguredDefaultSource,
      dependencies.workspaceProviders
        ? async () => (await dependencies.workspaceProviders!.read()).file
        : undefined,
    );
    this.modelSelection = this.#modelSelectionRuntime;
  }

  start(): Promise<void> {
    if (this.#disposed) throw new Error("ProviderRuntime already dispose");
    if (this.#startPromise) return this.#startPromise;
    const startPromise = this.#configRuntime.start().then(() => this.registryService.start());
    this.#startPromise = startPromise;
    void startPromise.catch(() => {
      if (this.#startPromise === startPromise) this.#startPromise = null;
    });
    return startPromise;
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#disposeBuiltinRecovery();
    this.#modelSelectionRuntime.dispose();
    this.registryService.dispose();
    this.#disposeModelSelectionConfiguredDefaultSource?.();
    this.#configRuntime.dispose();
  }
}

function createSettingsMutationTarget(
  configRuntime: ProviderConfigRuntime,
  registryService: ProviderRegistryService,
): ProviderSettingsMutationTarget {
  const configService = configRuntime.configService;
  return {
    createPersonalProvider: (input) => configService.createPersonalProvider(input),
    savePersonalProviderOverlay: (providerId, config, membership, metadata) =>
      configService.savePersonalProviderOverlay(providerId, config, membership, metadata),
    deletePersonalProvider: (providerId) => configService.deletePersonalProvider(providerId),
    reorderPersonalProviders: (providerIds) => configService.reorderPersonalProviders(providerIds),
    reorderPersonalModels: (providerId, modelIds, membership) =>
      configService.reorderPersonalModels(providerId, modelIds, membership),
    // Passing the four parameters by hand would lose the added configuration; bind the full signature directly so the installation layer does not cut into the intent.
    addPersonalModel: configService.addPersonalModel.bind(configService),
    renamePersonalModel: (providerId, currentModelId, nextModelId, membership) =>
      configService.renamePersonalModel(providerId, currentModelId, nextModelId, membership),
    deletePersonalModel: (providerId, modelId, membership) =>
      configService.deletePersonalModel(providerId, modelId, membership),
    setPersonalModelEnabled: (providerId, modelId, enabled, membership) =>
      configService.setPersonalModelEnabled(providerId, modelId, enabled, membership),
    savePersonalModelDraft: (
      providerId,
      originalModelId,
      nextModelId,
      config,
      expectedPersonalRevision,
      useRecommendedConfig,
      membership,
    ) =>
      configService.savePersonalModelDraft(
        providerId,
        originalModelId,
        nextModelId,
        config,
        expectedPersonalRevision,
        useRecommendedConfig,
        membership,
      ),
    applyProviderModelMetadata: (providerId, entries, expectedPersonalRevision, membership) =>
      configService.applyProviderModelMetadata(
        providerId,
        entries,
        expectedPersonalRevision,
        membership,
      ),
    refresh: (reason) => registryService.refresh(reason),
    // The built-in catalog is bundled; refreshing sources only re-reads the local registry.
    refreshSources: (reason) => registryService.refresh(reason),
  };
}

export function createProviderRuntime(options: ProviderRuntimeOptions): ProviderRuntime {
  const { testConnectivity, discovery, ...configRuntimeOptions } = options;
  const configRuntime = createProviderConfigRuntime(configRuntimeOptions);
  const modelSelectionConfiguredDefaultSource = new NodeModelSelectionConfigRepository({
    personalRepository: configRuntime.personalRepository,
  });
  return createProviderRuntimeFromConfigRuntime({
    configRuntime,
    testConnectivity,
    ...(discovery ? { discovery } : {}),
    modelSelectionConfiguredDefaultSource,
    disposeModelSelectionConfiguredDefaultSource: () =>
      modelSelectionConfiguredDefaultSource.dispose(),
  });
}

export function createProviderRuntimeFromConfigRuntime(
  dependencies: ProviderRuntimeDependencies,
): ProviderRuntime {
  return new ProviderRuntime(dependencies);
}
