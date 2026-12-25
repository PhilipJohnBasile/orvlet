import { randomUUID } from "node:crypto";
import {
  asOllamaRecord,
  trimOllamaToolCallNames,
  type OllamaJsonRecord,
  type OllamaNativeChatOptions,
} from "./ollama-native-chat-types.js";

export async function convertNativeChatResponse(
  response: Response,
  options: OllamaNativeChatOptions,
): Promise<Response> {
  let native: unknown;
  try {
    native = await response.json();
  } catch {
    return protocolFailure("Ollama returned a successful chat response that was not valid JSON.");
  }
  const result = asOllamaRecord(native);
  const message = asOllamaRecord(result?.message);
  if (!result || !message || result.done !== true || message.role !== "assistant") {
    return protocolFailure("Ollama returned an incomplete native chat response.");
  }
  let toolCalls: OllamaJsonRecord[];
  try {
    toolCalls = readNativeToolCalls(message.tool_calls, options.toolCallNames);
  } catch (error) {
    return protocolFailure(error instanceof Error ? error.message : String(error));
  }
  if (message.content !== undefined && message.content !== null && typeof message.content !== "string") {
    return protocolFailure("Ollama returned non-text assistant content.");
  }
  if (message.thinking !== undefined && typeof message.thinking !== "string") {
    return protocolFailure("Ollama returned invalid assistant reasoning content.");
  }

  const usage = readUsage(result);
  const normalized: OllamaJsonRecord = {
    id: `chatcmpl-${randomUUID()}`,
    object: "chat.completion",
    created: readCreatedSeconds(result.created_at),
    model: typeof result.model === "string" ? result.model : options.modelId,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: typeof message.content === "string" ? message.content : null,
          ...(message.thinking ? { reasoning_content: message.thinking } : {}),
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: finishReason(result.done_reason, toolCalls.length > 0),
      },
    ],
    ...(usage ? { usage } : {}),
  };
  const headers = normalizeResponseHeaders(response.headers, "application/json; charset=utf-8");
  return new Response(JSON.stringify(normalized), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function readNativeToolCalls(value: unknown, names: Map<string, string>): OllamaJsonRecord[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error("Ollama returned invalid native tool calls.");
  return value.map((entry) => {
    const fn = asOllamaRecord(asOllamaRecord(entry)?.function);
    if (!fn || typeof fn.name !== "string" || fn.name.length === 0) {
      throw new Error("Ollama returned a tool call without a function name.");
    }
    const id = `ollama-call-${randomUUID()}`;
    names.set(id, fn.name);
    trimOllamaToolCallNames(names);
    return {
      id,
      type: "function",
      function: { name: fn.name, arguments: serializeToolArguments(fn.arguments) },
    };
  });
}

function serializeToolArguments(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined) return "{}";
  const serialized = JSON.stringify(value);
  if (serialized === undefined) throw new Error("Ollama returned tool arguments that could not be serialized.");
  return serialized;
}

function readUsage(record: OllamaJsonRecord): OllamaJsonRecord | undefined {
  const promptTokens = nonNegativeInteger(record.prompt_eval_count);
  const completionTokens = nonNegativeInteger(record.eval_count);
  if (promptTokens === undefined && completionTokens === undefined) return undefined;
  const prompt = promptTokens ?? 0;
  const completion = completionTokens ?? 0;
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion };
}

function readCreatedSeconds(value: unknown): number {
  if (typeof value !== "string") return Math.floor(Date.now() / 1000);
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) ? Math.floor(milliseconds / 1000) : Math.floor(Date.now() / 1000);
}

function nonNegativeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function finishReason(reason: unknown, hasToolCalls: boolean): string {
  if (hasToolCalls) return "tool_calls";
  if (typeof reason === "string" && reason.length > 0) return reason;
  return "stop";
}

export function normalizeResponseHeaders(source: Headers, contentType: string): Headers {
  const headers = new Headers(source);
  headers.set("content-type", contentType);
  headers.delete("content-length");
  headers.delete("content-encoding");
  headers.delete("transfer-encoding");
  return headers;
}

function protocolFailure(message: string): Response {
  return Response.json({ error: { message } }, { status: 502 });
}
