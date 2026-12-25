import {
  getCurrentModelInvocationContext,
  modelMessageContentToText,
  type ModelInputTokenCount,
  type ModelInputTokenCountRequest,
  type ModelInputTokenCountResult,
  type ModelRequestDependencies,
} from "@orvlet/contracts";
import {
  resolveFoundationModelsAuthHeaders,
  resolveFoundationModelsBaseUrl,
} from "@orvlet/shared/foundation-models-endpoint";
import {
  isOrvletEngineBaseUrl,
  ORVLET_ENGINE_PLACEHOLDER_BASE_URL,
} from "@orvlet/shared/orvlet-engine";

const APPLE_ON_DEVICE_TOKEN_COUNT_MODELS = new Set([
  "apple-foundation-model",
  "apple-foundation-model-content-tagging",
]);

const TOKEN_COUNT_TIMEOUT_MS = 1_500;

function serializeTokenCountBody(modelId: string, request: ModelInputTokenCountRequest): string {
  const messages = request.messages.map((message) => ({
    role: message.role,
    content:
      typeof message.content === "string"
        ? message.content
        : modelMessageContentToText(message.content),
  }));
  const tools =
    request.tools && request.tools.length > 0
      ? request.tools.map((tool) => ({
          type: "function",
          function: {
            name: tool.name,
            ...(tool.description ? { description: tool.description } : {}),
            parameters: tool.inputSchema,
          },
        }))
      : undefined;
  return JSON.stringify({
    model: modelId,
    messages,
    ...(tools ? { tools } : {}),
  });
}

function parseTokenCountPayload(payload: {
  token_count?: unknown;
  context_size?: unknown;
  available_response_tokens?: unknown;
}): ModelInputTokenCountResult | undefined {
  if (
    typeof payload.token_count !== "number" ||
    !Number.isFinite(payload.token_count) ||
    typeof payload.context_size !== "number" ||
    !Number.isFinite(payload.context_size)
  ) {
    return undefined;
  }
  const availableResponseTokens =
    typeof payload.available_response_tokens === "number" &&
    Number.isFinite(payload.available_response_tokens)
      ? Math.max(0, Math.floor(payload.available_response_tokens))
      : Math.max(0, Math.floor(payload.context_size - payload.token_count));
  return {
    tokenCount: Math.max(0, Math.floor(payload.token_count)),
    contextSize: Math.floor(payload.context_size),
    availableResponseTokens,
  };
}

/**
 * Optional exact native token-count hook for Apple on-device Foundation Models (`POST /v1/token_count`).
 * Invoked only on high-pressure unanchored small-window steps; fails open to `undefined` on any error.
 */
export function createAppleFoundationTokenCount(input: {
  providerTemplateId?: string | null;
  modelId: string;
  baseUrl?: string | null;
  env?: Readonly<Record<string, string | undefined>>;
  transport?: typeof fetch;
}): ModelInputTokenCount | undefined {
  if (!APPLE_ON_DEVICE_TOKEN_COUNT_MODELS.has(input.modelId)) return undefined;
  const rawBaseUrl = input.baseUrl?.trim();
  if (!rawBaseUrl) return undefined;
  if (input.providerTemplateId && input.providerTemplateId !== "apple-foundation-models") {
    return undefined;
  }
  const fetchFn = input.transport ?? fetch;

  return async (request: ModelInputTokenCountRequest): Promise<ModelInputTokenCountResult | undefined> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TOKEN_COUNT_TIMEOUT_MS);
    const onParentAbort = () => controller.abort();
    request.abortSignal?.addEventListener("abort", onParentAbort, { once: true });
    try {
      const resolvedBaseUrl = resolveFoundationModelsBaseUrl(rawBaseUrl, input.env);
      const authHeaders = resolveFoundationModelsAuthHeaders(rawBaseUrl, input.env);
      const endpoint = `${resolvedBaseUrl.replace(/\/+$/u, "")}/token_count`;
      const response = await fetchFn(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", ...authHeaders },
        body: serializeTokenCountBody(input.modelId, request),
        signal: controller.signal,
      });
      if (!response.ok) return undefined;
      return parseTokenCountPayload((await response.json()) as Record<string, unknown>);
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
      request.abortSignal?.removeEventListener("abort", onParentAbort);
    }
  };
}

/**
 * Optional exact native token-count hook for the local Orvlet Engine (`POST /v1/token_count`),
 * using the loaded MLX or GGUF model's exact tokenizer and chat template. Fails open to `undefined`.
 */
export function createOrvletEngineTokenCount(input: {
  providerId: string;
  providerTemplateId?: string | null;
  modelId: string;
  baseUrl?: string | null;
  requestDependencies?: ModelRequestDependencies;
  transport?: typeof fetch;
}): ModelInputTokenCount | undefined {
  const rawBaseUrl = input.baseUrl?.trim();
  const isEngine =
    rawBaseUrl === ORVLET_ENGINE_PLACEHOLDER_BASE_URL ||
    input.providerTemplateId === "orvlet-engine" ||
    input.providerId === "orvlet-engine" ||
    (rawBaseUrl ? isOrvletEngineBaseUrl(rawBaseUrl) : false);
  if (!isEngine || !rawBaseUrl) return undefined;
  const fetchFn = input.transport ?? fetch;

  return async (request: ModelInputTokenCountRequest): Promise<ModelInputTokenCountResult | undefined> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TOKEN_COUNT_TIMEOUT_MS);
    const onParentAbort = () => controller.abort();
    request.abortSignal?.addEventListener("abort", onParentAbort, { once: true });
    try {
      const context = getCurrentModelInvocationContext();
      const authInput = {
        attempt: 1,
        providerId: input.providerId,
        modelId: input.modelId,
        abortSignal: controller.signal,
        traceContext: context?.traceContext,
      };
      const auth = input.requestDependencies?.requestAuth
        ? await input.requestDependencies.requestAuth.source?.resolve(authInput)
        : (await context?.refreshRuntimeHeadersBeforeAttempt?.(authInput))?.requestAuth;
      const targetBaseUrl = auth?.baseUrl?.trim() || rawBaseUrl;
      if (!targetBaseUrl || targetBaseUrl === ORVLET_ENGINE_PLACEHOLDER_BASE_URL) return undefined;
      const headers = new Headers(auth?.headers);
      if (auth?.apiKey && !headers.has("authorization")) {
        headers.set("authorization", `Bearer ${auth.apiKey}`);
      }
      headers.set("content-type", "application/json");
      const endpoint = `${targetBaseUrl.replace(/\/+$/u, "")}/token_count`;
      const response = await fetchFn(endpoint, {
        method: "POST",
        headers,
        body: serializeTokenCountBody(input.modelId, request),
        signal: controller.signal,
        redirect: "error",
      });
      if (!response.ok) return undefined;
      return parseTokenCountPayload((await response.json()) as Record<string, unknown>);
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
      request.abortSignal?.removeEventListener("abort", onParentAbort);
    }
  };
}

/** Unified exact native input token counter for Apple Foundation Models and Orvlet Engine. */
export function createNativeInputTokenCount(input: {
  providerId: string;
  providerTemplateId?: string | null;
  modelId: string;
  baseUrl?: string | null;
  env?: Readonly<Record<string, string | undefined>>;
  requestDependencies?: ModelRequestDependencies;
  transport?: typeof fetch;
}): ModelInputTokenCount | undefined {
  return (
    createAppleFoundationTokenCount(input) ??
    createOrvletEngineTokenCount(input)
  );
}
