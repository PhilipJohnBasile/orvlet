// Amazon Bedrock Converse / ConverseStream (specs/cloud-provider-credentials.md, "Endpoint formats").
//
// The model adapter builds a Chat Completions request with the OpenAI-compatible SDK; this layer
// translates it into a Converse request and translates the response (JSON or the AWS event
// stream) back into Chat Completions, so tools, streaming, usage and failure handling work as for
// any Chat Completions provider.

import { randomUUID } from "node:crypto";
import { ModelErrorCode } from "@orvlet/contracts";
import { AwsEventStreamDecoder, type AwsEventStreamMessage } from "./aws-eventstream.js";
import {
  anthropicErrorType,
  awsErrorMessage,
  isRecord,
  jsonResponse,
  normalizeAwsErrorResponse,
  readProviderRequest,
  stripTrailingSlash,
  type ProviderFetch,
} from "./cloud-fetch-utils.js";
import { AiSdkModelAdapterError } from "./errors.js";

type Json = Record<string, unknown>;
type ContentBlock = Json;

interface ConverseMessage {
  role: "user" | "assistant";
  content: ContentBlock[];
}

/** Converse fields a model or provider rule may declare; passed through unchanged. */
const PASSTHROUGH_FIELDS = ["serviceTier", "performanceConfig", "additionalModelRequestFields"] as const;

const IMAGE_FORMATS: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpeg",
  "image/jpg": "jpeg",
  "image/gif": "gif",
  "image/webp": "webp",
};

function invalid(message: string): never {
  throw new AiSdkModelAdapterError(ModelErrorCode.InvalidModelRequest, message);
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (isRecord(part) && typeof part.text === "string" ? part.text : ""))
    .join("");
}

function imageBlock(part: Json): ContentBlock {
  const imageUrl = isRecord(part.image_url) ? part.image_url.url : part.image_url;
  const match = typeof imageUrl === "string" ? /^data:([^;,]+);base64,(.*)$/su.exec(imageUrl) : null;
  if (!match) {
    invalid("Bedrock Converse accepts only images sent inline; an image by URL cannot be sent to this provider.");
  }
  const format = IMAGE_FORMATS[match[1]!.toLowerCase()];
  if (!format) invalid(`Bedrock Converse does not accept ${match[1]} images.`);
  return { image: { format, source: { bytes: match[2] } } };
}

function userContent(content: unknown): ContentBlock[] {
  if (typeof content === "string") return content ? [{ text: content }] : [];
  if (!Array.isArray(content)) return [];
  const blocks: ContentBlock[] = [];
  for (const part of content) {
    if (!isRecord(part)) continue;
    if (part.type === "text" && typeof part.text === "string") {
      if (part.text) blocks.push({ text: part.text });
    } else if (part.type === "image_url") {
      blocks.push(imageBlock(part));
    } else {
      invalid(`Bedrock Converse cannot send a ${String(part.type)} part through this provider.`);
    }
  }
  return blocks;
}

function parseToolInput(argumentsText: unknown): unknown {
  if (typeof argumentsText !== "string" || !argumentsText.trim()) return {};
  try {
    const parsed = JSON.parse(argumentsText) as unknown;
    return isRecord(parsed) ? parsed : { value: parsed };
  } catch {
    return {};
  }
}

function pushMessage(messages: ConverseMessage[], role: ConverseMessage["role"], content: ContentBlock[]): void {
  if (content.length === 0) return;
  const last = messages.at(-1);
  // Converse requires alternating roles; adjacent turns of one role become one turn.
  if (last && last.role === role) last.content.push(...content);
  else messages.push({ role, content });
}

/** Translates a Chat Completions request body into a Converse request body. */
export function toConverseRequest(body: Json): { model: string; stream: boolean; request: Json } {
  const model = typeof body.model === "string" ? body.model : invalid("The request names no model.");
  const system: ContentBlock[] = [];
  const messages: ConverseMessage[] = [];
  for (const message of Array.isArray(body.messages) ? body.messages : []) {
    if (!isRecord(message)) continue;
    switch (message.role) {
      case "system":
      case "developer": {
        const text = textOf(message.content);
        if (text) system.push({ text });
        break;
      }
      case "user":
        pushMessage(messages, "user", userContent(message.content));
        break;
      case "assistant": {
        const content: ContentBlock[] = [];
        const text = textOf(message.content);
        if (text.trim()) content.push({ text });
        for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
          if (!isRecord(call) || !isRecord(call.function)) continue;
          content.push({
            toolUse: {
              toolUseId: String(call.id ?? ""),
              name: String(call.function.name ?? ""),
              input: parseToolInput(call.function.arguments),
            },
          });
        }
        pushMessage(messages, "assistant", content);
        break;
      }
      case "tool": {
        const text = textOf(message.content);
        pushMessage(messages, "user", [
          {
            toolResult: {
              toolUseId: String(message.tool_call_id ?? ""),
              content: [{ text: text || "(empty result)" }],
            },
          },
        ]);
        break;
      }
      default:
        break;
    }
  }
  const request: Json = { messages };
  if (system.length > 0) request.system = system;
  const inference: Json = {};
  const maxTokens = body.max_tokens ?? body.max_completion_tokens;
  if (typeof maxTokens === "number") inference.maxTokens = maxTokens;
  if (typeof body.temperature === "number") inference.temperature = body.temperature;
  if (typeof body.top_p === "number") inference.topP = body.top_p;
  if (typeof body.stop === "string") inference.stopSequences = [body.stop];
  else if (Array.isArray(body.stop) && body.stop.length > 0) inference.stopSequences = body.stop;
  if (Object.keys(inference).length > 0) request.inferenceConfig = inference;
  const tools = (Array.isArray(body.tools) ? body.tools : []).flatMap((tool) => {
    if (!isRecord(tool) || !isRecord(tool.function)) return [];
    const fn = tool.function;
    return [
      {
        toolSpec: {
          name: String(fn.name ?? ""),
          ...(typeof fn.description === "string" && fn.description ? { description: fn.description } : {}),
          inputSchema: { json: isRecord(fn.parameters) ? fn.parameters : { type: "object", properties: {} } },
        },
      },
    ];
  });
  if (tools.length > 0) {
    const choice = body.tool_choice;
    const toolChoice =
      choice === "required"
        ? { any: {} }
        : isRecord(choice) && isRecord(choice.function) && typeof choice.function.name === "string"
          ? { tool: { name: choice.function.name } }
          : choice === "auto"
            ? { auto: {} }
            : undefined;
    // `none` keeps the tools without a choice: Bedrock needs them when the history has tool blocks.
    request.toolConfig = { tools, ...(toolChoice ? { toolChoice } : {}) };
  }
  for (const field of PASSTHROUGH_FIELDS) {
    if (body[field] !== undefined) request[field] = body[field];
  }
  return { model, stream: body.stream === true, request };
}

const FINISH_REASONS: Readonly<Record<string, string>> = {
  end_turn: "stop",
  stop_sequence: "stop",
  tool_use: "tool_calls",
  max_tokens: "length",
  model_context_window_exceeded: "length",
  guardrail_intervened: "content_filter",
  content_filtered: "content_filter",
};

function finishReason(stopReason: unknown): string {
  return (typeof stopReason === "string" && FINISH_REASONS[stopReason]) || "stop";
}

function usageOf(usage: unknown): Json | undefined {
  if (!isRecord(usage)) return undefined;
  const input = typeof usage.inputTokens === "number" ? usage.inputTokens : 0;
  const cacheRead = typeof usage.cacheReadInputTokens === "number" ? usage.cacheReadInputTokens : 0;
  const cacheWrite = typeof usage.cacheWriteInputTokens === "number" ? usage.cacheWriteInputTokens : 0;
  const output = typeof usage.outputTokens === "number" ? usage.outputTokens : 0;
  const prompt = input + cacheRead + cacheWrite;
  return {
    prompt_tokens: prompt,
    completion_tokens: output,
    total_tokens: prompt + output,
    ...(cacheRead > 0 ? { prompt_tokens_details: { cached_tokens: cacheRead } } : {}),
  };
}

/** Translates a Converse response body into a Chat Completions response body. */
export function fromConverseResponse(body: unknown, model: string): Json {
  const output = isRecord(body) && isRecord(body.output) ? body.output : {};
  const message = isRecord(output.message) ? output.message : {};
  let text = "";
  let reasoning = "";
  const toolCalls: Json[] = [];
  for (const block of Array.isArray(message.content) ? message.content : []) {
    if (!isRecord(block)) continue;
    if (typeof block.text === "string") text += block.text;
    if (isRecord(block.reasoningContent) && isRecord(block.reasoningContent.reasoningText)) {
      const value = block.reasoningContent.reasoningText.text;
      if (typeof value === "string") reasoning += value;
    }
    if (isRecord(block.toolUse)) {
      toolCalls.push({
        id: String(block.toolUse.toolUseId ?? ""),
        type: "function",
        function: { name: String(block.toolUse.name ?? ""), arguments: JSON.stringify(block.toolUse.input ?? {}) },
      });
    }
  }
  const usage = usageOf(isRecord(body) ? body.usage : undefined);
  return {
    id: `chatcmpl-${randomUUID()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1_000),
    model,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: text || null,
          ...(reasoning ? { reasoning_content: reasoning } : {}),
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: finishReason(isRecord(body) ? body.stopReason : undefined),
      },
    ],
    ...(usage ? { usage } : {}),
  };
}

function sse(data: unknown): string {
  return `data: ${JSON.stringify(data)}\n\n`;
}

function decodePayload(message: AwsEventStreamMessage): Json {
  try {
    const parsed = JSON.parse(new TextDecoder().decode(message.payload)) as unknown;
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** Streams Chat Completions chunks for a ConverseStream event stream. */
export function converseEventStreamToChatChunks(
  body: ReadableStream<Uint8Array>,
  model: string,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const decoder = new AwsEventStreamDecoder();
  const id = `chatcmpl-${randomUUID()}`;
  const created = Math.floor(Date.now() / 1_000);
  const chunk = (fields: Json) => ({ id, object: "chat.completion.chunk", created, model, ...fields });
  const delta = (value: Json, finish: string | null = null) =>
    chunk({ choices: [{ index: 0, delta: value, finish_reason: finish }] });
  const toolIndexByBlock = new Map<number, number>();
  let finished = false;
  const reader = body.getReader();
  const translate = (message: AwsEventStreamMessage): string[] => {
    const messageType = message.headers[":message-type"];
    if (messageType === "exception" || messageType === "error") {
      const name = String(message.headers[":exception-type"] ?? message.headers[":error-code"] ?? "");
      const payload = decodePayload(message);
      const text = awsErrorMessage(payload, String(message.headers[":error-message"] ?? "The provider ended the stream with an error."));
      finished = true;
      return [sse({ error: { message: text, type: anthropicErrorType(name, 0), ...(name ? { code: name } : {}) } })];
    }
    const payload = decodePayload(message);
    switch (message.headers[":event-type"]) {
      case "contentBlockStart": {
        const start = isRecord(payload.start) ? payload.start : {};
        if (!isRecord(start.toolUse)) return [];
        const blockIndex = Number(payload.contentBlockIndex ?? 0);
        const toolIndex = toolIndexByBlock.size;
        toolIndexByBlock.set(blockIndex, toolIndex);
        return [
          sse(
            delta({
              tool_calls: [
                {
                  index: toolIndex,
                  id: String(start.toolUse.toolUseId ?? ""),
                  type: "function",
                  function: { name: String(start.toolUse.name ?? ""), arguments: "" },
                },
              ],
            }),
          ),
        ];
      }
      case "contentBlockDelta": {
        const value = isRecord(payload.delta) ? payload.delta : {};
        if (typeof value.text === "string") return [sse(delta({ content: value.text }))];
        if (isRecord(value.toolUse) && typeof value.toolUse.input === "string") {
          const toolIndex = toolIndexByBlock.get(Number(payload.contentBlockIndex ?? 0));
          if (toolIndex === undefined) return [];
          return [sse(delta({ tool_calls: [{ index: toolIndex, function: { arguments: value.toolUse.input } }] }))];
        }
        if (isRecord(value.reasoningContent) && typeof value.reasoningContent.text === "string") {
          return [sse(delta({ reasoning_content: value.reasoningContent.text }))];
        }
        return [];
      }
      case "messageStop":
        return [sse(delta({}, finishReason(payload.stopReason)))];
      case "metadata": {
        const usage = usageOf(payload.usage);
        return usage ? [sse(chunk({ choices: [], usage }))] : [];
      }
      default:
        return [];
    }
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        // A pull that enqueues nothing is not called again, so read until there is output: a
        // network chunk often holds only part of a message or events that translate to nothing.
        for (;;) {
          const { done, value } = await reader.read();
          if (done) {
            if (decoder.hasPartialMessage()) {
              controller.enqueue(encoder.encode(sse({ error: { message: "The provider's event stream ended in the middle of a message.", type: "api_error" } })));
            } else if (!finished) {
              controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            }
            controller.close();
            return;
          }
          const out = decoder.push(value).flatMap(translate).join("");
          if (out) controller.enqueue(encoder.encode(out));
          if (finished) {
            await reader.cancel().catch(() => undefined);
            controller.close();
            return;
          }
          if (out) return;
        }
      } catch (error) {
        await reader.cancel().catch(() => undefined);
        controller.error(error);
      }
    },
    async cancel(reason) {
      await reader.cancel(reason).catch(() => undefined);
    },
  });
}

/**
 * Sends Chat Completions requests of the OpenAI-compatible SDK to Bedrock's Converse API. Only the
 * `/chat/completions` request is supported; anything else fails without being sent.
 */
export function createBedrockConverseFetch(fetch: ProviderFetch, options: { readonly baseURL: string }): ProviderFetch {
  const base = stripTrailingSlash(options.baseURL);
  return async (input, init) => {
    const request = await readProviderRequest(input, init);
    if (request.method !== "POST" || !/\/chat\/completions\/?$/u.test(new URL(request.url).pathname)) {
      invalid("This Bedrock Converse provider supports only model requests.");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(request.body ?? "");
    } catch {
      invalid("The model request body is not JSON.");
    }
    if (!isRecord(parsed)) invalid("The model request body is not a JSON object.");
    const { model, stream, request: converse } = toConverseRequest(parsed);
    const headers = new Headers(request.headers);
    headers.set("content-type", "application/json");
    headers.set("accept", stream ? "application/vnd.amazon.eventstream" : "application/json");
    const url = `${base}/model/${encodeURIComponent(model)}/${stream ? "converse-stream" : "converse"}`;
    const response = await fetch(url, {
      ...request.init,
      method: "POST",
      headers,
      body: JSON.stringify(converse),
    });
    if (!response.ok) return normalizeAwsErrorResponse(response, "openai");
    if (!stream) {
      const body = (await response.json().catch(() => undefined)) as unknown;
      return jsonResponse(200, fromConverseResponse(body, model), response.headers);
    }
    if (!response.body) invalid("The provider returned an empty stream.");
    const responseHeaders = new Headers(response.headers);
    responseHeaders.set("content-type", "text/event-stream");
    responseHeaders.delete("content-length");
    return new Response(converseEventStreamToChatChunks(response.body, model), {
      status: 200,
      headers: responseHeaders,
    });
  };
}
