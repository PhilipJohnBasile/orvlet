// ============================================================
// Vercel AI SDK model runner
// ============================================================

import { resolveToolCallingMode } from "@orvlet/shared/model-config";
import type {
  Logger,
  Model,
  ModelCredentialRefresh,
  ModelCredentialRotation,
  ModelOptions,
  ModelRequestAuth,
  ModelStatusSink,
  ModelStreamEvent,
  ModelTextResult,
} from "@orvlet/contracts";
import {
  isLocalNetworkProviderBaseUrl,
  isLoopbackProviderBaseUrl,
  resolvePromptProfile,
  resolveProviderResponseTimeoutMs,
} from "@orvlet/provider";
import {
  AiSdkModelExecution,
  type EnvRecord,
} from "./model-execution.js";
import {
  resolveAiSdkModelRetryOptions,
  type ResolvedAiSdkModelRetryOptions,
} from "./retry-policy.js";
import { DEFAULT_MODEL_STREAM_IDLE_TIMEOUT_MS } from "./stream-idle-timeout.js";
import { runGenerateText } from "./runner-generate.js";
import { runStreamText } from "./runner-stream.js";
import { sendOllamaKeepAlive, wantsOllamaKeepAlive } from "./ollama-keep-alive.js";
import { createNativeInputTokenCount } from "./apple-token-count.js";
import {
  defaultRuntime,
  type AiSdkModelRuntime,
  type AiSdkModelTextRequest,
  type ResolvedAiSdkModel,
} from "./runner-runtime.js";
import { createModel } from "./model.js";
import { deriveFamilyPromptCacheKey, derivePromptCacheKey } from "./prompt-cache-key.js";
import { resolveAnthropic5xPlan } from "./anthropic-5x-rules.js";
import { withForcedToolChoiceFallback } from "./forced-tool-choice.js";
import { isQwenModelId } from "./qwen-wire-compat.js";
import { effectiveOllamaContextWindow } from "./ollama-native-chat.js";
import { PromptCacheUsageObserver } from "./prompt-cache-attribution-row-1386.js";
import { createOrvletContextAdmission } from "./orvlet-context-admission.js";
import type { AiSdkModelAdapterOptions, CreateAiSdkModelOptions } from "./runner-adapter-options.js";
import { applyCloudBridgeOfflineGuard, applyPhoneLocalGuard, applyPrivacyFilter, assertSameBoundModel, projectRequestHistory, requireMaxOutputTokens, thinkingHistoryFor, type ThinkingHistoryMode } from "./runner-request-policy.js";
import { openAiReasoningTargetFor, projectAnthropicThinkingRequest, projectOpenAiReasoningRequest, type ProjectedReasoningRequest } from "./runner-reasoning-binding.js";
import { createLegacyRequestProjector } from "./runner-legacy-request.js";
import { createEndpointLeaseScope } from "./endpoint-lease-scope.js";
import { hostedToolsModelInput } from "./responses-hosted-tools.js";
export type { AiSdkModelAdapterOptions, CreateAiSdkModelOptions } from "./runner-adapter-options.js";

export type { AiSdkModelRetryOptions } from "./retry-policy.js";
export type {
  AiSdkGenerateTextOptions, AiSdkGenerateTextResult, AiSdkModelRuntime,
  AiSdkModelTextRequest, AiSdkStreamTextOptions, AiSdkStreamTextResult,
} from "./runner-runtime.js";
export { normalizeUsage, toModelStreamEvent } from "./runner-normalization.js";

/** Stream events that put content in front of the caller (specs/ollama-endpoint-pools.md, "Circuit and canary"). */
const DELIVERED_EVENT_TYPES = new Set<string>(["text_delta", "reasoning_delta", "tool_input_delta", "tool_call", "provider_tool_result"]);

export class AiSdkModelAdapter {
  private readonly promptCacheObserver = new PromptCacheUsageObserver();
  private readonly execution: AiSdkModelExecution;
  private readonly runtime: AiSdkModelRuntime;
  private readonly env: EnvRecord;
  private readonly debugDir?: string;
  private readonly logger?: Logger;
  private readonly retry: ResolvedAiSdkModelRetryOptions;
  private statusSink?: ModelStatusSink;
  private readonly streamIdleTimeoutMs: number;
  private modelIoFullRetentionEnabled: boolean;
  private readonly transport?: typeof globalThis.fetch;

  constructor(options: AiSdkModelAdapterOptions) {
    this.execution = new AiSdkModelExecution(
      {
        defaultHeaders: options.defaultHeaders,
        workspaceLookaside: options.workspaceLookaside,
        ...(options.network ? { network: options.network } : {}),
        ...(options.env ? { env: options.env } : {}),
      },
      {
        ...(options.logger ? { logger: options.logger } : {}),
        ...(options.transport ? { transport: options.transport } : {}),
      },
    );
    this.runtime = options.runtime ?? defaultRuntime;
    this.transport = options.transport;
    this.env = options.env ?? process.env;
    this.debugDir = options.debugDir;
    this.logger = options.logger;
    this.retry = resolveAiSdkModelRetryOptions(options.retry, this.env);
    this.statusSink = options.statusSink;
    this.streamIdleTimeoutMs = options.streamIdleTimeoutMs ?? DEFAULT_MODEL_STREAM_IDLE_TIMEOUT_MS;
    this.modelIoFullRetentionEnabled = options.modelIoFullRetentionEnabled ?? false;
  }

  async closeWorkspaceLookaside(): Promise<void> { await this.execution.closeWorkspaceLookaside(); }

  setModelIoFullRetentionEnabled(enabled: boolean): void {
    this.modelIoFullRetentionEnabled = enabled;
  }

  addStatusSink(sink: ModelStatusSink): void {
    const current = this.statusSink;
    if (!current || current === sink) {
      this.statusSink = sink;
      return;
    }
    this.statusSink = {
      async publish(event) {
        // Many sinks must be performed independently: no sink failure can affect other sinks,
        // Nor should the original call chain be blocked.
        const results = await Promise.allSettled([
          Promise.resolve().then(() => current.publish(event)),
          Promise.resolve().then(() => sink.publish(event)),
        ]);
        const failed = results.find(
          (result): result is PromiseRejectedResult => result.status === "rejected",
        );
        if (failed) throw failed.reason;
      },
    };
  }

  createModel(options: CreateAiSdkModelOptions): Model {
    const properties = options.modelConfig.properties;
    // Claude 5.x request rules (specs/anthropic-5x-compatibility.md): the user's setting, else the Auto rule.
    const plan = resolveAnthropic5xPlan({
      modelId: options.modelId,
      properties: options.modelConfig.properties,
      apiType: options.providerConfig.api.type,
      baseUrl: options.providerConfig.api.baseUrl,
      credentialSourceType: options.providerConfig.access.credentialSource?.type ?? null,
    });
    const boundResolution = this.execution.bindModel({
      providerId: options.providerId,
      providerTemplateId: options.providerTemplateId,
      modelId: options.modelId,
      providerConfig: options.providerConfig,
      ollamaNumCtx: properties.ollamaNumCtx,
      ...(properties.preservedThinking === true ? { preservedThinking: true } : {}),
      supportsJsonSchemaOutput: options.modelConfig.properties.supportsJsonSchemaOutput,
      // Per provider × model request controls and availability (specs/model-capability-lifecycle.md).
      ...(properties.requestControls ? { requestControls: properties.requestControls } : {}),
      ...(properties.lifecycle ? { lifecycle: properties.lifecycle } : {}),
      ...(plan.rules5x
        ? {
            anthropic5x: {
              modelId: options.modelId,
              dropMismatchedThinking: plan.historyBinding && plan.betaControls,
              toolAdditions: plan.deferredToolActivation,
            },
          }
        : {}),
      optionSpecs: options.modelConfig.optionSpecs,
    });
    const openAiReasoningTarget = openAiReasoningTargetFor(options);
    const resolved = {
      ...boundResolution.resolved,
      properties,
      // Opaque Responses reasoning is replayed only to this binding (specs/openai-responses-stateless-reasoning.md).
      ...(openAiReasoningTarget ? { openAiReasoningBinding: openAiReasoningTarget } : {}),
    };
    const optionSpecs = options.modelConfig.optionSpecs;
    const toLegacyRequest = createLegacyRequestProjector(options);
    const resolveForRequest = (
      request: AiSdkModelTextRequest,
      optionValues: Required<ModelOptions>,
    ): ((
      requestAuth?: ModelRequestAuth,
      credentialRotation?: ModelCredentialRotation,
      credentialRefresh?: ModelCredentialRefresh,
    ) => ResolvedAiSdkModel) => {
      const maxOutputTokens = requireMaxOutputTokens(optionValues);
      // Named in the request inspector (specs/request-inspector.md, "Tool-calling mode").
      const toolCallingMode = resolveToolCallingMode({ preference: properties.toolCalling, supportsToolCall: properties.supportsToolCall });
      // Sent only to providers that declare how their runtime accepts it.
      const promptCacheKey = derivePromptCacheKey(
        request.promptCacheScope,
        request.modelCall?.operation,
      );
      const promptCacheFamilyKey = deriveFamilyPromptCacheKey(
        request.promptCacheFamilyScope,
        request.modelCall?.operation,
      );
      // Only agent steps and typed decisions are scored (specs/confidence-aware-handoff.md,
      // specs/typed-decisions.md "Experimental inputs").
      const tokenConfidence =
        (request.requestTokenConfidence === true &&
          (request.modelCall?.operation === undefined || request.modelCall.operation === "agent_step")) ||
        request.decisionTokenConfidence === true;
      return request.refreshRuntimeHeadersBeforeAttempt
        ? (requestAuth, credentialRotation, credentialRefresh) => ({
            ...assertSameBoundModel(
              resolved,
              boundResolution.resolveRequest({
                options: {
                  maxOutputTokens,
                  reasoningLevel: optionValues.reasoningLevel,
                  toolCallingMode,
                },
                requestAuth,
                ...(credentialRotation ? { credentialRotation } : {}),
                ...(credentialRefresh ? { credentialRefresh } : {}),
                ...(promptCacheKey ? { promptCacheKey } : {}),
                ...(promptCacheFamilyKey ? { promptCacheFamilyKey } : {}),
                ...(tokenConfidence ? { tokenConfidence } : {}),
              }),
            ),
            properties,
          })
        : () => ({
            ...boundResolution.resolveRequest({
              options: {
                maxOutputTokens,
                reasoningLevel: optionValues.reasoningLevel,
                toolCallingMode,
              },
              ...(promptCacheKey ? { promptCacheKey } : {}),
              ...(promptCacheFamilyKey ? { promptCacheFamilyKey } : {}),
              ...(tokenConfidence ? { tokenConfidence } : {}),
            }),
            properties,
          });
    };
    return createModel({
      providerId: resolved.providerId,
      modelId: resolved.modelId,
      displayName: options.displayName,
      properties,
      promptProfile: resolvePromptProfile({
        preference: properties.promptProfile,
        baseUrl: options.providerConfig.api?.baseUrl,
        contextWindow: effectiveOllamaContextWindow({
          contextWindow: properties.contextWindow,
          numCtx: properties.ollamaNumCtx,
          providerTemplateId: options.providerTemplateId,
          baseURL: options.providerConfig.api?.baseUrl,
        }),
      }),
      admitContext: createOrvletContextAdmission({
        providerId: options.providerId, modelId: options.modelId,
        baseUrl: options.providerConfig.api?.baseUrl,
        requestDependencies: options.requestDependencies, transport: this.transport,
      }),
      countInputTokens: createNativeInputTokenCount({
        providerId: options.providerId, providerTemplateId: options.providerTemplateId, modelId: options.modelId,
        baseUrl: options.providerConfig.api?.baseUrl, requestDependencies: options.requestDependencies, transport: this.transport,
      }),
      localEndpoint: options.modelId !== "apple-private-cloud-compute" && isLocalNetworkProviderBaseUrl(options.providerConfig.api?.baseUrl),
      loopbackEndpoint: options.modelId !== "apple-private-cloud-compute" && isLoopbackProviderBaseUrl(options.providerConfig.api?.baseUrl),
      ...(typeof options.providerConfig.api?.maxParallelRequests === "number"
        ? { parallelRequestLimit: options.providerConfig.api.maxParallelRequests }
        : {}),
      ...(plan.deferredToolActivation ? { deferredToolActivation: true } : {}),
      ...(options.providerConfig.api.type === "anthropic-messages" ? { dropReasoningOnlyOrBlankAssistants: true } : {}),
      // Explicitly selected hosted Responses tools (specs/openai-responses-hosted-tools.md).
      ...hostedToolsModelInput(options.providerConfig.api),
      optionSpecs: { maxOutputTokens: optionSpecs.maxOutputTokens, reasoningLevel: optionSpecs.reasoningLevel },
      options: options.options,
      // Outermost around the provider: privacy filter, phone-local, cloud-bridge offline, and Claude 5.x forced tool choice.
      executor: withForcedToolChoiceFallback(
        applyCloudBridgeOfflineGuard(
          options.modelId,
          applyPhoneLocalGuard(options.providerConfig.api, applyPrivacyFilter(options.providerConfig.api, {
            generateText: (request) => {
              const legacyRequest = toLegacyRequest(request);
              return this.generateTextWithResolved(
                legacyRequest, resolved, resolveForRequest(legacyRequest, request.options),
                thinkingHistoryFor(plan, request.options.reasoningLevel),
              );
            },
            streamText: (request) => {
              const legacyRequest = toLegacyRequest(request);
              return this.streamTextWithResolved(
                legacyRequest, resolved, resolveForRequest(legacyRequest, request.options),
                thinkingHistoryFor(plan, request.options.reasoningLevel),
              );
            },
          }), options.modelId),
        ),
        {
          enabled: plan.rules5x,
          qwenThinkingFallback: isQwenModelId(options.modelId),
          modelLabel: options.displayName ?? options.modelId,
          ...(this.logger ? { logger: this.logger } : {}),
        },
      ),
    });
  }

  private generateTextWithResolved(
    request: AiSdkModelTextRequest,
    resolved: ResolvedAiSdkModel,
    resolveModel: () => ResolvedAiSdkModel,
    thinkingHistory?: ThinkingHistoryMode,
  ): Promise<ModelTextResult> {
    // One local endpoint lease per logical request, reported once when it ends (specs/ollama-endpoint-pools.md).
    const lease = createEndpointLeaseScope(request, String(resolved.providerId));
    return this.generateTextLeased(lease.request, resolved, resolveModel, thinkingHistory).then(
      async (result) => {
        await lease.finish();
        return result;
      },
      async (error: unknown) => {
        await lease.finish(error);
        throw error;
      },
    );
  }

  private generateTextLeased(
    request: AiSdkModelTextRequest,
    resolved: ResolvedAiSdkModel,
    resolveModel: () => ResolvedAiSdkModel,
    thinkingHistory?: ThinkingHistoryMode,
  ): Promise<ModelTextResult> {
    const { request: projectedRequest, annotate, onSignatureRepair } = this.projectHistory(request, resolved, thinkingHistory);
    const run = () => runGenerateText({
      debugDir: this.debugDir,
      env: this.env,
      logger: this.logger,
      request: projectedRequest,
      resolveModel,
      resolved,
      retry: this.retry,
      runtime: this.runtime,
      statusSink: this.statusSink,
      promptCacheObserver: this.promptCacheObserver,
      modelIoFullRetentionEnabled: this.modelIoFullRetentionEnabled,
      ...(onSignatureRepair ? { onSignatureRepair } : {}),
    }).then((result) => (annotate ? annotate.result(result) : result));
    return this.keepOllamaModelLoaded(request, resolved).then(run);
  }

  /**
   * Anthropic history projection, plus the replayed-thinking check for Claude 5.x models
   * (specs/anthropic-5x-compatibility.md) and the binding of opaque Responses reasoning
   * (specs/openai-responses-stateless-reasoning.md); returns how the reply's reasoning is recorded.
   */
  private projectHistory(
    request: AiSdkModelTextRequest,
    resolved: ResolvedAiSdkModel,
    thinkingHistory?: ThinkingHistoryMode,
  ): ProjectedReasoningRequest {
    // A model with history binding keeps other models' thinking: the API drops what it cannot read.
    const projected = projectRequestHistory(request, resolved, thinkingHistory !== undefined);
    if (resolved.providerKind === "openai" && resolved.openAiReasoningBinding) {
      return projectOpenAiReasoningRequest(projected, resolved.openAiReasoningBinding, this.logger);
    }
    if (!thinkingHistory || resolved.providerKind !== "anthropic") return { request: projected };
    return projectAnthropicThinkingRequest(projected, {
      ...resolved,
      strip: thinkingHistory.clientCheck,
      ...(this.logger ? { logger: this.logger } : {}),
    });
  }

  /** Ollama keep-alive before a request (specs/local-model-agent-aids.md); a no-op without the setting. */
  private keepOllamaModelLoaded(request: AiSdkModelTextRequest, resolved: ResolvedAiSdkModel): Promise<void> {
    const keepAlive = (resolved.properties as { ollamaKeepAlive?: unknown }).ollamaKeepAlive;
    if (!wantsOllamaKeepAlive({ baseUrl: resolved.baseURL, keepAlive })) return Promise.resolve();
    return sendOllamaKeepAlive({
      baseUrl: resolved.baseURL,
      modelId: String(resolved.modelId),
      keepAlive,
      ...(request.abortSignal ? { signal: request.abortSignal } : {}),
      onFailure: (message, details) => this.logger?.warn(message, details),
    });
  }

  private async *streamTextWithResolved(
    request: AiSdkModelTextRequest,
    resolved: ResolvedAiSdkModel,
    resolveModel: () => ResolvedAiSdkModel,
    thinkingHistory?: ThinkingHistoryMode,
  ): AsyncGenerator<ModelStreamEvent> {
    // One local endpoint lease per logical request, reported once when the stream ends, fails or
    // is abandoned by its consumer (specs/ollama-endpoint-pools.md).
    const lease = createEndpointLeaseScope(request, String(resolved.providerId));
    let failure: unknown;
    let failed = false;
    let delivered = false;
    try {
      for await (const event of this.streamTextLeased(lease.request, resolved, resolveModel, thinkingHistory)) {
        if (DELIVERED_EVENT_TYPES.has(event.type)) delivered = true;
        yield event;
      }
    } catch (error) {
      failed = true;
      failure = error;
      throw error;
    } finally {
      await lease.finish(failed ? failure : undefined, delivered);
    }
  }

  private async *streamTextLeased(
    request: AiSdkModelTextRequest,
    resolved: ResolvedAiSdkModel,
    resolveModel: () => ResolvedAiSdkModel,
    thinkingHistory?: ThinkingHistoryMode,
  ): AsyncGenerator<ModelStreamEvent> {
    const { request: projectedRequest, annotate, onSignatureRepair } = this.projectHistory(request, resolved, thinkingHistory);
    await this.keepOllamaModelLoaded(request, resolved);
    const events = runStreamText({
      debugDir: this.debugDir,
      env: this.env,
      logger: this.logger,
      request: projectedRequest,
      resolveModel,
      resolved,
      retry: this.retry,
      runtime: this.runtime,
      statusSink: this.statusSink,
      promptCacheObserver: this.promptCacheObserver,
      // Per request: the serving provider's own bound, else the runtime default (raised for local endpoints).
      streamIdleTimeoutMs: resolveProviderResponseTimeoutMs({
        configuredMs: resolved.responseTimeoutMs,
        baseUrl: resolved.baseURL,
        runtimeDefaultMs: this.streamIdleTimeoutMs,
      }),
      modelIoFullRetentionEnabled: this.modelIoFullRetentionEnabled,
      ...(onSignatureRepair ? { onSignatureRepair } : {}),
    });
    if (!annotate) {
      yield* events;
      return;
    }
    for await (const event of events) yield annotate.event(event);
  }
}
