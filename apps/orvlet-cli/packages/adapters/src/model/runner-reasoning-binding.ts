// How the runner records and replays reasoning a provider returned: Claude 5.x thinking with the
// digest of the prefix it followed (specs/anthropic-5x-compatibility.md), OpenAI Responses items
// with their provider, model, endpoint and credential (specs/openai-responses-stateless-reasoning.md).
import type { Logger, ModelInputMessage, ModelStreamEvent, ModelTextResult } from "@orvlet/contracts";
import {
  annotateOpenAiReasoningEvent,
  annotateOpenAiReasoningResult,
  bindOpenAiReasoning,
  openAiReasoningBindingFor,
  type OpenAiReasoningBinding,
} from "./openai-reasoning-binding.js";
import type { CreateAiSdkModelOptions } from "./runner-adapter-options.js";
import type { AiSdkModelTextRequest } from "./runner-runtime.js";
import {
  annotateReasoningEvent,
  annotateReasoningResult,
  bindReplayedThinking,
  projectBoundThinking,
} from "./thinking-binding.js";

export interface ReplyReasoningAnnotator {
  event(event: ModelStreamEvent): ModelStreamEvent;
  result(result: ModelTextResult): ModelTextResult;
}

export interface ProjectedReasoningRequest {
  request: AiSdkModelTextRequest;
  annotate?: ReplyReasoningAnnotator;
  onSignatureRepair?: (repairedMessages: ModelInputMessage[]) => void;
}

export function replyReasoningAnnotator(input: {
  readonly prefixDigest?: string | (() => string | undefined);
  readonly openAi?: OpenAiReasoningBinding;
}): ReplyReasoningAnnotator {
  const resolvePrefixDigest = (): string | undefined =>
    typeof input.prefixDigest === "function" ? input.prefixDigest() : input.prefixDigest;
  return {
    event: (event) => {
      const prefixDigest = resolvePrefixDigest();
      let next = prefixDigest ? annotateReasoningEvent(event, prefixDigest) : event;
      if (input.openAi) next = annotateOpenAiReasoningEvent(next, input.openAi);
      return next;
    },
    result: (result) => {
      const prefixDigest = resolvePrefixDigest();
      let next = prefixDigest ? annotateReasoningResult(result, prefixDigest) : result;
      if (input.openAi) next = annotateOpenAiReasoningResult(next, input.openAi);
      return next;
    },
  };
}

/** The binding of a Responses provider's model; undefined for every other API format. */
export function openAiReasoningTargetFor(options: CreateAiSdkModelOptions): OpenAiReasoningBinding | undefined {
  const { api, access } = options.providerConfig;
  if (api.type !== "openai-responses") return undefined;
  return openAiReasoningBindingFor({
    providerId: String(options.providerId),
    modelId: String(options.modelId),
    ...(api.baseUrl ? { baseURL: api.baseUrl } : {}),
    credential: {
      ...(access.accounts?.activeId ? { accountId: access.accounts.activeId } : {}),
      ...(access.credentialRef ? { credentialRef: access.credentialRef } : {}),
      ...(access.apiKey ? { apiKey: access.apiKey } : {}),
      ...((access.keyPool?.keys.length ?? 0) > 0 ? { keyPool: true } : {}),
    },
  });
}

/** Removes opaque reasoning of another binding and records this binding on the reply's reasoning. */
export function projectOpenAiReasoningRequest(
  request: AiSdkModelTextRequest,
  binding: OpenAiReasoningBinding,
  logger?: Logger,
): ProjectedReasoningRequest {
  return {
    request: bindOpenAiReasoning(request, binding, logger),
    annotate: replyReasoningAnnotator({ openAi: binding }),
  };
}

/** Binds replayed Claude 5.x thinking to its prefix digest and recomputes the digest on signature repair. */
export function projectAnthropicThinkingRequest(
  request: AiSdkModelTextRequest,
  context: {
    readonly providerId: string;
    readonly modelId: string;
    readonly strip: boolean;
    readonly logger?: Logger;
  },
): ProjectedReasoningRequest {
  const bound = bindReplayedThinking(request, context);
  let prefixDigest = bound.prefixDigest;
  return {
    request: bound.request,
    annotate: replyReasoningAnnotator({ prefixDigest: () => prefixDigest }),
    // Recompute the prefix digest over the repaired retry prefix so the reply's thinking
    // stays valid against the post-signedReasoningReset prefix on the next turn.
    onSignatureRepair: (repairedMessages) => {
      prefixDigest = projectBoundThinking(repairedMessages, bound.request.tools, { strip: false }).prefixDigest;
    },
  };
}
