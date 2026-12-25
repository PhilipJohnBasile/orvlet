import { generateText as aiGenerateText, streamText as aiStreamText } from "ai";
import type {
  ModelProperties,
  ModelCredentialOutcome,
  ModelCredentialPoolKey,
  ModelEndpointLease,
  ModelEndpointLeaseBinding,
  ModelEndpointLeaseRelease,
  ModelRequestAuth,
  ModelTextRequest,
  TraceContext,
} from "@orvlet/contracts";
import type { AiSdkResolvedModel } from "./model-execution.js";
import type { OrvletProviderCredentialBinding } from "@orvlet/shared";

import type { OpenAiReasoningBinding } from "./openai-reasoning-binding.js";

export type AiSdkGenerateTextOptions = Parameters<typeof aiGenerateText>[0];
export type AiSdkGenerateTextResult = Awaited<ReturnType<typeof aiGenerateText>>;
export type AiSdkStreamTextOptions = Parameters<typeof aiStreamText>[0];
export type AiSdkStreamTextResult = ReturnType<typeof aiStreamText>;
export type ResolvedAiSdkModel = AiSdkResolvedModel & {
  properties: ModelProperties;
  /** Responses providers: the binding opaque reasoning is recorded with and replayed to. */
  openAiReasoningBinding?: OpenAiReasoningBinding;
};

export interface AiSdkModelRuntime {
  generateText(options: AiSdkGenerateTextOptions): Promise<AiSdkGenerateTextResult>;
  streamText(options: AiSdkStreamTextOptions): AiSdkStreamTextResult;
}

export interface AiSdkModelTextRequest extends ModelTextRequest {
  abortSignal?: AbortSignal;
  traceContext?: TraceContext;
  // Resolve the selected provider's authentication for each attempt, including retries.
  // The Host verifies the immutable model binding before releasing a request-scoped secret.
  refreshRuntimeHeadersBeforeAttempt?: (input: {
    credentialBinding?: OrvletProviderCredentialBinding;
    credentialOutcome?: ModelCredentialOutcome;
    credentialRefresh?: boolean;
    /** The local endpoint lease this logical request already holds (specs/ollama-endpoint-pools.md). */
    endpointLease?: ModelEndpointLeaseBinding;
    attempt: number;
    reason?: "model-request";
    abortSignal?: AbortSignal;
    providerId: string;
    modelId: string;
    traceContext?: TraceContext;
  }) => Promise<{
    headersApplied: boolean;
    requestAuth?: ModelRequestAuth;
    credentialPool?: ModelCredentialPoolKey;
    credentialRefreshable?: boolean;
    endpointLease?: ModelEndpointLease;
  }>;
  /** Reports the end of the logical request that held a local endpoint lease (specs/ollama-endpoint-pools.md). */
  releaseEndpointLease?: (input: ModelEndpointLeaseRelease) => Promise<void>;
  // Adapter testing and development methods often use source files directly; here a number is added to the transmitted SSE idle timeout for visual receipt core recovery.
  streamIdleTimeoutRetryNumber?: number;
  // Loading boundaries from the same source file still requires clearly accepting the compact special provider stream boundary.
  // Avoid contracts: build outputs are not upgraded, and adapter independence typechecking is lost to runtime-only fields.
  preserveProviderStreamBoundaries?: boolean;
}

export const defaultRuntime: AiSdkModelRuntime = {
  generateText: aiGenerateText,
  streamText: aiStreamText,
};
