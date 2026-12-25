/**
 * Settings operations behind "Fetch models" and "Detect local runtimes".
 *
 * The Host owns these because it owns the provider's saved credential: the key is read for the
 * single listing request and never reaches the renderer. Adding discovered models goes through the
 * same personal-model mutation as adding a model by hand.
 */
import {
  extractManualModelConfig,
  isLoopbackProviderBaseUrl,
  type ModelConfigObject,
  type ModelId,
  type ProviderId,
  type ProviderSettingsFacade,
  type ProviderSettingsModelView,
  type ProviderSettingsView,
} from "@orvlet/provider";
import { isProviderCredentialReference, parseProviderCredentialPayload } from "@orvlet/provider-node";
import { createServiceLogger } from "../logger/serviceLogger.js";
import { defaultToolProfileForDiscoveredModel } from "@orvlet/shared/model-config";
import { ORVLET_ENGINE_TEMPLATE_ID } from "@orvlet/shared/orvlet-engine";
import { detectLocalRuntimes, type DetectedLocalRuntime } from "./providerLocalRuntimeDetection.js";
import { discoveredModelFromEngine, type OrvletEnginePort } from "./orvletEnginePort.js";
import { discoverProviderModels, isLocalNetworkHost } from "./providerModelDiscovery.js";
import {
  configuredContextWindow,
  discoveredReasoningSpec,
  existingModelDiscoveryMetadata,
  remoteServingOf,
  servingReasoningConfig,
  servingRemoteProvenanceConfig,
  servingToolCallConfig,
} from "./providerModelDiscoveryReasoning.js";
import {
  CredentialSourceError,
  type ProviderCredentialSourceResolver,
} from "./credentialSources/credentialSourceResolver.js";
import {
  ProviderModelDiscoveryError,
  type DiscoveredModel,
  type DiscoveredRuntimeKind,
  type ProviderModelDiscoveryApiType,
} from "./providerModelDiscoveryTypes.js";

export type ProviderModelDiscoveryResponse =
  | {
      readonly ok: true;
      readonly runtime: DiscoveredRuntimeKind;
      readonly models: readonly DiscoveredModel[];
      readonly notes: readonly string[];
      /** Models the provider already has, so the list can mark them instead of offering duplicates. */
      readonly existingModelIds: readonly string[];
      /**
       * The context window each existing model is configured with, so the list can show where the
       * server now serves a smaller one (absent from Hosts of earlier builds).
       */
      readonly existingContextWindows?: Readonly<Record<string, number>>;
      /** Added models the server reports can reason while they offer only the default level. */
      readonly existingReasoningRefreshable?: readonly string[];
      /**
       * True when the provider's base URL is a loopback address, so the models run on this Mac
       * and the dialog can show whether they fit its memory (absent from earlier Hosts).
       */
      readonly loopbackEndpoint?: boolean;
    }
  | {
      readonly ok: false;
      readonly error: { readonly code: string; readonly message: string };
    };

export interface ProviderModelDiscoveryOperations {
  discoverModels(providerId: ProviderId): Promise<ProviderModelDiscoveryResponse>;
  addDiscoveredModels(
    providerId: ProviderId,
    runtime: DiscoveredRuntimeKind,
    models: readonly DiscoveredModel[],
  ): Promise<ProviderSettingsView>;
  detectLocalRuntimes(): Promise<readonly DetectedLocalRuntime[]>;
}

export interface ProviderModelDiscoveryDependencies {
  /** Reads a saved provider credential; absent when this Host has no credential store. */
  readonly loadCredential?: (credentialRef: string) => Promise<string | null>;
  readonly fetchImpl?: typeof fetch;
  /** This instance's Orvlet Engine; lists the models of Orvlet Engine providers (specs/orvlet-engine.md). */
  readonly orvletEngine?: Pick<OrvletEnginePort, "listModels" | "state">;
  /** Helper and Google ADC credentials for the listing request (specs/cloud-provider-credentials.md). */
  readonly credentialSources?: ProviderCredentialSourceResolver;
}

/** Bedrock serves no model listing on its runtime endpoint (specs/cloud-provider-credentials.md). */
const BEDROCK_DISCOVERY_MESSAGE =
  "Bedrock has no model listing on its runtime endpoint. Enter the Bedrock model or inference profile ids you have access to.";

const log = createServiceLogger("provider-model-discovery");


export function createProviderModelDiscoveryOperations(
  facade: ProviderSettingsFacade,
  ensureReady: () => Promise<void>,
  dependencies: ProviderModelDiscoveryDependencies = {},
): ProviderModelDiscoveryOperations {
  const findProvider = (providerId: ProviderId) =>
    facade.getView().providers.find((provider) => provider.providerId === providerId);

  return {
    async discoverModels(providerId) {
      await ensureReady();
      const provider = findProvider(providerId);
      const api = provider?.effectiveConfig.api;
      if (provider?.templateId === ORVLET_ENGINE_TEMPLATE_ID) {
        return discoverEngineModels(provider, dependencies);
      }
      if (!provider || !api?.type || !api.baseUrl) {
        return failure("provider-incomplete", "Set the provider's base URL before fetching its models.");
      }
      const source = provider.effectiveConfig.access?.credentialSource ?? undefined;
      if (api.type === "bedrock-converse" || source?.type === "aws") {
        return failure("unsupported", BEDROCK_DISCOVERY_MESSAGE);
      }
      try {
        const saved = await loadAuth(provider.effectiveConfig.access?.credentialRef, providerId, dependencies);
        let auth = saved;
        if (source) {
          if (!dependencies.credentialSources) {
            return failure("unauthorized", "This host cannot resolve the provider's credential source.");
          }
          const credential = await dependencies.credentialSources.resolve({
            providerId,
            source,
            loadStoredApiKey: async () => saved.apiKey,
          });
          const headers = { ...saved.headers, ...credential.headers };
          auth = {
            ...(credential.apiKey ? { apiKey: credential.apiKey } : {}),
            ...(Object.keys(headers).length > 0 ? { headers } : {}),
          };
        }
        const result = await discoverProviderModels({
          apiType: api.type as ProviderModelDiscoveryApiType,
          baseUrl: api.baseUrl,
          ...auth,
          ...(dependencies.fetchImpl ? { fetchImpl: dependencies.fetchImpl } : {}),
        });
        const localChat = isLocalBaseUrl(api.baseUrl!) && api.type === "openai-chat-completions";
        return {
          ok: true,
          runtime: result.runtime,
          models: result.models,
          notes: result.notes,
          ...existingModelDiscoveryMetadata(provider.models, result.models, localChat, api.type, result.runtime),
          loopbackEndpoint: isLoopbackProviderBaseUrl(api.baseUrl),
        };
      } catch (error) {
        if (error instanceof ProviderModelDiscoveryError) return failure(error.code, error.message);
        if (error instanceof CredentialSourceError) return failure("unauthorized", error.message);
        log.warn(undefined, "Model discovery failed", { providerId, error: describe(error) });
        return failure("failed", describe(error));
      }
    },

    async addDiscoveredModels(providerId, runtime, models) {
      await ensureReady();
      let view = facade.getView();
      const provider = view.providers.find((item) => item.providerId === providerId);
      if (!provider) throw new Error("The provider no longer exists.");
      const baseUrl = provider.effectiveConfig.api?.baseUrl;
      const isEngineProvider = provider.templateId === ORVLET_ENGINE_TEMPLATE_ID;
      const apiType = provider.effectiveConfig.api?.type ?? (isEngineProvider ? "openai-chat-completions" : undefined);
      const local = isEngineProvider || (baseUrl ? isLocalBaseUrl(baseUrl) : false);
      const existing = new Set(provider.models.map((model) => model.modelId));
      for (const model of models) {
        if (model.kind === "embedding") continue;
        if (existing.has(model.modelId)) {
          // An added model whose server now serves a smaller window than configured takes the
          // server's window; every larger request would be rejected (specs/provider-neutral-models.md).
          const current = view.providers
            .find((item) => item.providerId === providerId)
            ?.models.find((item) => item.modelId === model.modelId);
          const windowRefresh = current ? servingContextWindowConfig(current, model.contextWindow) : undefined;
          // A server that now reports reasoning also refreshes the model's reasoning levels (chat only).
          const reasoningRefresh =
            current && model.kind === "chat"
              ? (servingReasoningConfig(current, model, local && apiType === "openai-chat-completions", windowRefresh, apiType, runtime) ?? windowRefresh)
              : windowRefresh;
          // A server that now reports tool calling differently (the Orvlet Engine's `supports_tools`)
          // updates it, unless the user chose a Tool calling mode (chat only).
          const toolCallRefresh =
            current && model.kind === "chat"
              ? (servingToolCallConfig(current, model, reasoningRefresh) ?? reasoningRefresh)
              : reasoningRefresh;
          // Upstream serving follows the server's current report; a model no longer remote clears.
          const refreshed = current
            ? (servingRemoteProvenanceConfig(current, model, toolCallRefresh) ?? toolCallRefresh)
            : undefined;
          if (refreshed) {
            view = await facade.savePersonalModelDraft({
              providerId,
              originalModelId: model.modelId as ModelId,
              nextModelId: model.modelId as ModelId,
              personalConfig: refreshed,
              useRecommendedConfig: false,
              basedOnRevision: view.revision,
            });
          }
          continue;
        }
        const { inheritedConfig } = facade.resolveModelConfig({ providerId, modelId: model.modelId as ModelId });
        const config = discoveredModelConfig(inheritedConfig, model, {
          localChatCompletions: local && apiType === "openai-chat-completions",
          runtime,
          apiType,
        });
        // A model its endpoint reported without tool calling runs only through Text tool calls, and a
        // FIM-only completion model cannot run chat turns, so neither becomes the chat default
        // (specs/provider-neutral-models.md, specs/wisp-local-runtime-integration.md).
        const addOptions = { adoptAsDefaultWhenUnset: model.kind === "chat" && model.supportsToolCall !== false };
        const modelId = model.modelId as ModelId;
        view = config
          ? await facade.addPersonalModel(providerId, modelId, config, false, addOptions)
          : await facade.addPersonalModel(providerId, modelId, {}, true, addOptions);
        existing.add(model.modelId);
      }
      return view;
    },

    async detectLocalRuntimes() {
      return detectLocalRuntimes(dependencies.fetchImpl ? { fetchImpl: dependencies.fetchImpl } : {});
    },
  };
}

/**
 * Personal configuration for a discovered model, or undefined when the endpoint reported nothing
 * beyond the id (the catalog's recommended configuration then applies unchanged).
 */
export function discoveredModelConfig(
  inherited: ModelConfigObject,
  model: DiscoveredModel,
  context: {
    readonly localChatCompletions: boolean;
    readonly runtime: DiscoveredRuntimeKind;
    /** The provider's API format; Bedrock Converse never gets discovery-attached reasoning levels. */
    readonly apiType?: string | null;
  },
): ModelConfigObject | undefined {
  // Recursive Flint always reasons and, in long chats, can fall into repeating a tool call or anchor on an earlier
  // answer (ledger row "Flint follows each new instruction in a long chat"); its smaller coding tool set and the
  // compact prompt are the defaults the owner can change in the model editor.
  const isCompletionOnly = model.kind === "completion";
  const flintDefaults = !isCompletionOnly && /flint/iu.test(model.modelId);
  const reportsFacts =
    flintDefaults ||
    model.contextWindow !== undefined ||
    model.maxOutputTokens !== undefined ||
    model.supportsImage !== undefined ||
    model.supportsAudio !== undefined ||
    (!isCompletionOnly && model.supportsToolCall !== undefined) ||
    model.supportsJsonSchemaOutput !== undefined ||
    model.modelMemoryBytes !== undefined ||
    model.remoteModel !== undefined ||
    model.remoteHost !== undefined ||
    (!isCompletionOnly && model.supportsReasoning === true);
  if (!reportsFacts) return undefined;
  const manual = structuredClone(extractManualModelConfig(inherited)) as unknown as {
    properties: {
      contextWindow: number;
      inputFormat: { supportsImage: boolean; supportsAudio?: boolean };
      supportsToolCall?: boolean;
      supportsJsonSchemaOutput?: boolean;
      memoryBytes?: number;
      remoteServing?: { model?: string; host?: string };
      toolProfile?: "all" | "coding-agent" | "bash-only";
      promptProfile?: "compact";
    };
    optionSpecs: {
      reasoningLevel: { values: readonly string[]; map: string };
      maxOutputTokens: { max: number };
    };
  };
  if (model.contextWindow !== undefined) manual.properties.contextWindow = model.contextWindow;
  if (model.supportsImage !== undefined) manual.properties.inputFormat.supportsImage = model.supportsImage;
  // Audio is pinned only when the runtime reports it; otherwise it follows the recommended rules.
  if (model.supportsAudio !== undefined) manual.properties.inputFormat.supportsAudio = model.supportsAudio;
  else delete manual.properties.inputFormat.supportsAudio;
  // Only a reported value is pinned; an unreported one keeps following the recommended rules.
  if (!isCompletionOnly && model.supportsToolCall !== undefined) manual.properties.supportsToolCall = model.supportsToolCall;
  else delete manual.properties.supportsToolCall;
  // A runtime that reports structured output support gets JSON Schema requests, not the JSON-object fallback.
  if (model.supportsJsonSchemaOutput !== undefined) manual.properties.supportsJsonSchemaOutput = model.supportsJsonSchemaOutput;
  // Used by memory admission for local subagents (specs/local-model-agent-aids.md).
  if (model.modelMemoryBytes !== undefined) manual.properties.memoryBytes = model.modelMemoryBytes;
  // Upstream serving stays labelled on the saved model (specs/provider-neutral-models.md).
  const remoteServing = remoteServingOf(model);
  if (remoteServing) manual.properties.remoteServing = remoteServing;
  if (flintDefaults) {
    manual.properties.toolProfile = "coding-agent";
    manual.properties.promptProfile = "compact";
  } else if (!isCompletionOnly && manual.properties.toolProfile === undefined) {
    const smallLocalProfile = defaultToolProfileForDiscoveredModel({
      localEndpoint: context.localChatCompletions,
      contextWindow: model.contextWindow,
    });
    if (smallLocalProfile) manual.properties.toolProfile = smallLocalProfile;
  }
  const contextWindow = manual.properties.contextWindow;
  const outputLimit = model.maxOutputTokens ?? manual.optionSpecs.maxOutputTokens.max;
  // A reply cannot use the whole window: the prompt needs room too.
  manual.optionSpecs.maxOutputTokens.max = Math.max(1, Math.min(outputLimit, Math.floor(contextWindow / 2)));
  if (!isCompletionOnly) {
    const reasoningSpec = discoveredReasoningSpec(
      manual.optionSpecs.reasoningLevel,
      model,
      context.localChatCompletions,
      context.apiType,
      context.runtime,
    );
    if (reasoningSpec) manual.optionSpecs.reasoningLevel = reasoningSpec;
  }
  return manual as ModelConfigObject;
}

/**
 * The personal configuration that pins an added model to the window its server serves, or
 * undefined when the server reports no window or one at least as large as an already-configured
 * window. When the model has no configured window yet (e.g. Apple Private Cloud Compute whose
 * window is queried dynamically at runtime), the discovered window is persisted. The model's other
 * personal values (price, prompt size, pinned tool calling) are kept; the output limit is capped to
 * half the window so the prompt still fits.
 */
export function servingContextWindowConfig(
  model: Pick<ProviderSettingsModelView, "effectiveConfig" | "personalExactConfig">,
  servingContextWindow: number | undefined,
): ModelConfigObject | undefined {
  const configured = configuredContextWindow(model.effectiveConfig);
  if (
    servingContextWindow === undefined ||
    !Number.isInteger(servingContextWindow) ||
    servingContextWindow <= 0 ||
    (configured !== undefined && servingContextWindow >= configured)
  ) {
    return undefined;
  }
  const personal = structuredClone(model.personalExactConfig ?? {}) as Record<string, unknown> & {
    properties?: Record<string, unknown>;
    optionSpecs?: Record<string, unknown>;
  };
  const effectiveObj = (model.effectiveConfig ?? {}) as Record<string, unknown> & {
    properties?: Record<string, unknown>;
    optionSpecs?: Record<string, unknown> & { maxOutputTokens?: { max?: unknown } };
  };
  const effectiveForExtract =
    configured === undefined
      ? {
          ...effectiveObj,
          properties: {
            ...effectiveObj.properties,
            contextWindow: servingContextWindow,
          },
          optionSpecs: {
            ...effectiveObj.optionSpecs,
            maxOutputTokens: {
              ...effectiveObj.optionSpecs?.maxOutputTokens,
              max:
                typeof effectiveObj.optionSpecs?.maxOutputTokens?.max === "number"
                  ? effectiveObj.optionSpecs.maxOutputTokens.max
                  : Math.max(1, Math.floor(servingContextWindow / 2)),
            },
          },
        }
      : model.effectiveConfig;
  const manual = structuredClone(extractManualModelConfig(effectiveForExtract)) as unknown as {
    properties: Record<string, unknown> & { supportsToolCall?: boolean; inputFormat?: { supportsAudio?: boolean } };
    optionSpecs: Record<string, unknown> & { maxOutputTokens: { max: number } };
  };
  // Tool calling stays unpinned unless the user or discovery pinned it.
  if (personal.properties?.supportsToolCall === undefined) delete manual.properties.supportsToolCall;
  const personalInput = personal.properties?.inputFormat as { supportsAudio?: boolean } | undefined;
  if (personalInput?.supportsAudio === undefined) delete manual.properties.inputFormat?.supportsAudio;
  const outputLimit = Math.max(
    1,
    Math.min(manual.optionSpecs.maxOutputTokens.max, Math.floor(servingContextWindow / 2)),
  );
  return {
    ...personal,
    ...manual,
    properties: { ...personal.properties, ...manual.properties, contextWindow: servingContextWindow },
    optionSpecs: {
      ...personal.optionSpecs,
      ...manual.optionSpecs,
      maxOutputTokens: { ...manual.optionSpecs.maxOutputTokens, max: outputLimit },
    },
  } as unknown as ModelConfigObject;
}

async function loadAuth(
  credentialRef: string | null | undefined,
  providerId: string,
  dependencies: ProviderModelDiscoveryDependencies,
): Promise<{ apiKey?: string; headers?: Record<string, string> }> {
  if (!credentialRef || !isProviderCredentialReference(credentialRef) || !dependencies.loadCredential) return {};
  const raw = await dependencies.loadCredential(credentialRef);
  if (raw === null) {
    throw new ProviderModelDiscoveryError(
      "The saved API key is missing on this Mac. Enter it again in the provider settings.",
      "unauthorized",
    );
  }
  const payload = parseProviderCredentialPayload(raw, providerId);
  return {
    ...(payload.apiKey ? { apiKey: payload.apiKey } : {}),
    ...(payload.headers ? { headers: { ...payload.headers } } : {}),
  };
}

function isLocalBaseUrl(baseUrl: string): boolean {
  try {
    return isLocalNetworkHost(new URL(baseUrl).hostname);
  } catch {
    return false;
  }
}

/** An Orvlet Engine provider lists the chat models the engine found on this Mac. */
async function discoverEngineModels(
  provider: ProviderSettingsView["providers"][number],
  dependencies: ProviderModelDiscoveryDependencies,
): Promise<ProviderModelDiscoveryResponse> {
  if (!dependencies.orvletEngine) {
    return failure("unreachable", "The Orvlet Engine runs only in the Orvlet desktop app on this Mac.");
  }
  try {
    const models = await dependencies.orvletEngine.listModels(true);
    const state = await dependencies.orvletEngine.state();
    const loaded = state.status?.model
      ? { id: state.status.model.id, contextTokens: state.status.model.contextTokens }
      : undefined;
    const discoveredModels = models
      .filter((model) => model.kind === "chat")
      .map((model) => discoveredModelFromEngine(model, loaded));
    const apiType = provider.effectiveConfig.api?.type ?? "openai-chat-completions";
    return {
      ok: true,
      runtime: "orvlet-engine",
      models: discoveredModels,
      notes: discoveredModels.length > 0
        ? []
        : ["The Orvlet Engine found no MLX or GGUF chat model on this Mac (Hugging Face cache, LM Studio, Ollama or Orvlet's models folder)."],
      ...existingModelDiscoveryMetadata(provider.models, discoveredModels, true, apiType),
      loopbackEndpoint: true,
    };
  } catch (error) {
    return failure("unreachable", describe(error));
  }
}

function failure(code: string, message: string): ProviderModelDiscoveryResponse {
  return { ok: false, error: { code, message } };
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
