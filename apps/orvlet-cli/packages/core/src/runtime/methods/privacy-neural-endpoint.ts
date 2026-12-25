// The Orvlet Engine endpoint of the privacy filter's neural lane (specs/privacy-filter.md, "Neural
// detection"). The engine is reached with the same Host-resolved credentials as a model request to
// the Orvlet Engine provider; the agent never stores them. Undefined when the Host cannot provide an
// Orvlet Engine endpoint, so the lane reports itself unavailable instead of guessing an address.
import { isOrvletEngineBaseUrl, ORVLET_ENGINE_PLACEHOLDER_BASE_URL, ORVLET_ENGINE_TEMPLATE_ID } from "@orvlet/shared/orvlet-engine";
import type { AgentRuntimeInternal } from "../internal.js";

export async function resolvePrivacyNeuralEndpoint(
  runtime: AgentRuntimeInternal,
  input: { providerId?: string; modelId: string; signal?: AbortSignal },
): Promise<{ baseUrl: string; headers: Record<string, string> } | undefined> {
  const port = runtime.providerRuntimeHeadersPort;
  if (!port) return undefined;
  const result = await port.refreshBeforeModelRequest({
    ...(input.signal ? { abortSignal: input.signal } : {}),
    modelId: input.modelId,
    providerId: input.providerId ?? ORVLET_ENGINE_TEMPLATE_ID,
    reason: "model-request",
    sessionId: runtime.sessionId,
    traceContext: runtime.rootTraceContext,
  });
  const auth = result.requestAuth;
  if (!result.headersApplied || !auth?.baseUrl || auth.baseUrl === ORVLET_ENGINE_PLACEHOLDER_BASE_URL || !isOrvletEngineBaseUrl(auth.baseUrl)) {
    return undefined;
  }
  const headers: Record<string, string> = { ...auth.headers };
  if (auth.apiKey && !Object.keys(headers).some((key) => key.toLowerCase() === "authorization")) {
    headers.authorization = `Bearer ${auth.apiKey}`;
  }
  return { baseUrl: auth.baseUrl, headers };
}
