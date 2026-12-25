import { createOllamaNativeChatEventStream } from "./ollama-native-chat-stream.js";
import { convertOpenAIChatRequest, isLocalOllamaEndpoint } from "./ollama-native-chat-request.js";
import { convertNativeChatResponse } from "./ollama-native-chat-response.js";
import type { OllamaJsonRecord, OllamaNativeChatOptions, OllamaProviderFetch } from "./ollama-native-chat-types.js";

export type { OllamaNativeChatOptions } from "./ollama-native-chat-types.js";
export { isLocalOllamaEndpoint } from "./ollama-native-chat-request.js";

/** Ollama's `/v1` API does not carry `num_ctx`; route configured local requests through native chat. */
export function createOllamaNativeChatFetch(
  fetch: OllamaProviderFetch,
  options: OllamaNativeChatOptions,
): OllamaProviderFetch {
  if (!isLocalOllamaEndpoint(options.providerTemplateId, options.baseURL)) return fetch;
  if (!Number.isSafeInteger(options.numCtx) || options.numCtx <= 0) return fetch;

  return async (input, init) => {
    const request = new Request(input, init);
    const requestUrl = new URL(request.url);
    if (request.method !== "POST" || !requestUrl.pathname.endsWith("/chat/completions")) {
      return unsupportedRequest("Ollama native context can only be applied to a chat completion request.");
    }

    let body: unknown;
    try {
      body = await request.clone().json();
    } catch {
      return unsupportedRequest("The Ollama chat request was not valid JSON.");
    }
    const source = asRecord(body);
    if (!source) return unsupportedRequest("The Ollama chat request must be a JSON object.");
    const includeUsage = asRecord(source.stream_options)?.include_usage !== false;

    let nativeBody: OllamaJsonRecord;
    try {
      nativeBody = convertOpenAIChatRequest(source, options);
    } catch (error) {
      return unsupportedRequest(error instanceof Error ? error.message : String(error));
    }

    const headers = new Headers(request.headers);
    headers.delete("content-length");
    const nativeUrl = new URL(`/api/chat${requestUrl.search}`, requestUrl.origin);
    const nativeRequest = new Request(nativeUrl, {
      method: "POST",
      headers,
      body: JSON.stringify(nativeBody),
      signal: request.signal,
      redirect: request.redirect,
      cache: request.cache,
      credentials: request.credentials,
      mode: request.mode,
      referrer: request.referrer,
      referrerPolicy: request.referrerPolicy,
      integrity: request.integrity,
      keepalive: request.keepalive,
    });
    const response = await fetch(nativeRequest);
    if (!response.ok) return response;
    if (nativeBody.stream === true) {
      return createOllamaNativeChatEventStream(response, {
        modelId: options.modelId,
        toolCallNames: options.toolCallNames,
        includeUsage,
      });
    }
    return convertNativeChatResponse(response, options);
  };
}

export function effectiveOllamaContextWindow(input: {
  readonly contextWindow: number;
  readonly numCtx: number | undefined;
  readonly providerTemplateId?: string | null;
  readonly baseURL: string | undefined;
}): number {
  return isLocalOllamaEndpoint(input.providerTemplateId, input.baseURL) &&
    Number.isSafeInteger(input.numCtx) &&
    (input.numCtx ?? 0) > 0
    ? Math.min(input.contextWindow, input.numCtx!)
    : input.contextWindow;
}

function asRecord(value: unknown): OllamaJsonRecord | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as OllamaJsonRecord)
    : undefined;
}

function unsupportedRequest(message: string): Response {
  return Response.json({ error: { message } }, { status: 400 });
}
