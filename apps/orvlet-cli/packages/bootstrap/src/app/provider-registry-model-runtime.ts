import { HYBRID_MODEL_ID, HYBRID_MODEL_LABEL } from "@orvlet/shared/hybrid-routing";
import type { AiSdkModelAdapter } from "@orvlet/adapters/model";
import type { Model } from "@orvlet/contracts";
import type { AgentRuntimeDeps } from "@orvlet/core";
import {
  type ModelSelection,
  type ModelSelectionValidation,
  type Provider,
  type ProviderModel,
  type ProviderRegistryView,
} from "@orvlet/provider";
import { createRegistrySelectionProtocolError } from "./provider-registry-selection.js";

export type RuntimeModelFactory = NonNullable<AgentRuntimeDeps["modelFactory"]>;

export interface ProviderRegistryModelSource {
  getView(): ProviderRegistryView;
  getProvider(providerId: string): Provider | undefined;
  getModel(providerId: string, modelId: string): ProviderModel | undefined;
  validateSelection(selection: ModelSelection): ModelSelectionValidation;
  onDidChange(listener: () => void): () => void;
}

type ApiProviderModelAdapter = Pick<AiSdkModelAdapter, "createModel">;

interface ApiProviderModelRuntimeOptions {
  readonly registry: ProviderRegistryModelSource;
  readonly modelAdapter: ApiProviderModelAdapter;
  readonly profileHomeKey?: string;
}

/**
 * Find exactly one complete fact from the business registry, and directly create a frozen static configuration Model.
 */
export class ApiProviderModelRuntime {
  readonly #registry: ProviderRegistryModelSource;
  readonly #modelAdapter: ApiProviderModelAdapter;
  #started = false;
  readonly #profileHomeKey?: string;

  constructor(options: ApiProviderModelRuntimeOptions) {
    this.#registry = options.registry;
    this.#profileHomeKey = options.profileHomeKey;
    this.#modelAdapter = options.modelAdapter;
  }

  readonly modelFactory: RuntimeModelFactory = (target): Model => {
    if (!this.#started) throw new Error("ApiProviderModelRuntime must first start() Create again Model");
    const validation = this.#registry.validateSelection(target.selection);
    if (!validation.ok) throw createRegistrySelectionProtocolError(validation);
    const providerId = target.selection.providerId;
    const modelId = target.selection.modelId;
    const provider = this.#registry.getProvider(providerId);
    if (!provider) throw new Error("Registry Selection Examination and Provider Index results are incompatible");
    const registryModel = this.#registry.getModel(providerId, modelId);
    if (!registryModel) throw new Error("Registry Selection Examination and Model Index results are incompatible");
    if (modelId === HYBRID_MODEL_ID) {
      // A metadata-only sentinel: no virtual ID, credentials or model request reaches a backend.
      const unavailable = () => { throw new Error("Hybrid / Auto must route an ordinary task turn before inference."); };
      const virtual: Model = {
        providerId: providerId as Model["providerId"], modelId: modelId as Model["modelId"],
        displayName: HYBRID_MODEL_LABEL, properties: registryModel.config.properties,
        optionSpecs: registryModel.config.optionSpecs, options: target.selection.options ?? {},
        bind: (options) => ({ ...virtual, options: { ...virtual.options, ...options } }),
        generateText: async () => unavailable(), streamText: unavailable,
      };
      return virtual;
    }
    return this.#createRegistryModel(provider, registryModel, target);
  };

  start(): void {
    if (this.#started) return;
    this.#started = true;
  }

  dispose(): void {
    this.#started = false;
  }

  #createRegistryModel(
    provider: Provider,
    registryModel: ProviderModel,
    target: Parameters<RuntimeModelFactory>[0],
  ): Model {
    const config = registryModel.config;
    // The output budget is a per-request Agent chain decision; ModelFactory must not silently wire it in.
    // Selection is done above the Registry boundary; Factory no longer undertakes any missing repair.
    const normalReasoningLevel = target.selection.options!.reasoningLevel!;
    if (this.#profileHomeKey && (provider.config.access.credentialSource || provider.templateId === "orvlet-engine")) {
      throw new Error("This credential source is unavailable in the isolated profile.");
    }
    return this.#modelAdapter.createModel({
      providerId: provider.providerId,
      providerTemplateId: provider.templateId,
      modelId: registryModel.modelId,
      providerConfig: provider.config,
      ...(this.#profileHomeKey ? { profileHomeKey: this.#profileHomeKey } : {}),
      modelConfig: config,
      options: {
        reasoningLevel: normalReasoningLevel,
      },
    });
  }
}
