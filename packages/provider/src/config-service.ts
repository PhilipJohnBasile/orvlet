/* oxlint-disable eslint(max-lines) -- The Provider/Model atomic configuration lifecycle shares a single Repository update boundary; splitting it would duplicate ordering and normalization logic. */
import type {
  ModelConfigRules,
  ModelId,
  ProviderConfig,
  ProviderId,
  ProviderTemplateId,
  ProviderConfigRule,
  ProviderTemplateLocale,
} from "./config/index.js";
import {
  ApiKeyAccessConfig,
  ModelConfig,
  ModelPropertiesConfig,
  ModelOptionSpecsConfig,
  ProviderConfigMap,
  ProviderConfig as ProviderConfigValue,
  ProviderTemplateMap,
  resolveProviderTemplateName,
} from "./config/index.js";
import { resolveOwnedOrder } from "./owned-order.js";
import { ProviderConfigResolver, createRegistryModelConfig } from "./resolver.js";
import {
  validateProviderInitialModels,
  validateProviderModelMetadataEntries,
  type ProviderInitialModel,
  type ProviderModelMetadataEntry,
} from "./model-metadata-file.js";
import type { ModelRoleDefaults, ModelSelection } from "@orvlet/shared/model-selection";
import type {
  PredictiveOutcomeHistory,
  PredictiveRoutingSetting,
} from "@orvlet/shared/predictive-routing";
import type { ProviderConfigSnapshot, ProviderSource } from "./sources.js";

export interface ProviderConfigLayerSnapshot {
  readonly revision: string;
  readonly providers: ProviderConfigMap;
  readonly providerTemplates?: ProviderTemplateMap;
  readonly models: ModelConfigRules;
  readonly providerOrder?: readonly ProviderId[];
  readonly defaultModelSelection?: ModelSelection;
  readonly modelRoleDefaults?: ModelRoleDefaults;
  /** Live predictive routing (row 1595); absent means off. */
  readonly predictiveRouting?: PredictiveRoutingSetting;
  /** Verified outcome history feeding predictive ranking (row 1595); absent means empty. */
  readonly predictiveOutcomeHistory?: PredictiveOutcomeHistory;
}

export interface ProviderConfigLayerUpdate {
  readonly providers: ProviderConfigMap;
  readonly providerTemplates?: ProviderTemplateMap;
  readonly models: ModelConfigRules;
  readonly providerOrder?: readonly ProviderId[];
  readonly defaultModelSelection?: ModelSelection;
  readonly modelRoleDefaults?: ModelRoleDefaults;
  readonly predictiveRouting?: PredictiveRoutingSetting;
  readonly predictiveOutcomeHistory?: PredictiveOutcomeHistory;
}

export interface PersonalProviderConfigRepository extends ProviderSource<ProviderConfigLayerSnapshot> {
  update(
    transform: (current: ProviderConfigLayerSnapshot) => ProviderConfigLayerUpdate,
  ): Promise<ProviderConfigLayerSnapshot>;
}

export interface ProviderConfigServiceDependencies {
  readonly orvletBuiltinSource: ProviderSource<ProviderConfigLayerSnapshot>;
  readonly personalRepository: PersonalProviderConfigRepository;
}

export interface PersonalProviderCreation {
  readonly providerId: ProviderId;
}

export interface CreatePersonalProviderInput {
  readonly templateId?: ProviderTemplateId;
  readonly providerName?: string;
  readonly locale?: ProviderTemplateLocale;
  readonly initialConfig?: ProviderConfig;
  /**
   * Models the provider is created with, enabled and in this order, each with its supported
   * metadata (specs/custom-model-catalog.md, "Add a provider from a catalog file"). Written in the
   * same update as the provider; never changes the default model.
   */
  readonly initialModels?: readonly ProviderInitialModel[];
}

export interface PersonalModelAddOptions {
  /**
   * Whether the added model may become the chat default when none is stored (the default is true).
   * False for a model its endpoint reported without tool calling.
   */
  readonly adoptAsDefaultWhenUnset?: boolean;
}

/** Facade for Host internal membership facts; does not accept Renderer model report lists. */
export interface ProviderModelMembership {
  readonly providerId: ProviderId;
  readonly inheritedModelIds: readonly ModelId[];
  readonly personalRevision: string;
  /** In the Personal transaction, if the publish snapshot has not finished, do not trigger network requests. */
  readonly assertCurrent: () => void;
}

function assertMembershipCurrent(
  membership: ProviderModelMembership | undefined,
  providerId: ProviderId,
  current: ProviderConfigLayerSnapshot,
): void {
  if (!membership) return;
  membership.assertCurrent();
  if (membership.providerId !== providerId || membership.personalRevision !== current.revision) {
    throw new Error("Provider Settings membership revision conflict");
  }
}

/** The Personal root record is only overridden, not created based on Provider existence; only inherited Provider coverage can be created on request. */
function writableProviderOverlay(
  builtin: ProviderConfigLayerSnapshot,
  current: ProviderConfigLayerSnapshot,
  providerId: ProviderId,
): ProviderConfig {
  const provider = current.providers.get(providerId);
  if (provider) return provider;
  if (builtin.providers.has(providerId)) return new ProviderConfigValue({});
  // Customized/Deleted models do not inherit Provider Identity; later operations cannot resurrect them.
  throw new Error(`Provider There is no: ${providerId}`);
}

export class ProviderConfigService implements ProviderSource<ProviderConfigSnapshot> {
  readonly #orvletBuiltinSource: ProviderSource<ProviderConfigLayerSnapshot>;
  readonly #personalRepository: PersonalProviderConfigRepository;
  readonly #listeners = new Set<(reason: string) => void>();
  readonly #sourceDisposers: Array<() => void>;
  #disposed = false;

  constructor(dependencies: ProviderConfigServiceDependencies) {
    this.#orvletBuiltinSource = dependencies.orvletBuiltinSource;
    this.#personalRepository = dependencies.personalRepository;
    this.#sourceDisposers = [
      this.#orvletBuiltinSource.onDidChange((reason) => this.#emit(`orvletBuiltin:${reason}`)),
      this.#personalRepository.onDidChange((reason) => this.#emit(`personal:${reason}`)),
    ];
  }

  async read(): Promise<ProviderConfigSnapshot> {
    this.#assertNotDisposed();
    const [orvletBuiltin, personal] = await Promise.all([
      this.#orvletBuiltinSource.read(),
      this.#personalRepository.read(),
    ]);
    return Object.freeze({
      revision: JSON.stringify([orvletBuiltin.revision, personal.revision]),
      orvletBuiltinRevision: orvletBuiltin.revision,
      personalRevision: personal.revision,
      orvletBuiltinProviders: orvletBuiltin.providers,
      orvletBuiltinProviderTemplates:
        orvletBuiltin.providerTemplates ?? ProviderTemplateMap.empty(),
      personalProviders: personal.providers,
      orvletBuiltinModelRules: orvletBuiltin.models,
      personalModels: personal.models,
      personalProviderOrder: personal.providerOrder ?? [],
    });
  }

  onDidChange(listener: (reason: string) => void): () => void {
    this.#assertNotDisposed();
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Only for version migration or facts source cutover Atomic replacement Personal Overlay. */
  replacePersonalConfig(config: ProviderConfigLayerUpdate): Promise<ProviderConfigLayerSnapshot> {
    this.#assertNotDisposed();
    // Total imports/Distribution is different from field editing; the new cover must be deleted when no default choice is made, and the receiver end is not inherited to the old value.
    return this.#personalRepository.update(() => config);
  }

  async savePersonalProviderOverlay(
    providerId: ProviderId,
    config: ProviderConfig,
    membership?: ProviderModelMembership,
    metadata?: Pick<ProviderConfigRule, "providerName" | "templateId" | "enabled">,
  ): Promise<ProviderConfigLayerSnapshot> {
    assertNonEmptyId("providerId", providerId);
    const orvletBuiltin = await this.#orvletBuiltinSource.read();
    return this.#updatePersonal((current) => {
      assertMembershipCurrent(membership, providerId, current);
      const builtin = orvletBuiltin.providers.get(providerId);
      const currentPersonal = current.providers.get(providerId);
      const currentEffectiveProviders = orvletBuiltin.providers.overlay(current.providers);
      // The total blocking of the account has been cancelled; rejected new operations in the public writing border, avoiding hiding UI It can still be written ineffective.
      // The normal storage has been simultaneously undertaken the creation meaning, after deletion to deletion storage can be resuscitated by empty Overlay.
      // Creating has already been clear field operations, ordinary storage only updated existing configurations, there is no such refusal.
      if (!currentPersonal && !builtin) {
        throw new Error(`Personal Provider Not yet created: ${providerId}`);
      }
      let normalized = config;
      if (builtin) {
        if (normalized.group != null && normalized.group !== builtin.group) {
          throw new Error(
            `Personal Overlay cannot be rewrite Built-in Provider group: ${providerId}`,
          );
        }
        normalized = normalized.withoutGroup();
      } else {
        const group = normalized.group ?? currentPersonal?.group;
        if (group !== "standard-personal") {
          throw new Error(
            `Personal-only Provider must be used standard-personal group: ${providerId}`,
          );
        }
        normalized = normalized.overlay(new ProviderConfigValue({ group }));
      }
      const membershipBaseline =
        builtin ?? resolveTemplateBaseline(orvletBuiltin, current.providers, providerId);
      const next = normalized.withModelMembershipFrom(
        // Normal Provider Save also retains a dynamic membership order; when the name cannot be changed, the static list removes the stored order.
        normalizePersonalProviderMembership(
          currentPersonal,
          membershipBaseline,
          membership?.inheritedModelIds,
        ),
      );
      const currentRule = current.providers.getRule(providerId);
      const providers = current.providers.setRule({
        ...currentRule,
        providerId,
        ...(metadata?.templateId === undefined ? {} : { templateId: metadata.templateId }),
        ...(metadata?.enabled === undefined ? {} : { enabled: metadata.enabled }),
        ...(metadata?.providerName === undefined
          ? {}
          : { providerName: metadata.providerName?.trim() || null }),
        config: next,
      });
      const nextEffectiveProviders = orvletBuiltin.providers.overlay(providers);
      // The old version may have left its name Provider. The full scope of the trials will block these historical issues
      // It does not matter arbitrary Provider Save; here it is only prohibited that this name change update to introduce a major name.
      assertProviderLabelMutationIsUnique(
        providerId,
        currentEffectiveProviders,
        nextEffectiveProviders,
      );
      return {
        providers,
        models: current.models,
        providerOrder: current.providerOrder,
      };
    });
  }

  async createPersonalProvider(
    input: CreatePersonalProviderInput = {},
  ): Promise<PersonalProviderCreation> {
    const orvletBuiltin = await this.#orvletBuiltinSource.read();
    const templateId = input.templateId?.trim();
    const template = templateId ? orvletBuiltin.providerTemplates?.get(templateId) : undefined;
    if (templateId && !template) throw new Error(`Provider Template There is no: ${templateId}`);
    if (input.initialConfig?.group !== undefined) {
      throw new Error("initialConfig cannot be included group");
    }
    if (input.initialConfig?.builtinModelIds !== undefined) {
      throw new Error("initialConfig cannot be included builtinModelIds");
    }
    const initialModels =
      input.initialModels === undefined ? undefined : validateProviderInitialModels(input.initialModels);
    if (
      initialModels &&
      (input.initialConfig?.personalModelIds !== undefined ||
        input.initialConfig?.modelOrder !== undefined)
    ) {
      throw new Error("initialModels cannot be combined with initialConfig model membership");
    }
    if (initialModels && templateId) {
      throw new Error("initialModels can only create a custom provider");
    }
    let createdProviderId: ProviderId | undefined;
    await this.#updatePersonal((current) => {
      const occupied = new Set([...orvletBuiltin.providers.keys(), ...current.providers.keys()]);
      const providerId = nextPersonalProviderId(occupied, templateId);
      createdProviderId = providerId;
      const effectiveProviders = resolvePersonalProviderBaselines(orvletBuiltin, current.providers);
      const label = nextPersonalProviderLabel(
        input.providerName ??
          (template && templateId
            ? resolveProviderTemplateName(templateId, template, input.locale ?? "en-US")
            : "new-provider"),
        effectiveProviders,
      );
      const initial = input.initialConfig ?? new ProviderConfigValue();
      const initialModelIds = (initialModels ?? []).map((model) => model.modelId as ModelId);
      const providers = current.providers.setRule({
        providerId,
        ...(templateId ? { templateId } : {}),
        providerName: label,
        config: new ProviderConfigValue({
          group: "standard-personal",
          access: templateId ? undefined : new ApiKeyAccessConfig(),
          personalModelIds: initialModelIds,
          modelOrder: initialModelIds,
        }).overlay(initial),
      });
      let models = current.models;
      for (const model of initialModels ?? []) {
        models = models.setExact(
          providerId,
          model.modelId as ModelId,
          withProviderModelMetadata(ModelConfig.empty(), model).overlay(
            new ModelConfig({ enabled: true }),
          ),
        );
      }
      return {
        providers,
        models,
        providerOrder: appendCurrentProviderOrder(
          orvletBuiltin.providers,
          providers,
          current.providerOrder,
          providerId,
        ),
      };
    });
    if (!createdProviderId) throw new Error("Personal Provider Creating failure");
    return Object.freeze({ providerId: createdProviderId });
  }

  deletePersonalProvider(providerId: ProviderId): Promise<ProviderConfigLayerSnapshot> {
    assertNonEmptyId("providerId", providerId);
    return this.#updatePersonal((current) => ({
      providers: current.providers.delete(providerId),
      models: current.models.deleteExactForProvider(providerId),
      providerOrder: current.providerOrder?.filter((candidate) => candidate !== providerId),
    }));
  }

  async reorderPersonalProviders(
    providerIds: readonly ProviderId[],
  ): Promise<ProviderConfigLayerSnapshot> {
    const orvletBuiltin = await this.#orvletBuiltinSource.read();
    return this.#updatePersonal((current) => ({
      providers: current.providers,
      models: current.models,
      providerOrder: normalizeProviderOrder(
        orvletBuiltin.providers,
        current.providers,
        providerIds,
      ),
    }));
  }

  async reorderPersonalModels(
    providerId: ProviderId,
    modelIds: readonly ModelId[],
    membership?: ProviderModelMembership,
  ): Promise<ProviderConfigLayerSnapshot> {
    assertNonEmptyId("providerId", providerId);
    const orvletBuiltin = await this.#orvletBuiltinSource.read();
    return this.#updatePersonal((current) => {
      assertMembershipCurrent(membership, providerId, current);
      const builtinProvider =
        orvletBuiltin.providers.get(providerId) ??
        resolveTemplateBaseline(orvletBuiltin, current.providers, providerId);
      const provider = writableProviderOverlay(orvletBuiltin, current, providerId);
      const modelOrder = normalizeModelOrder(
        membership?.inheritedModelIds ?? builtinProvider?.builtinModelIds ?? [],
        provider.personalModelIds ?? [],
        modelIds,
      );
      return {
        providers: current.providers.set(providerId, provider.withModelOrder(modelOrder)),
        models: current.models,
        providerOrder: current.providerOrder,
      };
    });
  }

  async addPersonalModel(
    providerId: ProviderId,
    modelId: ModelId,
    config: ModelConfig,
    membership?: ProviderModelMembership,
    useRecommendedConfig?: boolean,
    options: PersonalModelAddOptions = {},
  ): Promise<ProviderConfigLayerSnapshot> {
    const normalizedProviderId = normalizeId("providerId", providerId);
    const normalizedModelId = normalizeId("modelId", modelId);
    const orvletBuiltin = await this.#orvletBuiltinSource.read();
    return this.#updatePersonal((current) => {
      assertMembershipCurrent(membership, normalizedProviderId, current);
      const provider = writableProviderOverlay(orvletBuiltin, current, normalizedProviderId);
      const builtinModelIds =
        membership?.inheritedModelIds ??
        resolveProviderBuiltinModelIds(orvletBuiltin, current.providers, normalizedProviderId);
      if (builtinModelIds.includes(normalizedModelId)) {
        throw new Error(`Model has existed: ${normalizedProviderId}/${normalizedModelId}`);
      }
      const currentModelIds = provider.personalModelIds ?? [];
      if (currentModelIds.includes(normalizedModelId)) {
        throw new Error(`Model has existed: ${normalizedProviderId}/${normalizedModelId}`);
      }
      const next: ProviderConfigLayerUpdate = {
        providers: current.providers.set(
          normalizedProviderId,
          provider.withPersonalModelIds([...currentModelIds, normalizedModelId]).withModelOrder(
            // The add-on cannot be rearranged according to the members list, otherwise it will lose the user’s already saved order.
            normalizeModelOrder(
              builtinModelIds,
              [...currentModelIds, normalizedModelId],
              provider.modelOrder ?? [],
            ),
          ),
        ),
        models: current.models.setExact(
          normalizedProviderId,
          normalizedModelId,
          config.overlay(new ModelConfig({ enabled: true })),
          useRecommendedConfig,
        ),
        providerOrder: current.providerOrder,
      };
      // The first runnable model the user adds becomes the chat default in this same update, so the
      // default never names a model that is not stored. A stored default is never replaced.
      const adoptedDefault =
        current.defaultModelSelection === undefined && options.adoptAsDefaultWhenUnset !== false
          ? resolveAddedModelDefault(orvletBuiltin, next, normalizedProviderId, normalizedModelId)
          : undefined;
      return adoptedDefault ? { ...next, defaultModelSelection: adoptedDefault } : next;
    });
  }

  async renamePersonalModel(
    providerId: ProviderId,
    currentModelId: ModelId,
    nextModelId: ModelId,
    membership?: ProviderModelMembership,
  ): Promise<ProviderConfigLayerSnapshot> {
    const normalizedProviderId = normalizeId("providerId", providerId);
    const currentId = normalizeId("modelId", currentModelId);
    const nextId = normalizeId("modelId", nextModelId);
    if (currentId === nextId) return this.#personalRepository.read();
    const orvletBuiltin = await this.#orvletBuiltinSource.read();
    return this.#updatePersonal((current) => {
      assertMembershipCurrent(membership, normalizedProviderId, current);
      const provider = current.providers.get(normalizedProviderId);
      const builtinModelIds =
        membership?.inheritedModelIds ??
        resolveProviderBuiltinModelIds(orvletBuiltin, current.providers, normalizedProviderId);
      // The protection of the inheritance applies to Facade With the bottom direct calls, it cannot be checked only when it is dynamic.
      if (builtinModelIds.includes(currentId))
        throw new Error(`Built-in Model cannot be renamed: ${normalizedProviderId}/${currentId}`);
      if (!provider?.personalModelIds?.includes(currentId)) {
        throw new Error(`Personal Model There is no: ${normalizedProviderId}/${currentId}`);
      }
      if (provider.personalModelIds.includes(nextId)) {
        throw new Error(`Model has existed: ${normalizedProviderId}/${nextId}`);
      }
      if (builtinModelIds.includes(nextId)) {
        throw new Error(`Model has existed: ${normalizedProviderId}/${nextId}`);
      }
      const modelIds = provider.personalModelIds.map((modelId) =>
        modelId === currentId ? nextId : modelId,
      );
      const requestedOrder = (provider.modelOrder ?? []).map((modelId) =>
        modelId === currentId ? nextId : modelId,
      );
      return {
        providers: current.providers.set(
          normalizedProviderId,
          provider
            .withPersonalModelIds(modelIds)
            .withModelOrder(normalizeModelOrder(builtinModelIds, modelIds, requestedOrder)),
        ),
        models: current.models.renameExactModel(normalizedProviderId, currentId, nextId),
        providerOrder: current.providerOrder,
      };
    });
  }

  async setPersonalModelEnabled(
    providerId: ProviderId,
    modelId: ModelId,
    enabled: boolean,
    membership?: ProviderModelMembership,
  ): Promise<ProviderConfigLayerSnapshot> {
    const id = normalizeId("providerId", providerId);
    const model = normalizeId("modelId", modelId);
    if (typeof enabled !== "boolean") throw new Error("Model enabled must be boolean");
    const builtin = await this.#orvletBuiltinSource.read();
    return this.#updatePersonal((current) => {
      assertMembershipCurrent(membership, id, current);
      const provider = current.providers.get(id);
      const inherited =
        membership?.inheritedModelIds ??
        resolveProviderBuiltinModelIds(builtin, current.providers, id);
      if (!inherited.includes(model) && !provider?.personalModelIds?.includes(model)) {
        throw new Error(`Model There is no: ${id}/${model}`);
      }
      // Opening has been re-used full draft stored, which may cover other editing or fixed configuration integrity block.
      // Only the latest changes in the case enabled; Do not change the pattern, members and other model fields.
      const config = (current.models.getExact(id, model) ?? new ModelConfig({})).overlay(
        new ModelConfig({ enabled }),
      );
      return {
        providers: current.providers,
        models: current.models.setExact(id, model, config),
        providerOrder: current.providerOrder,
      };
    });
  }

  /** Model The only editing window to write in the boundaries: membership, order, accuracy Rule at the same time Repository update submit within. */
  async savePersonalModelDraft(
    providerId: ProviderId,
    originalModelId: ModelId,
    nextModelId: ModelId,
    config: ModelConfig,
    expectedPersonalRevision: string,
    useRecommendedConfig?: boolean,
    membership?: ProviderModelMembership,
  ): Promise<ProviderConfigLayerSnapshot> {
    const normalizedProviderId = normalizeId("providerId", providerId);
    const originalId = normalizeId("modelId", originalModelId);
    const nextId = normalizeId("modelId", nextModelId);
    const orvletBuiltin = await this.#orvletBuiltinSource.read();
    return this.#updatePersonal((current) => {
      assertMembershipCurrent(membership, normalizedProviderId, current);
      if (current.revision !== expectedPersonalRevision) {
        throw new Error(
          `Personal Provider Config revision conflict: expected ${expectedPersonalRevision}, current ${current.revision}`,
        );
      }
      const recommended =
        useRecommendedConfig ??
        current.models.getExactRule(normalizedProviderId, originalId)?.type !==
          "manual-provider-model";
      const provider = current.providers.get(normalizedProviderId);
      const builtinModelIds =
        membership?.inheritedModelIds ??
        resolveProviderBuiltinModelIds(orvletBuiltin, current.providers, normalizedProviderId);
      const builtinSet = new Set(builtinModelIds);
      if (originalId !== nextId && builtinSet.has(originalId)) {
        throw new Error(`Built-in Model cannot be renamed: ${normalizedProviderId}/${originalId}`);
      }
      if (originalId !== nextId && builtinSet.has(nextId)) {
        throw new Error(`Model has existed: ${normalizedProviderId}/${nextId}`);
      }
      const personalModelIds = provider?.personalModelIds ?? [];
      const originalExists = builtinSet.has(originalId) || personalModelIds.includes(originalId);
      if (!originalExists) {
        throw new Error(`Model There is no: ${normalizedProviderId}/${originalId}`);
      }
      if (originalId !== nextId && (personalModelIds.includes(nextId) || builtinSet.has(nextId))) {
        throw new Error(`Model has existed: ${normalizedProviderId}/${nextId}`);
      }

      let providers = current.providers;
      let models = current.models;
      if (originalId !== nextId) {
        if (!provider?.personalModelIds?.includes(originalId)) {
          throw new Error(`Personal Model There is no: ${normalizedProviderId}/${originalId}`);
        }
        const modelIds = provider.personalModelIds.map((modelId) =>
          modelId === originalId ? nextId : modelId,
        );
        const requestedOrder = (provider.modelOrder ?? []).map((modelId) =>
          modelId === originalId ? nextId : modelId,
        );
        providers = providers.set(
          normalizedProviderId,
          provider
            .withPersonalModelIds(modelIds)
            .withModelOrder(normalizeModelOrder(builtinModelIds, modelIds, requestedOrder)),
        );
        models = models.renameExactModel(normalizedProviderId, originalId, nextId);
      }
      models =
        recommended && isStructurallyEmpty(config.toJSON())
          ? models.deleteExact(normalizedProviderId, nextId)
          : models.setExact(normalizedProviderId, nextId, config, recommended);
      return { providers, models, providerOrder: current.providerOrder };
    });
  }

  /** Applies one already previewed metadata batch without touching provider or model membership. */
  async applyProviderModelMetadata(
    providerId: ProviderId,
    inputEntries: readonly ProviderModelMetadataEntry[],
    expectedPersonalRevision: string,
    membership?: ProviderModelMembership,
  ): Promise<ProviderConfigLayerSnapshot> {
    const normalizedProviderId = normalizeId("providerId", providerId);
    const entries = validateProviderModelMetadataEntries(inputEntries);
    if (entries.length === 0) throw new Error("There are no model metadata changes to apply.");
    const orvletBuiltin = await this.#orvletBuiltinSource.read();
    return this.#updatePersonal((current) => {
      assertMembershipCurrent(membership, normalizedProviderId, current);
      if (current.revision !== expectedPersonalRevision) {
        throw new Error("Personal Provider Config revision conflict.");
      }

      const provider = current.providers.get(normalizedProviderId);
      if (!provider) throw new Error("The configured provider no longer exists.");
      const inheritedModelIds =
        membership?.inheritedModelIds ??
        resolveProviderBuiltinModelIds(orvletBuiltin, current.providers, normalizedProviderId);
      const knownModelIds = new Set([...inheritedModelIds, ...(provider.personalModelIds ?? [])]);
      for (const entry of entries) {
        if (!knownModelIds.has(entry.modelId)) {
          throw new Error("The selected provider no longer has one of the previewed models.");
        }
      }

      let models = current.models;
      for (const entry of entries) {
        const existing =
          models.getExact(normalizedProviderId, entry.modelId) ?? ModelConfig.empty();
        const updated = withProviderModelMetadata(existing, entry);
        // Without an explicit mode this preserves a pre-existing manual rule; a new override remains
        // recommendation-aware and only pins the imported fields.
        models = models.setExact(normalizedProviderId, entry.modelId, updated);
      }
      return { providers: current.providers, models, providerOrder: current.providerOrder };
    });
  }

  async deletePersonalModel(
    providerId: ProviderId,
    modelId: ModelId,
    membership?: ProviderModelMembership,
  ): Promise<ProviderConfigLayerSnapshot> {
    const normalizedProviderId = normalizeId("providerId", providerId);
    const normalizedModelId = normalizeId("modelId", modelId);
    const builtin = await this.#orvletBuiltinSource.read();
    return this.#updatePersonal((current) => {
      assertMembershipCurrent(membership, normalizedProviderId, current);
      const provider = current.providers.get(normalizedProviderId);
      const inherited =
        membership?.inheritedModelIds ??
        resolveProviderBuiltinModelIds(builtin, current.providers, normalizedProviderId);
      if (inherited.includes(normalizedModelId))
        throw new Error(
          `Built-in Model cannot be removed: ${normalizedProviderId}/${normalizedModelId}`,
        );
      if (!provider?.personalModelIds?.includes(normalizedModelId)) {
        throw new Error(`Personal Model There is no: ${normalizedProviderId}/${normalizedModelId}`);
      }
      return {
        providers: current.providers.set(
          normalizedProviderId,
          provider
            .withPersonalModelIds(
              provider.personalModelIds.filter((candidate) => candidate !== normalizedModelId),
            )
            .withModelOrder(
              normalizeModelOrder(
                inherited,
                provider.personalModelIds.filter((candidate) => candidate !== normalizedModelId),
                provider.modelOrder ?? [],
              ),
            ),
        ),
        models: current.models.deleteExact(normalizedProviderId, normalizedModelId),
        providerOrder: current.providerOrder,
      };
    });
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const dispose of this.#sourceDisposers.splice(0)) dispose();
    this.#listeners.clear();
  }

  #updatePersonal(
    transform: (current: ProviderConfigLayerSnapshot) => ProviderConfigLayerUpdate,
  ): Promise<ProviderConfigLayerSnapshot> {
    this.#assertNotDisposed();
    return this.#personalRepository.update((current) => ({
      // Provider/Model/Order only modifies your members and cannot delete the default option due to the shared file.
      defaultModelSelection: current.defaultModelSelection,
      modelRoleDefaults: current.modelRoleDefaults,
      predictiveRouting: current.predictiveRouting,
      predictiveOutcomeHistory: current.predictiveOutcomeHistory,
      ...transform(current),
    }));
  }

  #emit(reason: string): void {
    if (this.#disposed) return;
    for (const listener of this.#listeners) listener(reason || "changed");
  }

  #assertNotDisposed(): void {
    if (this.#disposed) throw new Error("ProviderConfigService already dispose");
  }
}

/**
 * The chat default for a model that was just added, or undefined when that model cannot run agent
 * tasks: it must be enabled, complete, visible and support tool calling. The reasoning level is the
 * model's highest, as for any new selection.
 */
function resolveAddedModelDefault(
  orvletBuiltin: ProviderConfigLayerSnapshot,
  next: ProviderConfigLayerUpdate,
  providerId: ProviderId,
  modelId: ModelId,
): ModelSelection | undefined {
  const resolution = new ProviderConfigResolver().resolve({
    orvletBuiltinProviders: orvletBuiltin.providers,
    orvletBuiltinProviderTemplates: orvletBuiltin.providerTemplates,
    personalProviders: next.providers,
    orvletBuiltinModelRules: orvletBuiltin.models,
    personalModels: next.models,
    personalProviderOrder: next.providerOrder,
  });
  const model = resolution.resolvedProviders
    .find((candidate) => candidate.providerId === providerId)
    ?.models.find((candidate) => candidate.modelId === modelId);
  if (!model?.selectable) return undefined;
  const registryConfig = createRegistryModelConfig(model.config);
  if (!registryConfig.ok || registryConfig.config.properties.supportsToolCall !== true) {
    return undefined;
  }
  const reasoningLevel = registryConfig.config.optionSpecs.reasoningLevel.values.at(-1);
  if (!reasoningLevel) return undefined;
  return { providerId, modelId, options: { reasoningLevel } };
}

function isStructurallyEmpty(value: unknown): boolean {
  if (value === undefined) return true;
  if (value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.length === 0;
  return Object.values(value).every(isStructurallyEmpty);
}

function assertProviderLabelMutationIsUnique(
  providerId: ProviderId,
  currentProviders: ProviderConfigMap,
  nextProviders: ProviderConfigMap,
): void {
  const currentLabel = currentProviders.getRule(providerId)?.providerName?.trim();
  const nextLabel = nextProviders.getRule(providerId)?.providerName?.trim();
  const currentKey = currentLabel?.toLocaleLowerCase();
  const nextKey = nextLabel?.toLocaleLowerCase();
  if (!nextKey || nextKey === currentKey) return;
  for (const candidate of nextProviders.rules()) {
    const candidateId = candidate.providerId;
    if (candidateId === providerId) continue;
    if (candidate.providerName?.trim().toLocaleLowerCase() === nextKey) {
      throw new Error(`Another provider is already named "${nextLabel}". Choose a different name.`);
    }
  }
}

function normalizePersonalProviderMembership(
  personal: ProviderConfig | undefined,
  builtin: ProviderConfig | undefined,
  inheritedModelIds?: readonly ModelId[],
): ProviderConfig | undefined {
  if (!personal) return undefined;
  const builtinModelIds = uniqueInOrder(inheritedModelIds ?? builtin?.builtinModelIds ?? []);
  const builtinSet = new Set(builtinModelIds);
  const personalModelIds = uniqueInOrder(personal.personalModelIds ?? []).filter(
    (modelId) => !builtinSet.has(modelId),
  );
  let normalized = personal.withPersonalModelIds(personalModelIds);
  if (personal.modelOrder !== undefined && personal.modelOrder !== null) {
    normalized = normalized.withModelOrder(
      normalizeModelOrder(builtinModelIds, personalModelIds, personal.modelOrder),
    );
  }
  return normalized;
}

function assertNonEmptyId(label: string, value: string): void {
  if (!value.trim()) throw new Error(`${label} must not be empty`);
}

function normalizeId(label: string, value: string): string {
  const normalized = value.trim();
  if (!normalized) throw new Error(`${label} must not be empty`);
  return normalized;
}

function uniqueInOrder<T extends string>(values: readonly T[]): T[] {
  const result: T[] = [];
  for (const value of values) if (!result.includes(value)) result.push(value);
  return result;
}

function normalizeProviderOrder(
  _orvletBuiltinProviders: ProviderConfigMap,
  personalProviders: ProviderConfigMap,
  requested: readonly ProviderId[],
): ProviderId[] {
  const personalIds = personalProviders
    .entries()
    .filter(([, config]) => config.group === "standard-personal")
    .map(([providerId]) => providerId);
  return [...resolveOwnedOrder([], personalIds, requested)];
}

function appendCurrentProviderOrder(
  orvletBuiltinProviders: ProviderConfigMap,
  personalProviders: ProviderConfigMap,
  currentOrder: readonly ProviderId[] | undefined,
  addedProviderId: ProviderId,
): ProviderId[] {
  const current = normalizeProviderOrder(
    orvletBuiltinProviders,
    personalProviders,
    currentOrder ?? [],
  );
  return normalizeProviderOrder(orvletBuiltinProviders, personalProviders, [
    ...current.filter((providerId) => providerId !== addedProviderId),
    addedProviderId,
  ]);
}

function normalizeModelOrder(
  builtinModelIds: readonly ModelId[],
  personalModelIds: readonly ModelId[],
  requested: readonly ModelId[],
): ModelId[] {
  return [...resolveOwnedOrder(builtinModelIds, personalModelIds, requested)];
}

function nextPersonalProviderId(
  occupied: ReadonlySet<ProviderId>,
  templateId?: ProviderTemplateId,
): ProviderId {
  const base = templateId ? normalizeProviderIdSeed(templateId) : "new-provider";
  if (!occupied.has(base)) return base;
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${base}-${suffix}`;
    if (!occupied.has(candidate)) return candidate;
  }
}

function normalizeProviderIdSeed(value: string): string {
  return (
    value
      .trim()
      .toLocaleLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "new-provider"
  );
}

function resolvePersonalProviderBaselines(
  orvletBuiltin: ProviderConfigLayerSnapshot,
  personalProviders: ProviderConfigMap,
): ProviderConfigMap {
  const personal = personalProviders.mapConfigs((config, _id, rule) => {
    const template = rule.templateId
      ? orvletBuiltin.providerTemplates?.get(rule.templateId)
      : undefined;
    return template ? template.config.overlay(config) : config;
  });
  return orvletBuiltin.providers.overlay(personal);
}

function resolveTemplateBaseline(
  builtin: ProviderConfigLayerSnapshot,
  providers: ProviderConfigMap,
  providerId: ProviderId,
): ProviderConfig | undefined {
  const templateId = providers.getRule(providerId)?.templateId;
  return templateId ? builtin.providerTemplates?.get(templateId)?.config : undefined;
}

function resolveProviderBuiltinModelIds(
  builtin: ProviderConfigLayerSnapshot,
  personalProviders: ProviderConfigMap,
  providerId: ProviderId,
): readonly ModelId[] {
  return (
    builtin.providers.get(providerId)?.builtinModelIds ??
    resolveTemplateBaseline(builtin, personalProviders, providerId)?.builtinModelIds ??
    []
  );
}

function nextPersonalProviderLabel(seed: string, providers: ProviderConfigMap): string {
  const base = seed.trim() || "new-provider";
  const labels = new Set(
    providers
      .rules()
      .map((provider) => provider.providerName?.trim().toLocaleLowerCase())
      .filter((label): label is string => Boolean(label)),
  );
  if (!labels.has(base.toLocaleLowerCase())) return base;
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${base} ${suffix}`;
    if (!labels.has(candidate.toLocaleLowerCase())) return candidate;
  }
}

/** Overlays one model's supported, imported metadata onto its existing configuration. */
function withProviderModelMetadata(
  existing: ModelConfig,
  entry: ProviderModelMetadataEntry,
): ModelConfig {
  const existingProperties = existing.properties;
  const existingOptionSpecs = existing.optionSpecs;
  return existing.overlay(
    new ModelConfig({
      properties: new ModelPropertiesConfig({
        ...(entry.contextWindow === undefined ? {} : { contextWindow: entry.contextWindow }),
        ...(entry.price === undefined
          ? {}
          : { price: { ...existingProperties?.price, ...entry.price } }),
        ...(entry.inputFormat === undefined
          ? {}
          : {
              inputFormat: {
                ...existingProperties?.inputFormat?.toJSON(),
                ...entry.inputFormat,
              },
            }),
        ...(entry.outputFormat === undefined
          ? {}
          : {
              outputFormat: {
                ...existingProperties?.outputFormat?.toJSON(),
                ...entry.outputFormat,
              },
            }),
      }),
      optionSpecs:
        entry.maxOutputTokens === undefined
          ? undefined
          : new ModelOptionSpecsConfig({
              maxOutputTokens: {
                ...existingOptionSpecs?.maxOutputTokens?.toJSON(),
                max: entry.maxOutputTokens,
              },
            }),
    }),
  );
}
