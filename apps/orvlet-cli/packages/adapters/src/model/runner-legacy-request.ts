import { agentProfileCredentialBindingRef } from "@orvlet/shared/agent-profiles";
import { ModelErrorCode, ModelProtocolError, ModelRetryBudget, getCurrentModelInvocationContext } from "@orvlet/contracts";
import { isLoopbackWispRook } from "@orvlet/provider";
import type { ModelExecutionRequest } from "./model.js";
import type { CreateAiSdkModelOptions } from "./runner-adapter-options.js";
import type { AiSdkModelTextRequest } from "./runner-runtime.js";
import { hasRequestAuth } from "./runner-request-policy.js";

export function createLegacyRequestProjector(options: CreateAiSdkModelOptions): (request: ModelExecutionRequest) => AiSdkModelTextRequest {
  const singleRookAttempt = options.providerConfig.api.type === "openai-chat-completions"
    && isLoopbackWispRook(options.modelId, options.providerConfig.api.baseUrl);
  return (request: ModelExecutionRequest): AiSdkModelTextRequest => {
      const context = getCurrentModelInvocationContext();
      const {
        refreshRuntimeHeadersBeforeAttempt: contextRefreshRuntimeHeadersBeforeAttempt,
        ...invocationContext
      } = context ?? {};
      const shouldAttachReasoningTelemetry = request.options.reasoningLevel !== undefined;
      const selectedReasoningLevel = request.options.reasoningLevel;
      const requestAuthDependency = options.requestDependencies?.requestAuth;
      // A credential source (helper, AWS, Google ADC) is resolved by the Host for every request,
      // like a saved key (specs/cloud-provider-credentials.md).
      const credentialSourceType = options.providerConfig.access.credentialSource?.type;
      const requiresSavedCredential = Boolean(
        options.providerConfig.access.credentialRef || credentialSourceType,
      );
      if (requiresSavedCredential && !requestAuthDependency && !contextRefreshRuntimeHeadersBeforeAttempt) {
        throw new ModelProtocolError(ModelErrorCode.ModelRequestAuthMissing, "Required provider request authentication is unavailable.");
      }
      // Explicit per-request auth takes precedence over the Host port, without hydrating the registry.
      const refreshRuntimeHeadersBeforeAttempt: AiSdkModelTextRequest["refreshRuntimeHeadersBeforeAttempt"] =
        requestAuthDependency
          ? async (input) => {
              const requestAuth = await requestAuthDependency.source?.resolve(input);
              if (!hasRequestAuth(requestAuth)) {
                throw new ModelProtocolError(ModelErrorCode.ModelRequestAuthMissing, "Required provider request authentication is unavailable.");
              }
              return { headersApplied: true, requestAuth };
            }
          : contextRefreshRuntimeHeadersBeforeAttempt
            ? async (input) => {
              const result = await contextRefreshRuntimeHeadersBeforeAttempt({
                ...input,
                ...(options.providerConfig.access.credentialRef || credentialSourceType ? {
                  credentialBinding: {
                    ...(options.providerConfig.access.credentialRef
                      ? { credentialRef: options.profileHomeKey
                          ? agentProfileCredentialBindingRef(options.profileHomeKey, options.providerConfig.access.credentialRef)
                          : options.providerConfig.access.credentialRef }
                      : {}),
                    ...(credentialSourceType ? { credentialSource: credentialSourceType } : {}),
                    apiType: options.providerConfig.api.type,
                    baseUrl: options.providerConfig.api.baseUrl,
                  },
                } : {}),
              });
              // A pool member keeps its own credential, which may be none (a keyless local instance).
              if (requiresSavedCredential && !result.requestAuth?.endpoint && !hasRequestAuth(result.requestAuth)) {
                throw new ModelProtocolError(ModelErrorCode.ModelRequestAuthMissing, "Required provider request authentication is unavailable.");
              }
              return result;
            }
            : undefined;
      return {
        messages: request.messages,
        tools: request.tools,
        ...(request.toolChoice === undefined ? {} : { toolChoice: request.toolChoice }),
        responseJsonSchema: request.responseJsonSchema,
        ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
        ...(request.topP === undefined ? {} : { topP: request.topP }),
        ...(request.topK === undefined ? {} : { topK: request.topK }),
        abortSignal: request.abortSignal,
        maxOutputTokens: request.options.maxOutputTokens,
        ...invocationContext,
        ...(singleRookAttempt ? { modelRetryBudget: ModelRetryBudget.Single } : {}),
        ...(shouldAttachReasoningTelemetry
          ? {
              modelCall: {
                ...invocationContext.modelCall,
                reasoning: {
                  ...invocationContext.modelCall?.reasoning,
                  // Previously, with none/off, the archive name was guessed as enabled/disabled, causing Telemetry
                  // Provider Dialogues are considered a unified vocabulary. Here only the public archives requested for the actual choice are recorded.
                  ...(selectedReasoningLevel ? { requestedLevel: selectedReasoningLevel } : {}),
                },
              },
            }
          : {}),
        ...(refreshRuntimeHeadersBeforeAttempt
          ? {
              refreshRuntimeHeadersBeforeAttempt,
            }
          : {}),
      };
    };
}
