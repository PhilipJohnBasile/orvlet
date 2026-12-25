import { traceContextToLogContext } from "../deps.js";
import type {
  ModelCredentialOutcome,
  ModelCredentialPoolKey,
  ModelEndpointLease,
  ModelEndpointLeaseBinding,
  ModelEndpointLeaseRelease,
  ModelRequestAuth,
} from "@orvlet/contracts";
import type { OrvletProviderCredentialBinding } from "@orvlet/shared";
import type { Model, TraceContext } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";

export function createRefreshRuntimeHeadersBeforeModelAttempt(
  runtime: AgentRuntimeInternal,
  input: {
    abortSignal?: AbortSignal;
    model: Model;
    traceContext: TraceContext;
  },
):
  | ((attemptInput: {
      credentialBinding?: OrvletProviderCredentialBinding;
      credentialOutcome?: ModelCredentialOutcome;
      credentialRefresh?: boolean;
      endpointLease?: ModelEndpointLeaseBinding;
      attempt: number;
      reason?: "model-request";
      abortSignal?: AbortSignal;
    }) => Promise<{
      headersApplied: boolean;
      requestAuth?: ModelRequestAuth;
      credentialPool?: ModelCredentialPoolKey;
      credentialRefreshable?: boolean;
      endpointLease?: ModelEndpointLease;
    }>)
  | undefined {
  const runtimeHeadersPort = runtime.providerRuntimeHeadersPort;
  if (
    !runtimeHeadersPort ||
    !(
      runtimeHeadersPort.shouldRefreshBeforeModelRequest?.({
        providerId: String(input.model.providerId),
        modelId: String(input.model.modelId),
      }) ?? true
    )
  ) {
    return undefined;
  }

  return async (attemptInput) => {
    // Resolve credentials for every model attempt, including retries, title generation and compaction.
    // Child runtime ports map the session ID to the client-known root session while preserving
    // the selected provider and immutable credential binding.
    const refreshResult = await runtimeHeadersPort.refreshBeforeModelRequest({
      credentialBinding: attemptInput.credentialBinding,
      ...(attemptInput.credentialOutcome
        ? { credentialOutcome: attemptInput.credentialOutcome }
        : {}),
      ...(attemptInput.credentialRefresh ? { credentialRefresh: true } : {}),
      ...(attemptInput.endpointLease ? { endpointLease: attemptInput.endpointLease } : {}),
      abortSignal: attemptInput.abortSignal ?? input.abortSignal,
      modelId: String(input.model.modelId),
      providerId: String(input.model.providerId),
      reason: attemptInput.reason ?? "model-request",
      sessionId: runtime.sessionId,
      traceContext: input.traceContext,
      turnId: input.traceContext.turnId,
    });
    if (!refreshResult.headersApplied) {
      throw new Error("Provider runtime headers were not applied before model request attempt.");
    }
    runtime.logger?.debug("Provider runtime headers refreshed before model request attempt", {
      ...traceContextToLogContext(input.traceContext),
      attempt: attemptInput.attempt,
      event: "model.request.runtime_headers_refreshed",
      headersApplied: refreshResult.headersApplied,
      module: "core.runtime",
      providerId: String(input.model.providerId),
    });
    return refreshResult;
  };
}

/**
 * The outcome report for a logical request that held a local endpoint lease
 * (specs/ollama-endpoint-pools.md). Undefined without a Host port; the report itself never throws
 * into the model request, which has already finished.
 */
export function createReleaseEndpointLeaseAfterModelRequest(
  runtime: AgentRuntimeInternal,
  input: { traceContext: TraceContext },
): ((release: ModelEndpointLeaseRelease) => Promise<void>) | undefined {
  const runtimeHeadersPort = runtime.providerRuntimeHeadersPort;
  if (!runtimeHeadersPort?.releaseEndpointLease) return undefined;
  return async (release) => {
    try {
      await runtimeHeadersPort.releaseEndpointLease!({
        ...release,
        sessionId: runtime.sessionId,
        traceContext: input.traceContext,
      });
    } catch (error) {
      runtime.logger?.warn("Local endpoint lease outcome could not be reported", {
        ...traceContextToLogContext(input.traceContext),
        event: "model.request.endpoint_lease_release_failed",
        module: "core.runtime",
        providerId: release.providerId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };
}
