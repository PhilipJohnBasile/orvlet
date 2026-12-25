import { ModelErrorCode, ModelProtocolError, getCurrentModelInvocationContext } from "@orvlet/contracts";
import type { ModelOptions, ModelRequestAuth } from "@orvlet/contracts";
import { resolvePrivacyFilterPolicy } from "@orvlet/provider";
import { currentOfflineModeState } from "@orvlet/shared/offline-guard";
import { OFFLINE_ERROR_CODE, OFFLINE_ERROR_MESSAGE } from "@orvlet/shared/offline-mode";
import { isPhoneLocalProviderBaseUrl } from "@orvlet/shared/phone-control";
import { needsClientThinkingCheck, type Anthropic5xPlan } from "./anthropic-5x-rules.js";
import type { AiSdkResolvedModel } from "./model-execution.js";
import type { ModelExecutor } from "./model.js";
import { withPrivacyFilter } from "./privacy-filter-executor.js";
import { createOrvletEngineNeuralDetector } from "./privacy-neural-detector.js";
import { normalizeReasoningHistory } from "./reasoning-history-normalization.js";
import type { AiSdkModelTextRequest, ResolvedAiSdkModel } from "./runner-runtime.js";

/** Replayed-thinking handling of a model with history binding (specs/anthropic-5x-compatibility.md). */
export interface ThinkingHistoryMode {
  /** Orvlet removes thinking whose history changed; otherwise the API drops it (drop_block). */
  readonly clientCheck: boolean;
}

export function thinkingHistoryFor(plan: Anthropic5xPlan, reasoningLevel: string | undefined): ThinkingHistoryMode | undefined {
  return plan.historyBinding ? { clientCheck: needsClientThinkingCheck(plan, reasoningLevel) } : undefined;
}

export function applyPrivacyFilter(
  api: Parameters<typeof resolvePrivacyFilterPolicy>[0],
  executor: ModelExecutor,
): ModelExecutor {
  const policy = resolvePrivacyFilterPolicy(api);
  if (!policy.active) return executor;
  const neural = policy.neural;
  return withPrivacyFilter(executor, {
    categories: policy.categories,
    terms: policy.terms,
    // The optional local neural lane (specs/privacy-filter.md, "Neural detection"): the Orvlet
    // Engine's endpoint is resolved through the Host for each request, like model credentials.
    ...(neural
      ? {
          neural: {
            requireDetection: neural.requireDetection,
            detector: createOrvletEngineNeuralDetector({
              checkpoint: neural.checkpoint,
              categories: neural.categories,
              minScore: neural.minScore,
              resolveEndpoint: async (signal) =>
                await getCurrentModelInvocationContext()?.privacyFilter?.resolveNeuralEndpoint?.({
                  ...(neural.engineProviderId ? { providerId: neural.engineProviderId } : {}),
                  modelId: `bert-task:${neural.checkpoint}`,
                  ...(signal ? { signal } : {}),
                }),
            }),
          },
        }
      : {}),
  });
}

const APPLE_PRIVATE_CLOUD_COMPUTE_MODEL_ID = "apple-private-cloud-compute";

/**
 * Phone-local conversations (row 1706, specs/orvlet-engine-tensorfold-rows-1702-1706.md): a request
 * whose invocation is marked `phoneLocalOnly` is refused before sending unless the provider endpoint
 * is a loopback address on this Mac (excluding cloud-backed models exposed through a loopback bridge).
 * Applies to every request of this model, outermost.
 */
export function applyPhoneLocalGuard(
  api: { readonly baseUrl?: string | null } | null | undefined,
  executor: ModelExecutor,
  modelId?: string,
): ModelExecutor {
  const local = modelId !== APPLE_PRIVATE_CLOUD_COMPUTE_MODEL_ID && isPhoneLocalProviderBaseUrl(api?.baseUrl);
  if (local) return executor;
  // Read when the request is made (inside its invocation context), never lazily on iteration.
  const refusal = (): ModelProtocolError | undefined =>
    getCurrentModelInvocationContext()?.phoneLocalOnly === true
      ? new ModelProtocolError(
          ModelErrorCode.InvalidModelRequest,
          "This conversation used Phone control and is locked to models on this Mac. Choose a local model to continue.",
        )
      : undefined;
  return {
    async generateText(request) {
      const blocked = refusal();
      if (blocked) throw blocked;
      return executor.generateText(request);
    },
    streamText(request) {
      const blocked = refusal();
      if (!blocked) return executor.streamText(request);
      // eslint-disable-next-line require-yield -- a refused stream throws on first read and yields nothing.
      return (async function* () {
        throw blocked;
      })();
    },
  };
}

/**
 * Work offline (specs/offline-mode.md): cloud-backed models reached through a loopback bridge
 * (such as Apple Private Cloud Compute) bypass host-level loopback URL filtering, so refuse them
 * explicitly before sending while Work offline is enabled.
 */
export function applyCloudBridgeOfflineGuard(
  modelId: string,
  executor: ModelExecutor,
): ModelExecutor {
  if (modelId !== APPLE_PRIVATE_CLOUD_COMPUTE_MODEL_ID) return executor;
  const refusal = (): Error | undefined =>
    currentOfflineModeState()?.isOffline() === true
      ? Object.assign(new Error(OFFLINE_ERROR_MESSAGE), { code: OFFLINE_ERROR_CODE })
      : undefined;
  return {
    async generateText(request) {
      const blocked = refusal();
      if (blocked) throw blocked;
      return executor.generateText(request);
    },
    streamText(request) {
      const blocked = refusal();
      if (!blocked) return executor.streamText(request);
      // eslint-disable-next-line require-yield -- a refused stream throws on first read and yields nothing.
      return (async function* () {
        throw blocked;
      })();
    },
  };
}

export function requireMaxOutputTokens(options: ModelOptions): number {
  if (options.maxOutputTokens === undefined) {
    throw new ModelProtocolError(
      ModelErrorCode.InvalidModelRequest,
      "maxOutputTokens requires an explicit request value",
    );
  }
  return options.maxOutputTokens;
}

export function hasRequestAuth(
  requestAuth: ModelRequestAuth | undefined,
): requestAuth is ModelRequestAuth {
  if (requestAuth?.apiKey?.trim()) return true;
  if (requestAuth?.aws?.accessKeyId.trim() && requestAuth.aws.secretAccessKey.trim()) return true;
  return Object.values(requestAuth?.headers ?? {}).some((value) => value.trim().length > 0);
}

export function assertSameBoundModel(
  bound: ResolvedAiSdkModel,
  refreshed: AiSdkResolvedModel,
): AiSdkResolvedModel {
  if (bound.providerId !== refreshed.providerId || bound.modelId !== refreshed.modelId) {
    throw new Error("Runtime header refresh changed the bound model identity.");
  }
  return refreshed;
}

export function projectRequestHistory(
  request: AiSdkModelTextRequest,
  resolved: ResolvedAiSdkModel,
  keepOtherModelsThinking = false,
): AiSdkModelTextRequest {
  if (resolved.providerKind !== "anthropic") return request;

  // Structural unification of the past occurs in every physical request that passes through the serializer; Signature Repair Repeat
  // This removes the user located and integrated by the previous round assistant. The logical request entrance is projected only once,
  // A follow-up attempt can only be recovered from this request-local history of origin.
  const messages = normalizeReasoningHistory(
    request.messages,
    keepOtherModelsThinking ? undefined : { providerId: resolved.providerId, modelId: resolved.modelId },
  );
  return messages === request.messages ? request : { ...request, messages };
}
