import { HYBRID_MODEL_ID } from "@orvlet/shared/hybrid-routing";
import { ORVLET_ENGINE_TEMPLATE_ID } from "@orvlet/shared/orvlet-engine";
import { isLocalNetworkHost } from "./config/local-network-host.js";
import type { ModelId, ProviderId } from "./config/index.js";
import type { Provider, ProviderModel } from "./resolver.js";
import type { ModelSelection } from "@orvlet/shared/model-selection";

export type { ModelSelection } from "@orvlet/shared/model-selection";

export type ModelSelectionOptions = NonNullable<ModelSelection["options"]>;

export type ModelSelectionValidation =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: "provider-not-found";
      readonly providerId: ProviderId;
    }
  | {
      readonly ok: false;
      readonly code: "model-not-found";
      readonly providerId: ProviderId;
      readonly modelId: ModelId;
    }
  | {
      readonly ok: false;
      readonly code: "reasoning-level-missing";
      readonly providerId: ProviderId;
      readonly modelId: ModelId;
    }
  | {
      readonly ok: false;
      readonly code: "reasoning-level-not-supported";
      readonly providerId: ProviderId;
      readonly modelId: ModelId;
      readonly reasoningLevel: string;
      readonly supportedLevels: readonly string[];
    };

export interface ProviderRegistryView {
  readonly revision: number;
  readonly providers: readonly Provider[];
}

export interface ProviderRegistryChangedEvent {
  readonly revision: number;
  readonly reason: string;
}

export class ProviderRegistry {
  #view: ProviderRegistryView;
  #providerById = new Map<ProviderId, Provider>();
  #modelByProviderId = new Map<ProviderId, Map<ModelId, ProviderModel>>();
  readonly #listeners = new Set<(event: ProviderRegistryChangedEvent) => void>();

  constructor(providers: readonly Provider[] = []) {
    this.#view = freezeView(0, providers);
    this.#rebuildIndexes();
  }

  getView(): ProviderRegistryView {
    return this.#view;
  }

  listProviders(): readonly Provider[] {
    return this.#view.providers;
  }

  getProvider(providerId: ProviderId): Provider | undefined {
    return this.#providerById.get(providerId);
  }

  getModel(providerId: ProviderId, modelId: ModelId): ProviderModel | undefined {
    return this.#modelByProviderId.get(providerId)?.get(modelId);
  }

  validateSelection(selection: ModelSelection): ModelSelectionValidation {
    if (!this.#providerById.has(selection.providerId)) {
      return {
        ok: false,
        code: "provider-not-found",
        providerId: selection.providerId,
      };
    }
    const model = this.getModel(selection.providerId, selection.modelId);
    if (!model) {
      return {
        ok: false,
        code: "model-not-found",
        providerId: selection.providerId,
        modelId: selection.modelId,
      };
    }
    return validateModelSelectionOptions(model, selection);
  }

  replace(providers: readonly Provider[], reason: string): void {
    this.#view = freezeView(this.#view.revision + 1, providers);
    this.#rebuildIndexes();
    const event = Object.freeze({ revision: this.#view.revision, reason });
    for (const listener of this.#listeners) listener(event);
  }

  onDidChange(listener: (event: ProviderRegistryChangedEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #rebuildIndexes(): void {
    const providerById = new Map<ProviderId, Provider>();
    const modelByProviderId = new Map<ProviderId, Map<ModelId, ProviderModel>>();
    for (const provider of this.#view.providers) {
      if (providerById.has(provider.providerId)) {
        throw new Error(`Registry There is repeat Provider: ${provider.providerId}`);
      }
      providerById.set(provider.providerId, provider);
      const models = new Map<ModelId, ProviderModel>();
      for (const model of provider.models) {
        if (models.has(model.modelId)) {
          throw new Error(
            `Registry There is repeat Model: ${provider.providerId}/${model.modelId}`,
          );
        }
        models.set(model.modelId, model);
      }
      modelByProviderId.set(provider.providerId, models);
    }
    this.#providerById = providerById;
    this.#modelByProviderId = modelByProviderId;
  }
}

/** Registry Sharing the same set of generals with default selection Model Option The test. */
export function validateModelSelectionOptions(
  // Depends on publishing Renderer of Option The fact is to avoid UI Also write an archive examination or building field class.
  model: {
    readonly config: {
      readonly optionSpecs: { readonly reasoningLevel: { readonly values: readonly string[] } };
    };
  },
  selection: ModelSelection,
): ModelSelectionValidation {
  const reasoningLevel = selection.options?.reasoningLevel;
  const reasoningSpec = model.config.optionSpecs.reasoningLevel;
  if (reasoningLevel === undefined) {
    return {
      ok: false,
      code: "reasoning-level-missing",
      providerId: selection.providerId,
      modelId: selection.modelId,
    };
  }
  if (!reasoningSpec.values.includes(reasoningLevel)) {
    return {
      ok: false,
      code: "reasoning-level-not-supported",
      providerId: selection.providerId,
      modelId: selection.modelId,
      reasoningLevel,
      supportedLevels: Object.freeze([...reasoningSpec.values]),
    };
  }
  return { ok: true };
}

function freezeView(revision: number, providers: readonly Provider[]): ProviderRegistryView {
  const visible = providers.filter((provider) => provider.config.visibility !== "hidden");
  const engine = visible.find((provider) => provider.templateId === ORVLET_ENGINE_TEMPLATE_ID && provider.models.some((m) => m.config.enabled && m.modelId !== HYBRID_MODEL_ID));
  const hosted = visible.some((provider) => {
    try {
      return provider.templateId !== ORVLET_ENGINE_TEMPLATE_ID &&
        !isLocalNetworkHost(new URL(provider.config.api.baseUrl ?? "").hostname) &&
        (!provider.config.access.apiKeyRequired || provider.config.access.hasApiKey || Boolean(provider.config.access.apiKey) || Boolean(provider.config.access.credentialSource)) &&
        provider.models.some((m) => m.config.enabled);
    } catch { return false; }
  });
  const frozenProviders = providers.map((provider) =>
    Object.freeze({
      providerId: provider.providerId,
      // The name and template are config Closing the copies when frozen will leave all Selection View Loss of data.
      providerName: provider.providerName,
      templateId: provider.templateId,
      config: provider.config,
      models: Object.freeze(
        [...provider.models.filter((m) => m.modelId !== HYBRID_MODEL_ID),
          ...(provider === engine && hosted ? [{ modelId: HYBRID_MODEL_ID, config: provider.models.find((m) => m.config.enabled && m.modelId !== HYBRID_MODEL_ID)!.config }] : []),
        ].map((model) =>
          Object.freeze({ modelId: model.modelId, config: model.config }),
        ),
      ),
    }),
  );
  return Object.freeze({ revision, providers: Object.freeze(frozenProviders) });
}
