import { lookasideStreamProgressMiddleware, requestsNativePromptProgress } from "./lookaside-stream-progress.js";
import { createLookasideWorkspaceFetch } from "./lookaside-workspace-fetch.js";
import type { LookasideWorkspacePort } from "./lookaside-workspace-port.js";
/* eslint-disable max-lines -- AI SDK model implementation; centralized maintenance of the provider factory, authentication and network error adaptation. Splitting it would make state synchronization more fragile. */
// ============================================================
// Vercel AI SDK model execution
// ============================================================

import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import {
  ModelErrorCode,
  type Logger,
  type ModelCredentialRefresh,
  type ModelCredentialRotation,
  type ModelId,
  type ModelProviderId,
  type ModelRequestAuth,
  type RequestServiceTierOverride,
} from "@orvlet/contracts";
import {
  compileModelOptionMaps,
  type CompiledModelOptionMaps,
  type ModelOptionValues,
} from "@orvlet/model-option-map";
import {
  createSameOriginRedirectFetch,
  CrossOriginCredentialRedirectError,
  isLocalNetworkHost,
  wispRookProtocol,
  mapProviderRequestOptions,
  resolveModelLifecycle,
  isLocalNetworkProviderBaseUrl,
  resolveModelToolWire,
  resolveProviderSurface,
  responsesSessionOptions,
  type ModelToolWirePlan,
  type ProviderApiType,
  type ProviderCredentialSource,
  type ProviderRequestOptions,
  type RegistryProviderConfig,
} from "@orvlet/provider";
import type { ModelLifecycleRecord, ModelRequestControls } from "@orvlet/shared/model-config";
import {
  FOUNDATION_MODELS_UNAVAILABLE_MESSAGE,
  isFoundationModelsBridgeUnavailable,
  resolveFoundationModelsAuthHeaders,
  resolveFoundationModelsBaseUrl,
} from "@orvlet/shared/foundation-models-endpoint";
import { AiSdkModelAdapterError } from "./errors.js";
import { isOrvletEngineBaseUrl, ORVLET_ENGINE_PLACEHOLDER_BASE_URL } from "@orvlet/shared/orvlet-engine";
import { createPromptCacheKeyFetch, selectPromptCacheKey, type PromptCacheKeyMode } from "./prompt-cache-key.js";
import { wrapLanguageModel, type LanguageModel } from "ai";
import { createNetworkProxyFetch } from "../network/proxy-fetch.js";
import { resolveProxyUrlForRequest, resolveTlsCaCertFile } from "../network/http-config.js";
import { createResponsesWebSocketFetch } from "./responses-websocket-fetch.js";
import { createResponsesBackgroundFetch } from "./responses-background-fetch.js";
import { createAnthropicCompatFetch } from "./anthropic-stream-compat.js";
import { normalizeModelTlsFailure } from "./failure-tls.js";
import { createProviderMtlsFetch } from "./provider-mtls-fetch.js";
import { createModelDirectFetch, type ModelDirectFetchOptions } from "./model-http-dispatcher.js";
import { thinkTagReasoningMiddleware } from "./think-tag-reasoning.js";
import {
  createQwenWireCompatFetch,
  isDashScopeCompatibleUrl,
  isQwenModelId,
} from "./qwen-wire-compat.js";
import { currentModelAttemptRequestId, streamCadenceObserverMiddleware } from "./stream-cadence.js";
import { serverTimingsMetadataExtractor } from "./server-timings.js";
import { servedModelMetadataExtractor } from "./served-model.js";
import { combineMetadataExtractors, createLogprobsFetch, tokenConfidenceMetadataExtractor } from "./token-confidence.js";

const serverTimingsAndConfidenceExtractor = combineMetadataExtractors(
  serverTimingsMetadataExtractor,
  tokenConfidenceMetadataExtractor,
  servedModelMetadataExtractor,
);
import { createUnsetSamplingFieldsFetch } from "./unset-sampling-fields-fetch.js";
import { createModelOptionMapFetch, type RawRequestBodyCapture } from "./model-option-map-fetch.js";
import { mergeModelRequestHeaders } from "./model-request-headers.js";
import { createLastModelRequestCaptureFetch } from "./last-model-request.js";
import { createCacheUsageReportFetch } from "./provider-cache-controls-row-1500.js";
import { createStreamActivityFetch } from "./stream-activity-fetch.js";
import { createCredentialRotationFetch } from "./credential-rotation-fetch.js";
import { createProviderRateLimitCaptureFetch } from "./provider-rate-limits.js";
import { createOpenAIResponsesJsonCompatFetch } from "./openai-responses-json-compat.js";
import { createOpenAIResponsesOutputIndexFetch } from "./openai-responses-output-index.js";
import { createOpenAIResponsesReasoningTextFetch } from "./openai-responses-reasoning-text.js";
import { createOpenAICompatibleJsonStreamCompatFetch, createWispRookChatFetch } from "./openai-chat-json-stream-compat.js";
import { createAnthropicCloudFetch } from "./anthropic-cloud-fetch.js";
import { createAnthropic5xRequestGuardFetch, type Anthropic5xFetchOptions } from "./anthropic-5x-rules.js";
import { createOllamaNativeChatFetch, isLocalOllamaEndpoint } from "./ollama-native-chat.js";
import { createOllamaCloudFailureFetch } from "./ollama-cloud-failure.js";

/** The Claude 5.x body layer of a bound model (specs/anthropic-5x-compatibility.md). */
export type Anthropic5xLayerOptions = Pick<Anthropic5xFetchOptions, "modelId" | "dropMismatchedThinking" | "toolAdditions">;
import { createBedrockConverseFetch } from "./bedrock-converse-fetch.js";
import { createCloudAuthFetch } from "./cloud-auth-fetch.js";
import { createProviderRequestOptionsFetch } from "./provider-request-options-fetch.js";
import { createProviderEntitlementFailureFetch } from "./provider-entitlement-failure.js";
import { createOrvletPromptCacheEligibilityFetch } from "./orvlet-prompt-cache-eligibility-fetch-row-482.js";
import {
  createModelCredentialDiagnosticRedactor,
  validateModelCredentialHeaders,
} from "./model-credential-safety.js";

export type AiSdkProviderKind = "openai" | "anthropic" | "openai-compatible";

export type EnvRecord = Record<string, string | undefined>;

interface AiSdkProviderConfig {
  access: RegistryProviderConfig["access"];
  kind: AiSdkProviderKind;
  apiKey?: string;
  baseURL: string;
  headers?: Record<string, string>;
  providerOptions?: Record<string, unknown>;
  name?: string;
  responseTimeoutMs?: number;
  /** How the runtime accepts a per-session prompt cache key (specs/provider-neutral-models.md). */
  promptCacheKeyMode?: PromptCacheKeyMode;
  apiType: ProviderApiType;
  /** Helper, AWS or Google ADC credential source (specs/cloud-provider-credentials.md). */
  credentialSource?: ProviderCredentialSource;
  /** AWS credentials of this request, when the source is AWS. */
  aws?: ModelRequestAuth["aws"];
  requestOptions?: ProviderRequestOptions;
  /** Mutual TLS client certificate and key files, Anthropic format only (specs/provider-mtls.md). */
  clientCertFile?: string;
  clientKeyFile?: string;
}

export interface AiSdkModelExecutionConfig {
  workspaceLookaside?: LookasideWorkspacePort;
  /** Default source information provided by the implementation environment; not the Provider persistence configuration. */
  defaultHeaders?: Readonly<Record<string, string>>;
  env?: EnvRecord;
  network?: AiSdkNetworkConfig;
}

export interface AiSdkModelExecutionOptions {
  logger?: Logger;
  transport?: ProviderFetch;
  /** Transport timeouts for direct requests; tests only. Defaults to MODEL_HTTP_DISPATCHER_TIMEOUTS. */
  directTransportTimeouts?: ModelDirectFetchOptions;
}

export interface AiSdkNetworkConfig {
  caCertFile?: string;
  httpProxy?: string;
  noProxy?: string;
}

export interface AiSdkResolvedModel {
  baseURL?: string;
  headers?: Record<string, string>;
  providerId: ModelProviderId;
  modelId: ModelId;
  model: LanguageModel;
  providerKind: AiSdkProviderKind;
  providerOptions?: Record<string, unknown>;
  rawRequestBodyCapture?: RawRequestBodyCapture;
  /** Private request-local redaction capability; never expose credential values in metadata. */
  redactCredentialDiagnostics?: (value: string) => string;
  /** The provider's own streaming stall bound, when the user set one. */
  responseTimeoutMs?: number;
  /**
   * Saved task presets of an Orvlet Engine model for this request (row 2927), by task kind; only set
   * when the request goes to the running engine's endpoint.
   */
  taskPresets?: ModelRequestAuth["taskPresets"];
  /**
   * The Orvlet Engine streams prompt progress when a request asks (`return_progress`); the runner then
   * reads its raw chunks (specs/provider-neutral-models.md "Waiting for the first token").
   */
  reportsPromptProgress?: boolean;
  /**
   * The request asks a Chat Completions provider for `logprobs`; the runner then reads raw chunks so
   * a request's `onTokenLogprobs` receives them while streaming (specs/loop-monitor.md).
   */
  streamsTokenLogprobs?: boolean;
  /**
   * Native or grammar forms of ApplyPatch and Bash for this model on an OpenAI Responses provider
   * (specs/model-capability-lifecycle.md "Tools on the wire"); absent: function tools.
   */
  toolWire?: ModelToolWirePlan;
}

export interface AiSdkBoundModelResolution {
  readonly resolved: AiSdkResolvedModel;
  resolveRequest(input: {
    readonly options: ModelOptionValues;
    readonly requestAuth?: ModelRequestAuth;
    /** Key rotation of a credential pool for this attempt (specs/credential-pools.md). */
    readonly credentialRotation?: ModelCredentialRotation;
    /** Sent only when the provider declares `api.promptCacheKey`. */
    readonly promptCacheKey?: string;
    /** Parallel subagents' shared key; used instead on `prompt_cache_key` providers (specs/subagent-prompt-cache-sharing.md). */
    readonly promptCacheFamilyKey?: string;
    /** Ask a Chat Completions provider for token log-probabilities (specs/confidence-aware-handoff.md). */
    readonly tokenConfidence?: boolean;
    /** Replaces a rejected credential of a credential source once (specs/cloud-provider-credentials.md). */
    readonly credentialRefresh?: ModelCredentialRefresh;
  }): AiSdkResolvedModel;
}

type LanguageModelFactory = (modelId: string) => LanguageModel;
type ProviderFetch = typeof globalThis.fetch;
type ProviderCode = string | number;

export interface ProviderBusinessErrorFetchOptions {
  caCertFile?: string;
  env?: EnvRecord;
  providerId: string;
  providerKind: AiSdkProviderKind;
  fetch?: ProviderFetch;
  httpProxy?: string;
  noProxy?: string;
}

export interface ProviderBusinessErrorOptions {
  providerCode?: ProviderCode;
  providerId: string;
  providerKind: AiSdkProviderKind;
  providerMessage?: string;
  providerRequestId?: string;
  responseBodySummary?: Record<string, unknown>;
  responseHeaders?: Record<string, string>;
  responseStatus?: number;
  statusCode?: number;
}

export class ProviderBusinessError extends Error {
  readonly code = "PROVIDER_BUSINESS_ERROR";
  readonly isProviderBusinessError = true;
  readonly providerCode?: ProviderCode;
  readonly providerId: string;
  readonly providerKind: AiSdkProviderKind;
  readonly providerMessage?: string;
  readonly providerRequestId?: string;
  readonly responseBodySummary?: Record<string, unknown>;
  readonly responseHeaders?: Record<string, string>;
  readonly responseStatus?: number;
  readonly statusCode?: number;

  constructor(options: ProviderBusinessErrorOptions) {
    const providerMessage =
      normalizeProviderMessage(options.providerMessage) ?? "Provider returned a business error.";
    super(providerMessage);
    this.name = "ProviderBusinessError";
    this.providerCode = options.providerCode;
    this.providerId = options.providerId;
    this.providerKind = options.providerKind;
    this.providerMessage = providerMessage;
    this.providerRequestId = options.providerRequestId;
    this.responseBodySummary = options.responseBodySummary;
    this.responseHeaders = options.responseHeaders;
    this.responseStatus = options.responseStatus;
    this.statusCode = options.statusCode;
  }
}

export function isProviderBusinessError(error: unknown): error is ProviderBusinessError {
  if (error instanceof ProviderBusinessError) {
    return true;
  }

  const record = asRecord(error);
  return record?.isProviderBusinessError === true && record.name === "ProviderBusinessError";
}

const MAX_BUSINESS_ERROR_BODY_CHARS = 64_000;
const MAX_PROVIDER_MESSAGE_CHARS = 1_000;
const PROVIDER_BUSINESS_ERROR_BODY_CLEANUP_TIMEOUT_MS = 1_000;
const PROVIDER_BUSINESS_ERROR_WRAPPER_CODE = "PROVIDER_BUSINESS_ERROR";
const SSE_FRAME_SEPARATOR_PATTERN = /\r\n\r\n|\n\n|\r\r/;
const AUTHORIZATION_HEADER_NAME = "Authorization";

export class AiSdkModelExecution {
  private readonly env: EnvRecord;
  private readonly defaultHeaders: Record<string, string>;
  private readonly network: AiSdkNetworkConfig;
  private readonly logger?: Logger;
  private readonly baseTransport?: ProviderFetch;
  private readonly directTransportTimeouts?: ModelDirectFetchOptions;
  private readonly providerTransports = new Map<string, ProviderFetch>();
  private readonly responsesWebSockets = new Map<string, ProviderFetch>();
  private engineTransport?: ProviderFetch;
  private readonly workspaceLookaside?: LookasideWorkspacePort;
  private readonly ollamaToolCallNames = new Map<string, string>();

  constructor(config: AiSdkModelExecutionConfig = {}, options: AiSdkModelExecutionOptions = {}) {
    this.workspaceLookaside = config.workspaceLookaside;
    this.env = config.env ?? process.env;
    this.defaultHeaders = { ...config.defaultHeaders };
    this.network = { ...config.network };
    this.logger = options.logger;
    this.baseTransport = options.transport;
    this.directTransportTimeouts = options.directTransportTimeouts;
  }

  async closeWorkspaceLookaside(): Promise<void> { await this.workspaceLookaside?.close?.(); }

  /**
   * Provider static facts fixed when a single Model is created.
   *
   * The request only covers API Key and Header; later Registry hot updates will not silently allow an already
   * created Model to change Endpoint, protocol, Provider Options or SDK Factory.
   */
  bindModel(input: {
    readonly providerId: string;
    readonly providerTemplateId?: string | null;
    readonly modelId: string;
    readonly providerConfig: RegistryProviderConfig;
    readonly ollamaNumCtx?: number;
    readonly preservedThinking?: boolean;
    readonly supportsJsonSchemaOutput: boolean;
    /** Claude 5.x request rules (specs/anthropic-5x-compatibility.md); absent means earlier rules. */
    readonly anthropic5x?: Anthropic5xLayerOptions;
    /** Controls the model accepts on this provider (specs/model-capability-lifecycle.md). */
    readonly requestControls?: ModelRequestControls | null;
    /** The model's availability records; only the provider's surface applies. */
    readonly lifecycle?: readonly ModelLifecycleRecord[] | null;
    readonly optionSpecs: {
      readonly reasoningLevel: { readonly map: string };
      readonly maxOutputTokens: { readonly map: string };
    };
  }): AiSdkBoundModelResolution {
    if (
      input.ollamaNumCtx !== undefined &&
      isLocalOllamaEndpoint(input.providerTemplateId, input.providerConfig.api?.baseUrl) &&
      input.providerConfig.api?.type !== "openai-chat-completions"
    ) {
      throw new Error("Per-request Ollama context requires the OpenAI-compatible chat endpoint to use native /api/chat.");
    }
    const snapshot = this.captureModelSnapshot(input);
    const optionMaps = compileModelOptionMaps(input.optionSpecs);
    return {
      // This is the underlying Model for non-executing requests; real requests must pass through resolveRequest to complete the connection options.
      resolved: this.resolveSnapshot(snapshot, undefined, undefined, undefined),
      resolveRequest: ({ options, requestAuth, promptCacheKey, promptCacheFamilyKey, credentialRotation, credentialRefresh, tokenConfidence }) =>
        this.resolveSnapshot(
          snapshot,
          requestAuth,
          optionMaps,
          options,
          selectPromptCacheKey(snapshot.providerConfig.promptCacheKeyMode, promptCacheKey, promptCacheFamilyKey),
          credentialRotation,
          credentialRefresh,
          tokenConfidence === true,
        ),
    };
  }

  private captureModelSnapshot(input: {
    readonly providerId: string;
    readonly providerTemplateId?: string | null;
    readonly modelId: string;
    readonly providerConfig: RegistryProviderConfig;
    readonly ollamaNumCtx?: number;
    readonly preservedThinking?: boolean;
    readonly supportsJsonSchemaOutput: boolean;
    readonly anthropic5x?: Anthropic5xLayerOptions;
    readonly requestControls?: ModelRequestControls | null;
    readonly lifecycle?: readonly ModelLifecycleRecord[] | null;
  }): AiSdkModelSnapshot {
    const configuredProvider = toAiSdkProviderConfig(input.providerId, input.providerConfig);
    // The well-known Apple Foundation Models endpoint goes to the bridge this desktop instance owns
    // (specs/foundation-models-supervision.md, "Port and endpoint"); the stored URL is unchanged.
    // Without a bridge of this instance the URL stays as stored and the transport refuses it.
    if (!isFoundationModelsBridgeUnavailable(configuredProvider.baseURL, this.env)) {
      const fmAuthHeaders = resolveFoundationModelsAuthHeaders(configuredProvider.baseURL, this.env);
      configuredProvider.baseURL = resolveFoundationModelsBaseUrl(configuredProvider.baseURL, this.env);
      if (fmAuthHeaders) {
        configuredProvider.headers = mergeModelRequestHeaders(fmAuthHeaders, configuredProvider.headers);
      }
    }
    // After the Model is rebuilt, the SDK only receives the user's Header, losing version and site association; to restore the public linkage boundaries,
    // Do not rely on the success of the signature; do not repeat or modify any Provider's or connected Model's configuration.
    configuredProvider.headers = mergeModelRequestHeaders(
      this.defaultHeaders,
      configuredProvider.headers,
    );
    const apiKey = this.resolveApiKey(configuredProvider);
    return {
      providerConfig: {
        ...configuredProvider,
        ...(apiKey ? { apiKey } : {}),
        ...(configuredProvider.headers ? { headers: { ...configuredProvider.headers } } : {}),
        ...(configuredProvider.providerOptions
          ? { providerOptions: { ...configuredProvider.providerOptions } }
          : {}),
      },
      providerId: input.providerId as ModelProviderId,
      modelId: input.modelId as ModelId,
      supportsJsonSchemaOutput: input.supportsJsonSchemaOutput,
      ...(input.providerTemplateId === undefined ? {} : { providerTemplateId: input.providerTemplateId }),
      ...(input.ollamaNumCtx === undefined ? {} : { ollamaNumCtx: input.ollamaNumCtx }),
      ...(input.preservedThinking === true ? { preservedThinking: true } : {}),
      ...(input.anthropic5x ? { anthropic5x: input.anthropic5x } : {}),
      ...(input.requestControls ? { requestControls: structuredClone(input.requestControls) } : {}),
      ...(input.lifecycle?.length ? { lifecycle: structuredClone(input.lifecycle) } : {}),
    };
  }

  private resolveSnapshot(
    snapshot: AiSdkModelSnapshot,
    requestAuth: ModelRequestAuth | undefined,
    optionMaps: CompiledModelOptionMaps | undefined,
    optionValues: ModelOptionValues | undefined,
    promptCacheKey?: string,
    credentialRotation?: ModelCredentialRotation,
    credentialRefresh?: ModelCredentialRefresh,
    tokenConfidence = false,
  ): AiSdkResolvedModel {
    const providerConfig = applyModelRequestAuth(snapshot.providerConfig, requestAuth);
    validateModelCredentialHeaders(providerConfig);
    // Keys a pool rotation switches to are redacted like the first one (specs/credential-pools.md).
    const redactor = createRotatingCredentialRedactor(providerConfig);
    // AWS secrets are never sent as a header value, so they are registered explicitly.
    registerAwsCredentialSecrets(redactor, providerConfig.aws);
    // When a Model is created, Provider facts must be frozen in the current binding. If providerId is cached
    // in the factory, it is wrong for a Model created after an update to recover the old Endpoint / Header / API Key.
    const rawRequestBodyCapture: RawRequestBodyCapture = {};
    // An Orvlet Engine provider is stored with the placeholder endpoint and given the running
    // engine's for this request.
    const engineEndpoint =
      snapshot.providerConfig.baseURL === ORVLET_ENGINE_PLACEHOLDER_BASE_URL &&
      providerConfig.baseURL !== ORVLET_ENGINE_PLACEHOLDER_BASE_URL;
    // The saved credential (account) that signs this request. Per-response records — rate limits,
    // the last-request capture — name it rather than the provider's active account, so a task on
    // a non-active account reports its quota under its own account (row 3073,
    // specs/rate-limits-and-reset.md). The Host resolved it; without one the active reference stands.
    const signingCredentialRef = requestAuth?.credentialRef ?? providerConfig.access.credentialRef ?? undefined;
    // Only such a provider is sent the non-standard return_progress field.
    const reportsPromptProgress = providerConfig.kind === "openai-compatible" && engineEndpoint;
    const factory = this.createFactory(
      snapshot.providerId,
      providerConfig,
      optionMaps,
      optionValues,
      rawRequestBodyCapture,
      snapshot.supportsJsonSchemaOutput,
      promptCacheKey,
      credentialRotation ? { rotate: credentialRotation, redactor } : undefined,
      { redactor, ...(credentialRefresh ? { refresh: credentialRefresh } : {}) },
      reportsPromptProgress,
      tokenConfidence,
      snapshot.anthropic5x,
      snapshot.ollamaNumCtx === undefined
        ? undefined
        : {
            ...(snapshot.providerTemplateId === undefined
              ? {}
              : { providerTemplateId: snapshot.providerTemplateId }),
            numCtx: snapshot.ollamaNumCtx,
            modelId: snapshot.modelId.toString(),
          },
      snapshot.providerTemplateId,
      {
        modelId: snapshot.modelId.toString(),
        ...(snapshot.requestControls ? { requestControls: snapshot.requestControls } : {}),
        ...(snapshot.lifecycle ? { lifecycle: snapshot.lifecycle } : {}),
      },
      engineEndpoint,
      signingCredentialRef,
      snapshot.preservedThinking === true,
    );
    return {
      ...(reportsPromptProgress ? { reportsPromptProgress } : {}),
      ...(tokenConfidence && providerConfig.kind === "openai-compatible" ? { streamsTokenLogprobs: true } : {}),
      baseURL: providerConfig.baseURL,
      headers: providerConfig.headers,
      providerId: snapshot.providerId,
      modelId: snapshot.modelId,
      model: factory(snapshot.modelId.toString()),
      providerKind: providerConfig.kind,
      providerOptions: withOpenAiResponsesReplayOptions(providerConfig, optionMaps, optionValues),
      ...(providerConfig.kind === "openai" && snapshot.requestControls
        ? {
            toolWire: resolveModelToolWire({
              apiType: providerConfig.apiType,
              ...(providerConfig.credentialSource ? { credentialSourceType: providerConfig.credentialSource.type } : {}),
              modelControls: snapshot.requestControls,
            }),
          }
        : {}),
      rawRequestBodyCapture,
      redactCredentialDiagnostics: redactor.redact,
      ...(providerConfig.responseTimeoutMs === undefined
        ? {}
        : { responseTimeoutMs: providerConfig.responseTimeoutMs }),
      ...(engineEndpoint && requestAuth?.taskPresets ? { taskPresets: requestAuth.taskPresets } : {}),
    };
  }

  private createFactory(
    providerId: string,
    providerConfig: AiSdkProviderConfig,
    optionMaps: CompiledModelOptionMaps | undefined,
    optionValues: ModelOptionValues | undefined,
    rawRequestBodyCapture: RawRequestBodyCapture,
    supportsJsonSchemaOutput: boolean,
    promptCacheKey?: string,
    rotation?: { rotate: ModelCredentialRotation; redactor: RotatingCredentialRedactor },
    cloud?: { redactor: RotatingCredentialRedactor; refresh?: ModelCredentialRefresh },
    reportsPromptProgress = false,
    tokenConfidence = false,
    anthropic5x?: Anthropic5xLayerOptions,
    ollamaNativeChat?: {
      readonly providerTemplateId?: string | null;
      readonly numCtx: number;
      readonly modelId: string;
    },
    providerTemplateId?: string | null,
    model?: {
      readonly modelId: string;
      readonly requestControls?: ModelRequestControls;
      readonly lifecycle?: readonly ModelLifecycleRecord[];
    },
    engineEndpoint = false,
    /** The saved credential (account) that signs this request (row 3073, specs/rate-limits-and-reset.md). */
    signingCredentialRef?: string,
    preservedThinking = false,
  ): LanguageModelFactory {
    const apiKey = this.resolveApiKey(providerConfig);
    const headers = providerConfig.headers;
    const source = providerConfig.credentialSource;
    // The surface this provider's requests reach (specs/model-capability-lifecycle.md).
    const surface = resolveProviderSurface({
      baseUrl: providerConfig.baseURL,
      credentialSourceType: source?.type ?? null,
    });
    // Signs AWS requests and replaces a rejected source credential once; innermost above the
    // pool rotation, so what it signs is exactly what is sent (specs/cloud-provider-credentials.md).
    const baseNetworkTransport = engineEndpoint ? this.resolveEngineTransport() : this.resolveProviderTransport(providerId);
    // Mutual TLS: a client certificate goes only to this Anthropic-format provider's own origin (specs/provider-mtls.md).
    const networkTransport =
      providerConfig.kind === "anthropic" && !engineEndpoint
        ? createProviderMtlsFetch({
            baseUrl: providerConfig.baseURL,
            clientCertFile: providerConfig.clientCertFile,
            clientKeyFile: providerConfig.clientKeyFile,
            caCertFile: resolveTlsCaCertFile({ caCertFile: this.network.caCertFile, env: this.env }),
            fetch: baseNetworkTransport,
          })
        : baseNetworkTransport;
    // Responses WebSocket mode replaces HTTP for this provider's `/responses` requests, below the
    // credential layers so the upgrade carries the request's own key (specs/openai-responses-websocket.md).
    const responsesTransport = responsesSessionOptions({ apiType: providerConfig.apiType, options: providerConfig.requestOptions }).webSocket
      ? this.resolveResponsesWebSocketTransport(providerId, providerConfig.baseURL, networkTransport)
      : networkTransport;
    // Background responses of hosted tools are created and polled over HTTP, only for requests the
    // HostedTool marks (specs/openai-responses-hosted-tools.md).
    const endpointTransport =
      providerConfig.apiType === "openai-responses" ? createResponsesBackgroundFetch(responsesTransport, networkTransport) : responsesTransport;
    const authTransport = createCloudAuthFetch(endpointTransport, {
      providerId,
      auth: {
        ...(apiKey ? { apiKey } : {}),
        ...(providerConfig.aws ? { aws: providerConfig.aws } : {}),
      },
      ...(source?.type === "aws" ? { aws: { region: source.region, service: "bedrock" } } : {}),
      ...(source && cloud?.refresh ? { refresh: cloud.refresh } : {}),
      credentialHeaderNames: Object.keys(headers ?? {}),
      onCredential: (auth) => {
        if (auth.apiKey) cloud?.redactor.add(auth.apiKey);
        registerAwsCredentialSecrets(cloud?.redactor, auth.aws);
      },
      ...(this.logger ? { logger: this.logger } : {}),
    });
    // Reads the rate-limit headers of every physical response, including a 429 that the pool
    // rotation above retries with another key (specs/rate-limits-and-reset.md).
    const transport = createProviderRateLimitCaptureFetch(authTransport, {
      providerId,
      ...(signingCredentialRef ? { credentialRef: signingCredentialRef } : {}),
    });
    // Below the request capture: a pool rotation re-sends the same request with another key of the
    // same provider before any response reaches the SDK (specs/credential-pools.md).
    const rotatingTransport =
      rotation && apiKey
        ? createCredentialRotationFetch(transport, {
            providerId,
            apiKey,
            // A configured header carries the key only when its whole value is the key.
            credentialHeaderNames: Object.keys(headers ?? {}),
            rotate: rotation.rotate,
            onKeyRotated: rotation.redactor.add,
            ...(this.logger ? { logger: this.logger } : {}),
          })
        : transport;
    // Innermost layer: keeps a redacted, in-memory copy of what goes on the wire
    // (specs/request-inspector.md).
    // Records whether each response reported cache counts at all; the SDK turns a missing count into 0
    // (specs/provider-cache-controls.md).
    const cacheReportTransport = createCacheUsageReportFetch(rotatingTransport, currentModelAttemptRequestId);
    const providerTransport = createLastModelRequestCaptureFetch(cacheReportTransport, {
      providerId,
      ...(signingCredentialRef ? { credentialRef: signingCredentialRef } : {}),
      ...(rotatingTransport !== transport ? { keyPool: true } : {}),
      redactCredentials:
        rotation?.redactor.redact ??
        cloud?.redactor.redact ??
        createModelCredentialDiagnosticRedactor(providerConfig),
    });
    const nativeOllamaTransport =
      ollamaNativeChat && providerConfig.apiType === "openai-chat-completions"
        ? createOllamaNativeChatFetch(providerTransport, {
            baseURL: providerConfig.baseURL,
            modelId: ollamaNativeChat.modelId,
            numCtx: ollamaNativeChat.numCtx,
            ...(ollamaNativeChat.providerTemplateId === undefined
              ? {}
              : { providerTemplateId: ollamaNativeChat.providerTemplateId }),
            toolCallNames: this.ollamaToolCallNames,
          })
        : providerTransport;
    // Bedrock and Vertex AI endpoints speak their own request and stream formats; the SDK above
    // this layer sees the protocol of the provider's API format (specs/cloud-provider-credentials.md).
    const dialectTransport =
      providerConfig.apiType === "bedrock-converse"
        ? createBedrockConverseFetch(providerTransport, { baseURL: providerConfig.baseURL })
        : providerConfig.apiType === "anthropic-messages" && source?.type === "aws"
          ? createAnthropicCloudFetch(providerTransport, { endpoint: "bedrock", baseURL: providerConfig.baseURL })
          : providerConfig.apiType === "anthropic-messages" && source?.type === "google-adc"
            ? createAnthropicCloudFetch(providerTransport, { endpoint: "vertex", baseURL: providerConfig.baseURL })
            : nativeOllamaTransport;
    // Raw stream activity for the sleep watch (specs/interrupted-turns.md), before any buffering.
    // It only observes response bytes: the privacy filter (above, on the executor), the credential
    // redirect guard and the request capture (below) are unchanged.
    // Ollama Cloud refusals that the Ollama server identified keep their meaning (sign-in, plan or
    // usage) instead of the generic authentication failure (specs/ollama-cloud-signin-v153-row-625.md).
    const ollamaCloudTransport = createOllamaCloudFailureFetch(dialectTransport, {
      providerTemplateId,
      baseURL: providerConfig.baseURL,
    });
    // A refusal of the model, its retirement or a refused setting keeps its meaning instead of a
    // generic authentication or request failure (specs/model-capability-lifecycle.md).
    const lifecycle = model
      ? resolveModelLifecycle({ records: model.lifecycle ?? [], surface }).current
      : undefined;
    const refusalTransport = model
      ? createProviderEntitlementFailureFetch(ollamaCloudTransport, {
          modelId: model.modelId,
          apiType: providerConfig.apiType,
          surface,
          ...(lifecycle ? { lifecycle } : {}),
        })
      : ollamaCloudTransport;
    const fetch = createStreamActivityFetch(
      createProviderBusinessErrorFetch({
        fetch: refusalTransport,
        providerId,
        providerKind: providerConfig.kind,
      }),
    );
    const rookProtocol = providerConfig.kind === "openai-compatible"
      ? wispRookProtocol(model?.modelId, providerConfig.baseURL, providerTemplateId)
      : undefined;
    const rookFetch = rookProtocol ? createWispRookChatFetch(fetch, rookProtocol) : fetch;
    // Runs after request/model option mapping but before the transport so private Engine eligibility
    // cannot be overridden by any body option and is absent from third-party requests.
    const eligibilityFetch = createOrvletPromptCacheEligibilityFetch({
      fetch: createLookasideWorkspaceFetch({ fetch: rookFetch, engineEndpoint, baseURL: providerConfig.baseURL, workspace: this.workspaceLookaside, preparationFetch: baseNetworkTransport }),
      providerId,
      baseURL: providerConfig.baseURL,
    });
    // Speed, answer length and reasoning summary, below the model's option map so a field the
    // model's rules set is kept and the reasoning summary sees the mapped reasoning object.
    // Last body check for Claude 5.x models, under the reasoning-level map and the request options
    // so it sees the body as sent (specs/anthropic-5x-compatibility.md).
    const rulesFetch =
      anthropic5x !== undefined && providerConfig.kind === "anthropic"
        ? createAnthropic5xRequestGuardFetch(eligibilityFetch, {
            providerId,
            ...anthropic5x,
            ...(this.logger ? { logger: this.logger } : {}),
          })
        : eligibilityFetch;
    const mapRequestOptions = (serviceTierOverride?: RequestServiceTierOverride) =>
      mapProviderRequestOptions({
        apiType: providerConfig.apiType,
        ...(source ? { credentialSourceType: source.type } : {}),
        options: serviceTierOverride
          ? { ...providerConfig.requestOptions, serviceTier: serviceTierOverride }
          : providerConfig.requestOptions,
        // Ultrafast is never sent to an endpoint on this Mac or the local network (Orvlet Engine
        // included; its endpoint is loopback).
        baseUrl: providerConfig.baseURL,
        // The model's own declaration, after the API format (specs/model-capability-lifecycle.md).
        ...(model?.requestControls ? { modelControls: model.requestControls } : {}),
        ...(model ? { modelId: model.modelId } : {}),
      });
    const requestOptionsFetch = createProviderRequestOptionsFetch(rulesFetch, {
      providerId,
      ...(model ? { modelId: model.modelId } : {}),
      mapping: mapRequestOptions(),
      resolveMapping: mapRequestOptions,
      ...(typeof optionValues?.reasoningLevel === "string" ? { reasoningLevel: optionValues.reasoningLevel } : {}),
      ...(typeof optionValues?.requestedReasoningLevel === "string"
        ? { requestedReasoningLevel: optionValues.requestedReasoningLevel }
        : {}),
      ...(typeof optionValues?.toolCallingMode === "string" ? { toolCallingMode: optionValues.toolCallingMode } : {}),
      ...(model?.requestControls
        ? {
            toolWireNotes: resolveModelToolWire({
              apiType: providerConfig.apiType,
              ...(source ? { credentialSourceType: source.type } : {}),
              modelControls: model.requestControls,
            }).notes,
          }
        : {}),
      ...(this.logger ? { logger: this.logger } : {}),
    });
    const optionFetch =
      optionMaps && optionValues
        ? createModelOptionMapFetch({
            capture: rawRequestBodyCapture,
            fetch: requestOptionsFetch,
            maps: optionMaps,
            values: optionValues,
            ...(providerConfig.kind === "openai-compatible" && preservedThinking
              ? { preservedThinking: true }
              : {}),
          })
        : requestOptionsFetch;
    // Outermost body patch, so the option-map capture and the request inspector see the key.
    const promptKeyedFetch =
      promptCacheKey && providerConfig.promptCacheKeyMode
        ? createPromptCacheKeyFetch({
            fetch: optionFetch,
            mode: providerConfig.promptCacheKeyMode,
            key: promptCacheKey,
          })
        : optionFetch;

    // Applied to the final body of every request (null sampling fields and empty stop lists are omitted).
    const requestFetch = createUnsetSamplingFieldsFetch(promptKeyedFetch);

    switch (providerConfig.kind) {
      case "openai": {
        const provider = createOpenAI({
          // An empty string (never undefined) stops the AI SDK from falling back to OPENAI_API_KEY
          // in the process environment and sending that key to a user-configured endpoint.
          apiKey: apiKey ?? "",
          baseURL: providerConfig.baseURL,
          // Raw `reasoning_text` (LM Studio and similar servers) is mapped onto the summary shape the
          // AI SDK reads, for both JSON and streamed responses; OpenAI summaries pass unchanged.
          // Streamed events without `output_index` (llama.cpp) get it first, from the item order.
          fetch: withoutEmptyCredentialHeaders(
            createOpenAIResponsesJsonCompatFetch(
              createOpenAIResponsesReasoningTextFetch(createOpenAIResponsesOutputIndexFetch(requestFetch)),
            ),
          ),
          headers,
        });
        return provider.responses as LanguageModelFactory;
      }

      case "anthropic": {
        const provider = createAnthropic({
          // Same as above for ANTHROPIC_API_KEY; keyless local servers get no credential header.
          apiKey: apiKey ?? "",
          baseURL: normalizeAnthropicBaseURL(providerConfig.baseURL),
          fetch: withoutEmptyCredentialHeaders(createAnthropicCompatFetch(requestFetch)),
          headers: withAnthropicAuthorizationHeader(apiKey, headers),
        });
        return provider as LanguageModelFactory;
      }

      case "openai-compatible": {
        const qwenCompatFetch = createQwenWireCompatFetch({
          fetch: requestFetch,
          ...(model ? { modelId: model.modelId } : {}),
          enableDashScopeCacheControl: isDashScopeCompatibleUrl(providerConfig.baseURL),
        });
        const streamCompatFetch = createOpenAICompatibleJsonStreamCompatFetch(qwenCompatFetch);
        const provider = createOpenAICompatible<string, string, string, string>({
          name: providerConfig.name ?? providerId,
          baseURL: providerConfig.baseURL,
          apiKey,
          fetch: tokenConfidence ? createLogprobsFetch({ fetch: streamCompatFetch, scope: `${providerId}\u0000${providerConfig.baseURL}` }) : streamCompatFetch,
          headers,
          // OpenAI Compatible streaming usage requires explicitly requesting Usage as part of the request.
          includeUsage: true,
          // Without this setting the SDK defaults to false; the declared supported Schema silently degrades to a JSON object.
          // Uses the binding's frozen model facts, not another capability checked out from the provider or the live Registry.
          supportsStructuredOutputs: supportsJsonSchemaOutput,
          // llama.cpp-style server timings (llama.cpp, the Orvlet Engine) for the turn footer, and the
          // token-probability confidence when it was asked for (specs/confidence-aware-handoff.md), and
          // the model the server reported it served (specs/model-cost-and-budgets.md, "/session").
          metadataExtractor: serverTimingsAndConfidenceExtractor,
          // Streamed prompt progress from the Orvlet Engine for the waiting row; token
          // log-probabilities only when the task's routing asked for them.
          ...(reportsPromptProgress
            ? { transformRequestBody: (args: Record<string, unknown>) => (args.stream === true && requestsNativePromptProgress() ? { ...args, return_progress: true } : args) }
            : {}),
        });
        // Local chat-completions servers without a reasoning parser send thinking as raw <think>
        // tags in the answer text; move it to the reasoning channel so it is neither shown,
        // persisted nor replayed as answer text. Remote Qwen endpoints wrap with non-buffering
        // explicit <think>/<thinking> extraction and orphan closing-tag filtering when structured
        // reasoning is absent; other remote providers pass through untouched with no buffering.
        const localEndpoint = isLocalNetworkBaseURL(providerConfig.baseURL);
        if (!localEndpoint) {
          return (modelId: string) => {
            const baseModel = provider(modelId);
            if (!isQwenModelId(modelId)) return baseModel;
            return wrapLanguageModel({
              model: baseModel,
              middleware: [
                thinkTagReasoningMiddleware({
                  detectCloseOnly: false,
                  stripLeadingOrphanCloseTag: true,
                }),
              ],
            });
          };
        }
        return (modelId: string) =>
          wrapLanguageModel({
            model: provider(modelId),
            // The cadence observer is innermost: it sees deltas before the tag parser holds them
            // (specs/request-timing.md).
            middleware: [...(engineEndpoint && this.workspaceLookaside ? [lookasideStreamProgressMiddleware(this.workspaceLookaside)] : []), thinkTagReasoningMiddleware(), streamCadenceObserverMiddleware()],
          });
      }
    }
  }

  private resolveApiKey(providerConfig: AiSdkProviderConfig): string | undefined {
    return providerConfig.apiKey;
  }

  /**
   * This window's Orvlet Engine listens on 127.0.0.1 with a per-process token (specs/orvlet-engine.md),
   * so its requests go straight there: never through Orvlet's HTTP proxy, which would see the token
   * and cannot reach this Mac's loopback address anyway.
   */
  private resolveEngineTransport(): ProviderFetch {
    this.engineTransport ??= refuseCrossOriginRedirects(
      this.baseTransport ?? createModelDirectFetch(this.directTransportTimeouts),
    );
    return this.engineTransport;
  }

  /** One WebSocket transport (and its lanes) per provider endpoint, kept for the adapter's life. */
  private resolveResponsesWebSocketTransport(providerId: string, baseURL: string, inner: ProviderFetch): ProviderFetch {
    const key = `${providerId}\u0000${baseURL}`;
    const current = this.responsesWebSockets.get(key);
    if (current) return current;
    const transport = createResponsesWebSocketFetch(inner, {
      providerId,
      refuse: (url) =>
        resolveProxyUrlForRequest(url, { env: this.env, httpProxy: this.network.httpProxy, noProxy: this.network.noProxy })
          ? "requests to this endpoint go through a configured proxy, which the WebSocket transport does not use. Choose the HTTP transport or remove the proxy."
          : resolveTlsCaCertFile({ caCertFile: this.network.caCertFile, env: this.env })
            ? "a custom certificate authority is configured, which the WebSocket transport does not use. Choose the HTTP transport."
            : undefined,
      ...(this.logger ? { logger: this.logger } : {}),
    });
    this.responsesWebSockets.set(key, transport);
    return transport;
  }

  private resolveProviderTransport(providerId: string): ProviderFetch {
    const current = this.providerTransports.get(providerId);
    if (current) {
      return current;
    }
    // Requests go to the user-selected endpoint. httpProxy / noProxy and a custom CA are resolved
    // per request URL by the proxy-aware fetch; direct requests use the model dispatcher, which
    // leaves stall detection to the stream idle timeout instead of undici's 300 s defaults.
    // Redirects are followed only within the same origin; a redirect to another origin would
    // forward custom key headers such as x-api-key and is refused (specs/credential-pools.md).
    const transport = refuseCrossOriginRedirects(
      refuseUnavailableFoundationModelsBridge(
        createProviderTransportFetch({
          caCertFile: this.network.caCertFile,
          env: this.env,
          fetch: this.baseTransport ?? createModelDirectFetch(this.directTransportTimeouts),
          httpProxy: this.network.httpProxy,
          noProxy: this.network.noProxy,
        }),
        this.env,
      ),
    );
    this.providerTransports.set(providerId, transport);
    return transport;
  }
}

/**
 * Every provider request is sent with `redirect: "manual"`. A redirect to another origin fails with
 * a clear, non-retryable error that names the target origin and sends nothing there.
 */
export function refuseCrossOriginRedirects(fetch: ProviderFetch): ProviderFetch {
  const guarded = createSameOriginRedirectFetch(fetch);
  return async (input, init) => {
    try {
      return await guarded(input, init);
    } catch (error) {
      if (error instanceof CrossOriginCredentialRedirectError) {
        throw new AiSdkModelAdapterError(ModelErrorCode.InvalidModelRequest, error.message);
      }
      throw error;
    }
  };
}

function requestUrl(input: Parameters<ProviderFetch>[0]): string {
  if (typeof input === "string") return input;
  return input instanceof URL ? input.href : input.url;
}

/**
 * A request to the well-known Apple Foundation Models endpoint while this desktop instance has no
 * bridge of its own fails with a clear, non-retryable error; it is never sent to 18090, where
 * another instance's helper may listen (specs/foundation-models-supervision.md).
 */
function refuseUnavailableFoundationModelsBridge(fetch: ProviderFetch, env: EnvRecord): ProviderFetch {
  return (input, init) => {
    if (isFoundationModelsBridgeUnavailable(requestUrl(input), env)) {
      return Promise.reject(
        new AiSdkModelAdapterError(ModelErrorCode.InvalidModelRequest, FOUNDATION_MODELS_UNAVAILABLE_MESSAGE),
      );
    }
    return fetch(input, init);
  };
}

interface AiSdkModelSnapshot {
  readonly supportsJsonSchemaOutput: boolean;
  readonly anthropic5x?: Anthropic5xLayerOptions;
  readonly requestControls?: ModelRequestControls;
  readonly lifecycle?: readonly ModelLifecycleRecord[];
  readonly providerTemplateId?: string | null;
  readonly ollamaNumCtx?: number;
  readonly preservedThinking?: boolean;
  readonly providerConfig: AiSdkProviderConfig;
  readonly providerId: ModelProviderId;
  readonly modelId: ModelId;
}

interface RotatingCredentialRedactor {
  readonly redact: (value: string) => string;
  readonly add: (apiKey: string) => void;
}

/** The request's credential redactor, extended with every key a pool rotation switches to. */
function createRotatingCredentialRedactor(providerConfig: AiSdkProviderConfig): RotatingCredentialRedactor {
  const base = createModelCredentialDiagnosticRedactor(providerConfig);
  const rotated: Array<(value: string) => string> = [];
  return {
    redact: (value) => rotated.reduce((text, redact) => redact(text), base ? base(value) : value),
    add: (apiKey) => {
      const redact = createModelCredentialDiagnosticRedactor({ apiKey });
      if (redact) rotated.push(redact);
    },
  };
}

function toAiSdkProviderConfig(
  providerId: string,
  config: RegistryProviderConfig,
): AiSdkProviderConfig {
  const common = {
    ...(config.access.apiKey ? { apiKey: config.access.apiKey } : {}),
    baseURL: config.api.baseUrl,
    ...(config.api.headers ? { headers: { ...config.api.headers } } : {}),
    providerOptions: {
      apiFormat: config.api.type,
      // Stateless Responses turns: the SDK then replays reasoning items in full instead of item
      // references (specs/openai-responses-stateless-reasoning.md).
      ...(responsesSessionOptions({ apiType: config.api.type, options: config.api.requestOptions }).stateless
        ? { openai: { store: false } }
        : {}),
    },
    access: config.access,
    ...(config.api.responseTimeoutMs == null
      ? {}
      : { responseTimeoutMs: config.api.responseTimeoutMs }),
    ...(config.api.promptCacheKey ? { promptCacheKeyMode: config.api.promptCacheKey } : {}),
    apiType: config.api.type,
    ...(config.access.credentialSource ? { credentialSource: config.access.credentialSource } : {}),
    ...(config.api.requestOptions ? { requestOptions: config.api.requestOptions } : {}),
    ...(config.api.clientCertFile ? { clientCertFile: config.api.clientCertFile } : {}),
    ...(config.api.clientKeyFile ? { clientKeyFile: config.api.clientKeyFile } : {}),
  };
  switch (config.api.type) {
    case "anthropic-messages":
      return { kind: "anthropic", ...common };
    case "openai-responses":
      return { kind: "openai", ...common };
    case "openai-chat-completions":
      return { kind: "openai-compatible", name: providerId, ...common };
    // Converse is translated from Chat Completions below the SDK (bedrock-converse-fetch.ts).
    case "bedrock-converse":
      return { kind: "openai-compatible", name: providerId, ...common };
  }
  throw new Error(`Unsupported Provider API type: ${String(config.api.type)}`);
}

export const OPENAI_ENCRYPTED_REASONING_INCLUDE = "reasoning.encrypted_content" as const;

/**
 * Adds explicit `include: ["reasoning.encrypted_content"]` for stateless OpenAI Responses calls
 * (`store: false`) whenever the active model option map produces a `reasoning` object.
 *
 * The AI SDK only auto-injects `reasoning.encrypted_content` for a hardcoded allowlist of known
 * reasoning models (`o1`/`o3`/`gpt-5*`), which misses newer or custom model IDs (such as `gpt-6`),
 * while non-reasoning models reject `include: ["reasoning.encrypted_content"]` with HTTP 400.
 * Providers without Response storage Off (`store !== false`) remain unchanged.
 */
export function withOpenAiResponsesReplayOptions(
  providerConfig: Pick<AiSdkProviderConfig, "kind" | "apiType" | "providerOptions">,
  optionMaps: CompiledModelOptionMaps | undefined,
  optionValues: ModelOptionValues | undefined,
): Record<string, unknown> | undefined {
  const providerOptions = providerConfig.providerOptions;
  if (providerConfig.kind !== "openai" || providerConfig.apiType !== "openai-responses") {
    return providerOptions;
  }
  const openaiOptions = asRecord(providerOptions?.openai);
  if (openaiOptions?.store !== false) {
    return providerOptions;
  }
  const optionFragment = optionMaps && optionValues ? optionMaps.apply({}, optionValues) : {};
  if (!asRecord(optionFragment.reasoning)) {
    return providerOptions;
  }
  const existingInclude = Array.isArray(openaiOptions.include)
    ? openaiOptions.include.filter((entry): entry is string => typeof entry === "string")
    : [];
  const include = existingInclude.includes(OPENAI_ENCRYPTED_REASONING_INCLUDE)
    ? existingInclude
    : [...existingInclude, OPENAI_ENCRYPTED_REASONING_INCLUDE];
  return {
    ...providerOptions,
    openai: {
      ...openaiOptions,
      store: false,
      include,
    },
  };
}

function applyModelRequestAuth(
  providerConfig: AiSdkProviderConfig,
  requestAuth: ModelRequestAuth | undefined,
): AiSdkProviderConfig {
  if (!requestAuth) return providerConfig;
  // Only an Orvlet Engine provider (stored with the placeholder endpoint) follows the running
  // engine's loopback endpoint; any other provider keeps the endpoint the user configured.
  const engineBaseUrl =
    requestAuth.baseUrl &&
    providerConfig.baseURL === ORVLET_ENGINE_PLACEHOLDER_BASE_URL &&
    isOrvletEngineBaseUrl(requestAuth.baseUrl)
      ? requestAuth.baseUrl
      : undefined;
  // A pooled local endpoint (specs/ollama-endpoint-pools.md) is followed only by a provider that
  // has a local endpoint pool, and only to another local-network address.
  const poolBaseUrl =
    !engineBaseUrl &&
    requestAuth.endpoint &&
    (providerConfig.access.endpointPool?.providerIds.length ?? 0) > 0 &&
    isLocalNetworkProviderBaseUrl(providerConfig.baseURL) &&
    isLocalNetworkProviderBaseUrl(requestAuth.endpoint.baseUrl)
      ? requestAuth.endpoint.baseUrl
      : undefined;
  return {
    ...providerConfig,
    ...(engineBaseUrl ? { baseURL: engineBaseUrl } : {}),
    ...(poolBaseUrl ? { baseURL: poolBaseUrl } : {}),
    ...(requestAuth.apiKey ? { apiKey: requestAuth.apiKey } : {}),
    ...(requestAuth.headers
      ? { headers: mergeModelRequestHeaders(providerConfig.headers, requestAuth.headers) }
      : {}),
    // AWS credentials are used only by a provider whose source is AWS.
    ...(requestAuth.aws && providerConfig.credentialSource?.type === "aws" ? { aws: requestAuth.aws } : {}),
  };
}

function registerAwsCredentialSecrets(
  redactor: RotatingCredentialRedactor | undefined,
  aws: ModelRequestAuth["aws"] | undefined,
): void {
  if (!redactor || !aws) return;
  redactor.add(aws.secretAccessKey);
  if (aws.sessionToken) redactor.add(aws.sessionToken);
  redactor.add(aws.accessKeyId);
}

function withAnthropicAuthorizationHeader(
  apiKey: string | undefined,
  headers: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!apiKey || hasHeader(headers, AUTHORIZATION_HEADER_NAME)) {
    return headers;
  }

  // Anthropic-compatible gateways may read either x-api-key or a Bearer Authorization header, so
  // send both; an Authorization header configured explicitly by the user takes precedence.
  return {
    [AUTHORIZATION_HEADER_NAME]: `Bearer ${apiKey}`,
    ...headers,
  };
}

const CREDENTIAL_HEADER_NAMES = ["authorization", "x-api-key"] as const;

/**
 * Removes credential headers that carry no credential. With no API key configured (typical for a
 * local runtime on loopback) the AI SDK still emits `x-api-key: ` or `Authorization: Bearer `;
 * some servers reject such a header as a malformed or invalid key, and none need it.
 */
export function withoutEmptyCredentialHeaders(fetch: ProviderFetch): ProviderFetch {
  return (input, init) => {
    if (!init?.headers) return fetch(input, init);
    const headers = new Headers(init.headers);
    let removed = false;
    for (const name of CREDENTIAL_HEADER_NAMES) {
      const value = headers.get(name)?.trim();
      if (value !== undefined && (value === "" || /^bearer$/i.test(value))) {
        headers.delete(name);
        removed = true;
      }
    }
    if (!removed) return fetch(input, init);
    return fetch(input, { ...init, headers: Object.fromEntries(headers.entries()) });
  };
}

/** Whether the endpoint runs on this machine or the local network (same rule as provider config). */
export function isLocalNetworkBaseURL(baseURL: string | undefined): boolean {
  if (!baseURL) return false;
  try {
    return isLocalNetworkHost(new URL(baseURL).hostname);
  } catch {
    return false;
  }
}

function hasHeader(headers: Record<string, string> | undefined, name: string): boolean {
  if (!headers) {
    return false;
  }
  const normalizedName = name.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === normalizedName);
}

function normalizeAnthropicBaseURL(baseURL: string | undefined): string | undefined {
  const trimmed = baseURL?.trim();
  if (!trimmed) {
    return undefined;
  }

  try {
    const url = new URL(trimmed);
    const pathname = url.pathname.replace(/\/+$/u, "");
    if (pathname.toLowerCase().endsWith("/v1")) {
      url.pathname = pathname;
      return url.href;
    }

    // Anthropic's AI SDK provider appends /messages to baseURL, so explicit
    // gateway roots must include the /v1 API prefix at the adapter boundary.
    url.pathname = `${pathname}/v1`;
    return url.href;
  } catch {
    const withoutTrailingSlash = trimmed.replace(/\/+$/u, "");
    return withoutTrailingSlash.toLowerCase().endsWith("/v1")
      ? withoutTrailingSlash
      : `${withoutTrailingSlash}/v1`;
  }
}

export function createProviderBusinessErrorFetch(
  options: ProviderBusinessErrorFetchOptions,
): ProviderFetch {
  const baseFetch = createProviderProxyFetch(options);

  return async (input, init) => {
    let response: Response;
    try {
      response = await baseFetch(input, init);
    } catch (error) {
      throw normalizeModelTlsFailure(error);
    }

    // Some gateways reject a request with HTTP 403 and a JSON business-error body that is not always
    // labelled Content-Type: application/json. If the body were read only for JSON content types,
    // the 403 would reach the AI SDK unexplained, the request could end as an empty completion, and
    // core would finally report a suspicious empty response.
    if (!response.ok) {
      const nonOkBusinessError = await detectProviderBusinessError(response, options);
      if (nonOkBusinessError) {
        await consumeBusinessErrorResponseBodyBestEffort(response);
        throw nonOkBusinessError;
      }
    }

    if (responseMayContainSseBusinessError(response)) {
      return createProviderBusinessErrorSseResponse(response, options);
    }

    const businessError = await detectProviderBusinessError(response, options);
    if (businessError) {
      await consumeBusinessErrorResponseBodyBestEffort(response);
      throw businessError;
    }
    return response;
  };
}

async function consumeBusinessErrorResponseBodyBestEffort(response: Response): Promise<void> {
  const body = response.body;
  if (!body) return;

  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    // The business error detection of consumption is response.clone(); only cancel The original tee when the branch,
    // Undici of cancel Promise Complete and not guaranteed that the connection is re-use, continuously 429 The connectivity will be over.
    // Identified business errors 64KB The upper limit protection, the full consumption of the original branch after connection can be stable reuse;
    // Unusual stream When never shrinking is by cleaning the bottom of the upper boundary, it cannot block the original errors that have already been resolved.
    await Promise.race([
      response.arrayBuffer().then(() => undefined),
      new Promise<void>((resolve) => {
        timeout = setTimeout(resolve, PROVIDER_BUSINESS_ERROR_BODY_CLEANUP_TIMEOUT_MS);
      }),
    ]);
  } catch {
    // Cleanup failure must not replace the already resolved provider The original mistake.
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

interface ProviderProxyFetchOptions {
  caCertFile?: string;
  env?: EnvRecord;
  fetch?: ProviderFetch;
  httpProxy?: string;
  noProxy?: string;
}

function createProviderProxyFetch(options: ProviderProxyFetchOptions): ProviderFetch {
  // Node of global fetch Not automatically read HTTP_PROXY/http_proxy.
  // model provider and MCP HTTP transport Repeat the same layer proxy-aware fetch, Avoid multiple export rules.
  return createNetworkProxyFetch(options);
}

/** Direct user-selected model transport, retaining proxy, no-proxy and custom CA policy. */
function createProviderTransportFetch(options: ProviderProxyFetchOptions): ProviderFetch {
  // Send only to the user-selected endpoint; never rewrite through a product gateway.
  return createProviderProxyFetch(options);
}

async function detectProviderBusinessError(
  response: Response,
  options: ProviderBusinessErrorFetchOptions,
): Promise<ProviderBusinessError | undefined> {
  if (!responseMayContainBusinessJson(response)) {
    return undefined;
  }

  let body: unknown;
  try {
    const text = await readLimitedResponseText(response);
    if (text === undefined || text.trim().length === 0) {
      return undefined;
    }
    body = JSON.parse(text);
  } catch {
    return undefined;
  }

  const failure = readProviderBusinessFailureFromBody(body);
  if (!failure) {
    return undefined;
  }

  return new ProviderBusinessError({
    providerCode: failure.providerCode,
    providerId: options.providerId,
    providerKind: options.providerKind,
    providerMessage: failure.providerMessage,
    providerRequestId: failure.providerRequestId,
    responseBodySummary: failure.responseBodySummary,
    // fetch The layer ProviderBusinessError will surround APICallError;
    // Not keeping the response head will lead to retry-after/retry-after-ms Lost before re-examination.
    responseHeaders: responseHeadersToRecord(response.headers),
    responseStatus: response.status,
    statusCode: failure.statusCode,
  });
}

/** Parses a business error from an HTTP JSON body (also reused by failure-classifier for APICallError bodies). */
export function readProviderBusinessFailureFromBody(body: unknown):
  | {
      providerCode?: ProviderCode;
      providerMessage?: string;
      providerRequestId?: string;
      responseBodySummary: Record<string, unknown>;
      statusCode?: number;
    }
  | undefined {
  const record = asRecord(body);
  if (!record) {
    return undefined;
  }

  const errorRecord = asRecord(record.error);
  const providerCode =
    toProviderCode(record.providerCode) ??
    toProviderCode(errorRecord?.providerCode) ??
    toProviderCode(record.error_code) ??
    toProviderCode(errorRecord?.error_code) ??
    // Second packaging code is Orvlet own PROVIDER_BUSINESS_ERROR,
    // The real code providerCode; Only no providerCode It is time to read back code.
    toProviderCode(record.code) ??
    toProviderCode(errorRecord?.code);
  const providerMessage = readProviderMessage(record);
  const failedBySuccess = record.success === false;
  const failedByCode = isNonZeroProviderCode(providerCode);

  if (!failedBySuccess && !failedByCode) {
    return undefined;
  }

  return {
    providerCode,
    providerMessage,
    providerRequestId: readProviderRequestId(record),
    responseBodySummary: summarizeProviderBusinessBody(record),
    statusCode: providerCodeToStatusCode(providerCode),
  };
}

function responseMayContainBusinessJson(response: Response): boolean {
  // For non-2xx responses always try to read the body for a business code (for example on a 403 or
  // 429) instead of guessing from Content-Type.
  if (!response.ok) {
    return true;
  }

  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (contentType.includes("event-stream")) {
    return false;
  }
  if (contentType.includes("json")) {
    return true;
  }

  const contentLength = parseContentLength(response.headers.get("content-length"));
  return contentLength !== undefined && contentLength <= MAX_BUSINESS_ERROR_BODY_CHARS;
}

async function readLimitedResponseText(response: Response): Promise<string | undefined> {
  const contentLength = parseContentLength(response.headers.get("content-length"));
  if (contentLength !== undefined && contentLength > MAX_BUSINESS_ERROR_BODY_CHARS) {
    return undefined;
  }

  const clone = response.clone();
  if (!clone.body) {
    const text = await clone.text();
    return text.length > MAX_BUSINESS_ERROR_BODY_CHARS ? undefined : text;
  }

  const reader = clone.body.getReader();
  const decoder = new TextDecoder();
  let text = "";

  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) {
        text += decoder.decode();
        return text.length > MAX_BUSINESS_ERROR_BODY_CHARS ? undefined : text;
      }

      text += decoder.decode(chunk.value, { stream: true });
      if (text.length > MAX_BUSINESS_ERROR_BODY_CHARS) {
        await reader.cancel();
        return undefined;
      }
    }
  } finally {
    reader.releaseLock();
  }
}

function parseContentLength(value: string | null): number | undefined {
  if (!value) {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function responseMayContainSseBusinessError(response: Response): boolean {
  return (
    response.body !== null &&
    response.headers.get("content-type")?.toLowerCase().includes("event-stream") === true
  );
}

function responseHeadersToRecord(headers: Headers): Record<string, string> {
  const record: Record<string, string> = {};
  headers.forEach((value, key) => {
    record[key] = value;
  });
  return record;
}

function createProviderBusinessErrorSseResponse(
  response: Response,
  options: ProviderBusinessErrorFetchOptions,
): Response {
  const body = response.body;
  if (!body) {
    return response;
  }

  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  const responseHeaders = responseHeadersToRecord(response.headers);

  return new Response(
    body.pipeThrough(
      createProviderBusinessErrorSseTransform(options, response.status, responseHeaders),
    ),
    {
      headers,
      status: response.status,
      statusText: response.statusText,
    },
  );
}

function createProviderBusinessErrorSseTransform(
  options: ProviderBusinessErrorFetchOptions,
  responseStatus: number,
  responseHeaders: Record<string, string>,
): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let pending = "";
  let streamFailed = false;

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if (streamFailed) {
        return;
      }

      pending += decoder.decode(chunk, { stream: true });
      pending = emitCompleteProviderBusinessSseFrames(
        pending,
        controller,
        encoder,
        options,
        responseStatus,
        responseHeaders,
        () => {
          streamFailed = true;
        },
      );
    },
    flush(controller) {
      if (streamFailed) {
        return;
      }

      pending += decoder.decode();
      pending = emitCompleteProviderBusinessSseFrames(
        pending,
        controller,
        encoder,
        options,
        responseStatus,
        responseHeaders,
        () => {
          streamFailed = true;
        },
      );
      if (!streamFailed && pending.length > 0) {
        emitProviderBusinessSseFrame(
          pending,
          "",
          controller,
          encoder,
          options,
          responseStatus,
          responseHeaders,
          () => {
            streamFailed = true;
          },
        );
      }
    },
  });
}

function emitCompleteProviderBusinessSseFrames(
  input: string,
  controller: TransformStreamDefaultController<Uint8Array>,
  encoder: TextEncoder,
  options: ProviderBusinessErrorFetchOptions,
  responseStatus: number,
  responseHeaders: Record<string, string>,
  markFailed: () => void,
): string {
  let pending = input;
  for (;;) {
    const match = SSE_FRAME_SEPARATOR_PATTERN.exec(pending);
    if (!match) {
      return pending;
    }

    const separator = match[0] ?? "";
    const frame = pending.slice(0, match.index);
    pending = pending.slice(match.index + separator.length);
    const emitted = emitProviderBusinessSseFrame(
      frame,
      separator,
      controller,
      encoder,
      options,
      responseStatus,
      responseHeaders,
      markFailed,
    );
    if (!emitted) {
      return "";
    }
  }
}

function emitProviderBusinessSseFrame(
  frame: string,
  separator: string,
  controller: TransformStreamDefaultController<Uint8Array>,
  encoder: TextEncoder,
  options: ProviderBusinessErrorFetchOptions,
  responseStatus: number,
  responseHeaders: Record<string, string>,
  markFailed: () => void,
): boolean {
  const failure = detectProviderBusinessSseFrameFailure(frame);
  if (failure) {
    // Part of OpenAI-compatible provider only when HTTP 200 SSE error frame reporting business errors;
    // At the same time retain the original response head, ensuring the limit flow scene retry-after You can get into the subsequent re-examination.
    controller.error(
      new ProviderBusinessError({
        providerCode: failure.providerCode,
        providerId: options.providerId,
        providerKind: options.providerKind,
        providerMessage: failure.providerMessage,
        providerRequestId: failure.providerRequestId,
        responseBodySummary: failure.responseBodySummary,
        responseHeaders,
        responseStatus,
        statusCode: failure.statusCode,
      }),
    );
    markFailed();
    return false;
  }

  controller.enqueue(encoder.encode(`${frame}${separator}`));
  return true;
}

function detectProviderBusinessSseFrameFailure(frame: string):
  | {
      providerCode?: ProviderCode;
      providerMessage?: string;
      providerRequestId?: string;
      responseBodySummary: Record<string, unknown>;
      statusCode?: number;
    }
  | undefined {
  const sse = readSseFrame(frame);
  const data = sse.data?.trim();
  if (!data || data === "[DONE]") {
    return undefined;
  }

  const body = safeParseRecord(data);
  if (!body) {
    return undefined;
  }

  const businessFailure = readProviderBusinessFailureFromBody(body);
  if (businessFailure) {
    return {
      ...businessFailure,
      providerRequestId: readProviderRequestId(body),
    };
  }

  if (sse.event?.toLowerCase() !== "error") {
    return undefined;
  }

  const errorRecord = asRecord(body.error);
  const providerCode =
    toProviderCode(body.providerCode) ??
    toProviderCode(errorRecord?.providerCode) ??
    toProviderCode(body.error_code) ??
    toProviderCode(errorRecord?.error_code) ??
    // The packaging code cannot cover the real providerCode.
    toProviderCode(body.code) ??
    toProviderCode(errorRecord?.code);

  return {
    providerCode,
    providerMessage: readProviderMessage(body),
    providerRequestId: readProviderRequestId(body),
    responseBodySummary: summarizeProviderBusinessBody(body),
    statusCode: providerCodeToStatusCode(providerCode),
  };
}

function readSseFrame(frame: string): { data?: string; event?: string } {
  const dataLines: string[] = [];
  let event: string | undefined;
  for (const rawLine of frame.split(/\r\n|\n|\r/)) {
    if (rawLine.startsWith("event:")) {
      event = trimSseFieldValue(rawLine.slice("event:".length));
      continue;
    }
    if (!rawLine.startsWith("data:")) {
      continue;
    }

    dataLines.push(trimSseFieldValue(rawLine.slice("data:".length)));
  }

  return {
    data: dataLines.length === 0 ? undefined : dataLines.join("\n"),
    event,
  };
}

function trimSseFieldValue(value: string): string {
  return value.startsWith(" ") ? value.slice(1) : value;
}

function safeParseRecord(value: string): Record<string, unknown> | undefined {
  try {
    return asRecord(JSON.parse(value));
  } catch {
    return undefined;
  }
}

function isNonZeroProviderCode(value: ProviderCode | undefined): boolean {
  if (value === undefined) {
    return false;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) && value !== 0;
  }

  const normalized = value.trim();
  if (normalized.length === 0) {
    return false;
  }

  const numeric = Number(normalized);
  return Number.isFinite(numeric) ? numeric !== 0 : true;
}

function providerCodeToStatusCode(value: ProviderCode | undefined): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    const statusCode = Math.trunc(value);
    return isHttpStatusCode(statusCode) ? statusCode : undefined;
  }
  if (typeof value !== "string") {
    return undefined;
  }

  const normalized = value.trim();
  if (!/^\d+$/.test(normalized)) {
    return undefined;
  }

  const statusCode = Number(normalized);
  return isHttpStatusCode(statusCode) ? statusCode : undefined;
}

function isHttpStatusCode(value: number): boolean {
  return Number.isInteger(value) && value >= 100 && value <= 599;
}

/**
 * Upstream provider business codes are numeric or short identifier tokens (for example `1261`,
 * `1113`, or `insufficient_quota`). Guarding against prose or multi-line script payloads placed in
 * `code` fields (such as HTTP 499 proxy responses) keeps those responses on HTTP status handling.
 */
const PROVIDER_CODE_SHAPE = /^[A-Za-z0-9_.:-]{1,64}$/;

export function isProviderCodeShaped(value: string): boolean {
  return PROVIDER_CODE_SHAPE.test(value);
}

function toProviderCode(value: unknown): ProviderCode | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const normalized = value.trim();
    if (!isProviderCodeShaped(normalized)) {
      return undefined;
    }
    return normalized.toUpperCase() === PROVIDER_BUSINESS_ERROR_WRAPPER_CODE
      ? undefined
      : normalized;
  }
  return undefined;
}

function readProviderMessage(record: Record<string, unknown>): string | undefined {
  const errorRecord = asRecord(record.error);
  return (
    normalizeProviderMessage(record.msg) ??
    normalizeProviderMessage(record.message) ??
    normalizeProviderMessage(errorRecord?.msg) ??
    normalizeProviderMessage(errorRecord?.message) ??
    normalizeProviderMessage(record.error)
  );
}

function readProviderRequestId(record: Record<string, unknown>): string | undefined {
  const errorRecord = asRecord(record.error);
  return (
    normalizeProviderId(record.request_id) ??
    normalizeProviderId(record.requestId) ??
    normalizeProviderId(record.id) ??
    normalizeProviderId(errorRecord?.request_id) ??
    normalizeProviderId(errorRecord?.requestId) ??
    normalizeProviderId(errorRecord?.id)
  );
}

function normalizeProviderMessage(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }

  const normalized = value.trim().replace(/\s+/g, " ");
  if (normalized.length === 0) {
    return undefined;
  }

  return normalized.length > MAX_PROVIDER_MESSAGE_CHARS
    ? `${normalized.slice(0, MAX_PROVIDER_MESSAGE_CHARS)}...`
    : normalized;
}

function normalizeProviderId(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }

  const normalized = value.trim();
  if (normalized.length === 0) {
    return undefined;
  }
  return normalized.length > MAX_PROVIDER_MESSAGE_CHARS
    ? `${normalized.slice(0, MAX_PROVIDER_MESSAGE_CHARS)}...`
    : normalized;
}

function summarizeProviderBusinessBody(record: Record<string, unknown>): Record<string, unknown> {
  const summary: Record<string, unknown> = {
    keys: Object.keys(record).slice(0, 20),
  };

  copyScalar(record, summary, "success");
  copyScalar(record, summary, "code");
  copyScalar(record, summary, "error_code");
  copyScalar(record, summary, "msg");
  copyScalar(record, summary, "message");
  copyScalar(record, summary, "request_id");
  copyScalar(record, summary, "requestId");

  const errorRecord = asRecord(record.error);
  if (errorRecord) {
    const errorSummary: Record<string, unknown> = {
      keys: Object.keys(errorRecord).slice(0, 20),
    };
    copyScalar(errorRecord, errorSummary, "code");
    copyScalar(errorRecord, errorSummary, "error_code");
    copyScalar(errorRecord, errorSummary, "msg");
    copyScalar(errorRecord, errorSummary, "message");
    copyScalar(errorRecord, errorSummary, "request_id");
    copyScalar(errorRecord, errorSummary, "requestId");
    copyScalar(errorRecord, errorSummary, "type");
    summary.error = errorSummary;
  }

  return summary;
}

function copyScalar(
  source: Record<string, unknown>,
  target: Record<string, unknown>,
  key: string,
): void {
  const value = source[key];
  if (
    value === undefined ||
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    target[key] = value;
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
