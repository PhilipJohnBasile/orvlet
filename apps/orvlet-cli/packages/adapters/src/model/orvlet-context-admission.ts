import { getCurrentModelInvocationContext, type ModelContextAdmission, type ModelRequestDependencies } from "@orvlet/contracts";
import {
  isOrvletEngineBaseUrl,
  ORVLET_ENGINE_PLACEHOLDER_BASE_URL,
  orvletContextAdmissionRequestSchema,
  orvletContextAdmissionResultSchema,
} from "@orvlet/shared/orvlet-engine";

/** Only the explicit Host-bound provider can acquire the private Engine operation. */
export function createOrvletContextAdmission(input: {
  providerId: string;
  modelId: string;
  baseUrl: string | undefined;
  requestDependencies?: ModelRequestDependencies;
  transport?: typeof globalThis.fetch;
  timeoutMs?: number;
}): ModelContextAdmission | undefined {
  if (input.baseUrl !== ORVLET_ENGINE_PLACEHOLDER_BASE_URL) return undefined;
  return async (request) => {
    request.abortSignal?.throwIfAborted();
    const deadline = AbortSignal.timeout(input.timeoutMs ?? 30_000);
    const signal = request.abortSignal ? AbortSignal.any([request.abortSignal, deadline]) : deadline;
    const context = getCurrentModelInvocationContext();
    const authInput = {
      attempt: 1, providerId: input.providerId, modelId: input.modelId,
      abortSignal: signal, traceContext: context?.traceContext,
    };
    const auth = input.requestDependencies?.requestAuth
      ? await input.requestDependencies.requestAuth.source?.resolve(authInput)
      : (await context?.refreshRuntimeHeadersBeforeAttempt?.(authInput))?.requestAuth;
    if (!auth?.baseUrl || auth.baseUrl === ORVLET_ENGINE_PLACEHOLDER_BASE_URL ||
        !isOrvletEngineBaseUrl(auth.baseUrl)) {
      throw new Error("The Orvlet Engine context endpoint is unavailable.");
    }
    const headers = new Headers(auth.headers);
    if (auth.apiKey && !headers.has("authorization")) headers.set("authorization", `Bearer ${auth.apiKey}`);
    if (!headers.has("authorization") && !headers.has("x-api-key")) {
      throw new Error("Orvlet Engine context admission requires request authentication.");
    }
    headers.set("content-type", "application/json");
    const body = orvletContextAdmissionRequestSchema.parse({
      model: input.modelId, requiredContextTokens: request.requiredContextTokens,
    });
    const response = await (input.transport ?? globalThis.fetch)(
      new URL("/orvlet/context/admit", auth.baseUrl), {
        method: "POST", headers, body: JSON.stringify(body), signal,
        redirect: "error",
      },
    );
    if (!response.ok) throw new Error(`Orvlet Engine context admission failed (${response.status}).`);
    const result = orvletContextAdmissionResultSchema.parse(await response.json());
    if (result.model !== input.modelId) throw new Error("Orvlet Engine context admission returned another model.");
    signal.throwIfAborted();
    return result;
  };
}
