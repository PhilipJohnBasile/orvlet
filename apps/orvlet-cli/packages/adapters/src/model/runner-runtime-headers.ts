import type {
  ModelCredentialPoolKey,
  ModelCredentialRefresh,
  ModelCredentialRotation,
  ModelRequestAuth,
} from "@orvlet/contracts";
import { ModelErrorCode, ModelProtocolError } from "@orvlet/contracts";
import type { AiSdkModelTextRequest, ResolvedAiSdkModel } from "./runner-runtime.js";

export class RuntimeHeadersRefreshError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "RuntimeHeadersRefreshError";
  }
}

export async function resolveModelForAttempt(input: {
  attempt: number;
  reason?: "model-request";
  request: AiSdkModelTextRequest;
  resolveModel: (
    requestAuth?: ModelRequestAuth,
    credentialRotation?: ModelCredentialRotation,
    credentialRefresh?: ModelCredentialRefresh,
  ) => ResolvedAiSdkModel;
}): Promise<ResolvedAiSdkModel> {
  const signal = input.request.abortSignal;
  signal?.throwIfAborted();
  const boundModel = input.resolveModel();
  if (!input.request.refreshRuntimeHeadersBeforeAttempt) return boundModel;
  try {
    const refreshResult = await waitForHeaders(
      () =>
        input.request.refreshRuntimeHeadersBeforeAttempt!({
          attempt: input.attempt,
          reason: input.reason ?? "model-request",
          abortSignal: signal,
          providerId: String(boundModel.providerId),
          modelId: String(boundModel.modelId),
          traceContext: input.request.traceContext,
        }),
      signal,
    );
    signal?.throwIfAborted();
    if (!refreshResult.headersApplied || !refreshResult.requestAuth) {
      throw new Error("Provider request auth was not returned before model request attempt.");
    }
    // Current linking is responsible for projecting the full authentication material to private request, not writing sharing Registry, Not to re-elect the model.
    const credentialRotation = refreshResult.credentialPool
      ? createAttemptCredentialRotation({
          first: refreshResult.credentialPool,
          refresh: (credentialOutcome) =>
            waitForHeaders(
              () =>
                input.request.refreshRuntimeHeadersBeforeAttempt!({
                  attempt: input.attempt,
                  reason: input.reason ?? "model-request",
                  abortSignal: signal,
                  providerId: String(boundModel.providerId),
                  modelId: String(boundModel.modelId),
                  traceContext: input.request.traceContext,
                  credentialOutcome,
                }),
              signal,
            ),
        })
      : undefined;
    // A credential from a source (helper, AWS, Google ADC) can be replaced once when a physical
    // request is rejected as unauthenticated (specs/cloud-provider-credentials.md).
    const credentialRefresh: ModelCredentialRefresh | undefined = refreshResult.credentialRefreshable
      ? async () => {
          const refreshed = await waitForHeaders(
            () =>
              input.request.refreshRuntimeHeadersBeforeAttempt!({
                attempt: input.attempt,
                reason: input.reason ?? "model-request",
                abortSignal: signal,
                providerId: String(boundModel.providerId),
                modelId: String(boundModel.modelId),
                traceContext: input.request.traceContext,
                credentialRefresh: true,
              }),
            signal,
          );
          return refreshed.headersApplied ? refreshed.requestAuth : undefined;
        }
      : undefined;
    return input.resolveModel(refreshResult.requestAuth, credentialRotation, credentialRefresh);
  } catch (error) {
    if (signal?.aborted) throw error;
    // Execution field evidence is missing has a stable error code; cannot be headers The waiting general packaging is wrapped.
    if (
      error instanceof ModelProtocolError &&
      error.code === ModelErrorCode.ModelRequestAuthMissing
    )
      throw error;
    throw new RuntimeHeadersRefreshError(error);
  }
}

async function waitForHeaders<T>(run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return run();
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve()
      .then(() => {
        signal.throwIfAborted();
        return run();
      })
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/**
 * Key rotation for one attempt (specs/credential-pools.md): reports the failed key's outcome to the
 * Host and takes the next key it selects. The Host chooses only among keys of the provider named in
 * the request, so the provider, endpoint and model never change. At most poolSize − 1 rotations; the
 * last outcome is still reported so the key shows as cooling down.
 */
export function createAttemptCredentialRotation(input: {
  first: ModelCredentialPoolKey;
  refresh: (
    outcome: { keyId: string; outcome: "rate_limited" | "invalid"; retryAfterMs?: number },
  ) => Promise<{ requestAuth?: ModelRequestAuth; credentialPool?: ModelCredentialPoolKey }>;
}): ModelCredentialRotation {
  let current = input.first.keyId;
  let rotations = 0;
  const maxRotations = Math.max(0, input.first.poolSize - 1);
  return async ({ outcome, retryAfterMs }) => {
    const fromKeyId = current;
    const result = await input.refresh({
      keyId: fromKeyId,
      outcome,
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    });
    if (rotations >= maxRotations) return undefined;
    const next = result.credentialPool;
    const apiKey = result.requestAuth?.apiKey;
    if (!next || !next.available || next.keyId === fromKeyId || !apiKey) return undefined;
    rotations += 1;
    current = next.keyId;
    return { apiKey, keyId: next.keyId, fromKeyId };
  };
}
