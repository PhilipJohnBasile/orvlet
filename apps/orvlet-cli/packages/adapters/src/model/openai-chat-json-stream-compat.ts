// OpenAI Chat Completions non-SSE JSON compatibility (`specs/wisp-local-runtime-integration.md`).
// Some local OpenAI-compatible gateways (such as `wisp_serve_gateway.py`) answer streaming
// `/v1/chat/completions` requests (`stream: true`) with HTTP 200 and a standard `application/json`
// Chat Completion payload (`choices[].message`) rather than `text/event-stream`. Without translation,
// the AI SDK's EventSource parser finds zero `data:` frames and drops text, reasoning, tool calls,
// usage, and the finish reason (finishing with `reason: "other"`).
//
// This fetch layer checks only streaming requests whose 2xx answer is not `text/event-stream` and
// translates a valid Chat Completion JSON payload into standard OpenAI SSE `chat.completion.chunk`
// frames plus `data: [DONE]` in a single upstream request. Normal SSE providers pass through
// incrementally without cloning or buffering.
import { randomUUID } from "node:crypto";

type ProviderFetch = typeof globalThis.fetch;

/** The legacy gateway requires JSON. The product adapter streams OpenAI chunks directly. */
export function createWispRookChatFetch(baseFetch: ProviderFetch, protocol: "gateway" | "product" = "gateway"): ProviderFetch {
  return async (request, init) => {
    const url = new URL(request instanceof Request ? request.url : request);
    if (!url.pathname.endsWith("/chat/completions")) return baseFetch(request, init);
    if (protocol === "product") return baseFetch(request, { ...init, redirect: "error" });
    const body = await readRequestBody(request, init);
    if (body?.model !== "wisp-rook") return baseFetch(request, init);
    body.stream = false;
    delete body.stream_options;
    const limit = body.max_tokens ?? body.max_completion_tokens;
    if (typeof limit === "number") body.max_tokens = Math.min(limit, 4096);
    delete body.max_completion_tokens;
    // Explicit unsupported settings reach the gateway so that its error is visible to the caller.
    const headers = new Headers(init?.headers ?? (request instanceof Request ? request.headers : undefined));
    headers.delete("content-length");
    return baseFetch(request, { ...init, headers, body: JSON.stringify(body), redirect: "error" });
  };
}

export function createOpenAICompatibleJsonStreamCompatFetch(baseFetch: ProviderFetch): ProviderFetch {
  return async (request, init) => {
    const wantsStream = (await readRequestBody(request, init))?.stream === true;
    const response = await baseFetch(request, init);
    if (!wantsStream || !response.ok || isEventStream(response)) {
      return response;
    }

    const rawText = await response.clone().text().catch(() => undefined);
    if (!rawText) {
      return response;
    }

    const payload = parseJsonRecord(rawText);
    if (!payload) {
      return response;
    }

    const sseBody = translateChatCompletionJsonToSse(payload);
    if (sseBody === undefined) {
      return response;
    }

    void response.body?.cancel().catch(() => undefined);

    const headers = new Headers(response.headers);
    headers.set("content-type", "text/event-stream; charset=utf-8");
    headers.set("cache-control", "no-cache");
    headers.delete("content-length");
    headers.delete("content-encoding");
    headers.delete("transfer-encoding");

    return new Response(sseBody, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  };
}

/**
 * Translates a non-streaming OpenAI Chat Completion JSON object (`choices[].message`) into
 * standard OpenAI SSE `chat.completion.chunk` frames terminated by `data: [DONE]`.
 * Returns `undefined` when `payload` is not a Chat Completion message payload.
 */
export function translateChatCompletionJsonToSse(payload: Record<string, unknown>): string | undefined {
  if (!Array.isArray(payload.choices)) {
    return undefined;
  }
  const choice = payload.choices.find(isPlainRecord);
  if (!choice || !isPlainRecord(choice.message)) {
    return undefined;
  }

  const message = choice.message;
  const id = typeof payload.id === "string" && payload.id.length > 0 ? payload.id : `chatcmpl-${randomUUID()}`;
  const created =
    typeof payload.created === "number" && Number.isFinite(payload.created)
      ? payload.created
      : Math.floor(Date.now() / 1000);
  const model = typeof payload.model === "string" ? payload.model : undefined;
  const choiceIndex =
    typeof choice.index === "number" && Number.isInteger(choice.index) && choice.index >= 0
      ? choice.index
      : 0;

  const baseChunk: Record<string, unknown> = {
    id,
    object: "chat.completion.chunk",
    created,
    ...(model !== undefined ? { model } : {}),
  };

  const reasoningContent =
    typeof message.reasoning_content === "string" && message.reasoning_content.length > 0
      ? message.reasoning_content
      : undefined;
  const reasoning =
    reasoningContent === undefined && typeof message.reasoning === "string" && message.reasoning.length > 0
      ? message.reasoning
      : undefined;
  const content = extractMessageContent(message.content);
  const toolCalls = normalizeToolCalls(message.tool_calls);
  const logprobs = choice.logprobs !== undefined ? choice.logprobs : undefined;
  const finishReason =
    typeof choice.finish_reason === "string" && choice.finish_reason.length > 0
      ? choice.finish_reason
      : toolCalls.length > 0
        ? "tool_calls"
        : "stop";

  const frames: string[] = [];
  let sentRole = false;

  const pushDelta = (delta: Record<string, unknown>, extraChoice?: Record<string, unknown>) => {
    const withRole = sentRole ? delta : { role: "assistant", ...delta };
    sentRole = true;
    frames.push(
      `data: ${JSON.stringify({
        ...baseChunk,
        choices: [{ index: choiceIndex, delta: withRole, finish_reason: null, ...extraChoice }],
      })}\n\n`,
    );
  };

  if (reasoningContent !== undefined) {
    pushDelta({ reasoning_content: reasoningContent });
  } else if (reasoning !== undefined) {
    pushDelta({ reasoning });
  }

  if (content !== undefined) {
    pushDelta({ content }, logprobs !== undefined ? { logprobs } : undefined);
  }

  if (toolCalls.length > 0) {
    pushDelta({ tool_calls: toolCalls });
  }

  const finalChunk: Record<string, unknown> = {
    ...baseChunk,
    choices: [
      {
        index: choiceIndex,
        delta: sentRole ? {} : { role: "assistant" },
        finish_reason: finishReason,
        ...(content === undefined && logprobs !== undefined ? { logprobs } : {}),
      },
    ],
    ...(isPlainRecord(payload.usage) ? { usage: payload.usage } : {}),
    ...(isPlainRecord(payload.timings) ? { timings: payload.timings } : {}),
    ...(typeof payload.system_fingerprint === "string"
      ? { system_fingerprint: payload.system_fingerprint }
      : {}),
    ...(typeof payload.service_tier === "string" ? { service_tier: payload.service_tier } : {}),
  };

  frames.push(`data: ${JSON.stringify(finalChunk)}\n\n`);
  frames.push("data: [DONE]\n\n");
  return frames.join("");
}

async function readRequestBody(
  request: Parameters<ProviderFetch>[0],
  init: RequestInit | undefined,
): Promise<Record<string, unknown> | undefined> {
  const rawBody =
    typeof init?.body === "string"
      ? init.body
      : request instanceof Request && init?.body === undefined
        ? await request.clone().text().catch(() => undefined)
        : undefined;
  return rawBody ? parseJsonRecord(rawBody) : undefined;
}

function isEventStream(response: Response): boolean {
  return response.headers.get("content-type")?.toLowerCase().includes("event-stream") === true;
}

function extractMessageContent(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value.length > 0 ? value : undefined;
  }
  if (!Array.isArray(value)) {
    return undefined;
  }
  const parts: string[] = [];
  for (const item of value) {
    const part = isPlainRecord(item) ? item : undefined;
    if (part?.type === "text" && typeof part.text === "string" && part.text.length > 0) {
      parts.push(part.text);
    }
  }
  return parts.length > 0 ? parts.join("") : undefined;
}

function normalizeToolCalls(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const normalized: Record<string, unknown>[] = [];
  for (let idx = 0; idx < value.length; idx += 1) {
    const entry = value[idx];
    if (!isPlainRecord(entry)) continue;
    const fn = isPlainRecord(entry.function) ? entry.function : undefined;
    if (!fn || typeof fn.name !== "string" || fn.name.length === 0) continue;
    const index =
      typeof entry.index === "number" && Number.isInteger(entry.index) && entry.index >= 0
        ? entry.index
        : normalized.length;
    const id =
      typeof entry.id === "string" && entry.id.length > 0 ? entry.id : `call_${randomUUID()}`;
    normalized.push({
      index,
      id,
      type: "function",
      function: {
        name: fn.name,
        arguments: serializeToolArguments(fn.arguments),
      },
      ...(isPlainRecord(entry.extra_content) ? { extra_content: entry.extra_content } : {}),
    });
  }
  return normalized;
}

function serializeToolArguments(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return "{}";
  try {
    return JSON.stringify(value) ?? "{}";
  } catch {
    return "{}";
  }
}

function parseJsonRecord(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isPlainRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
