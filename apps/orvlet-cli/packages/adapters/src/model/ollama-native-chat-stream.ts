import { randomUUID } from "node:crypto";
import { normalizeResponseHeaders } from "./ollama-native-chat-response.js";
import { asOllamaRecord, trimOllamaToolCallNames } from "./ollama-native-chat-types.js";

type OllamaRecord = Record<string, unknown>;

export interface OllamaNativeChatStreamOptions {
  readonly modelId: string;
  readonly toolCallNames: Map<string, string>;
  readonly includeUsage?: boolean;
}

/** Converts Ollama's newline-delimited native chat records into OpenAI-compatible SSE. */
export function createOllamaNativeChatEventStream(
  response: Response,
  options: OllamaNativeChatStreamOptions,
): Response {
  const body = response.body;
  if (!body) return protocolFailure("Ollama returned an empty streaming response.");

  const reader = body.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const completionId = `chatcmpl-${randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  const toolCallsByIndex = new Map<number, { name: string; arguments: string }>();
  let buffer = "";
  let completed = false;
  let canceled = false;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const enqueue = (record: OllamaRecord) => {
        const message = asOllamaRecord(record.message);
        if (record.done !== true && record.done !== false) {
          throw new Error("Ollama returned a chat stream record without a boolean `done` field.");
        }
        if (!message || message.role !== "assistant") {
          throw new Error("Ollama returned a chat stream record without an assistant message.");
        }
        if (message.content !== undefined && message.content !== null && typeof message.content !== "string") {
          throw new Error("Ollama returned non-text assistant content in its chat stream.");
        }
        if (message.thinking !== undefined && typeof message.thinking !== "string") {
          throw new Error("Ollama returned invalid assistant reasoning content in its chat stream.");
        }

        const delta: Record<string, unknown> = {};
        if (typeof message?.thinking === "string" && message.thinking.length > 0) {
          delta.reasoning_content = message.thinking;
        }
        if (typeof message?.content === "string" && message.content.length > 0) {
          delta.content = message.content;
        }

        mergeNativeToolCalls(message.tool_calls, toolCallsByIndex);
        if (record.done === true && toolCallsByIndex.size > 0) {
          delta.tool_calls = [...toolCallsByIndex.entries()].map(([index, call]) => {
            const id = `ollama-call-${randomUUID()}`;
            options.toolCallNames.set(id, call.name);
            trimOllamaToolCallNames(options.toolCallNames);
            return { index, id, type: "function", function: call };
          });
        }

        const usage = record.done === true && options.includeUsage !== false ? readUsage(record) : undefined;
        const chunk: Record<string, unknown> = {
          id: completionId,
          object: "chat.completion.chunk",
          created,
          model: typeof record.model === "string" ? record.model : options.modelId,
          choices: [
            {
              index: 0,
              delta,
              finish_reason: record.done === true ? finishReason(record.done_reason, toolCallsByIndex.size > 0) : null,
            },
          ],
          ...(usage ? { usage } : {}),
        };
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
        if (record.done === true) completed = true;
      };

      const processLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        const parsed: unknown = JSON.parse(trimmed);
        const record = asOllamaRecord(parsed);
        if (!record) throw new Error("Ollama returned a non-object chat stream record.");
        enqueue(record);
      };

      void (async () => {
        try {
          for (;;) {
            const result = await reader.read();
            if (result.done) break;
            buffer += decoder.decode(result.value, { stream: true });
            const lines = buffer.split(/\r?\n/u);
            buffer = lines.pop() ?? "";
            for (const line of lines) processLine(line);
          }
          buffer += decoder.decode();
          if (buffer.trim()) processLine(buffer);
          if (!completed) throw new Error("Ollama closed its chat stream before the final record.");
          if (!canceled) {
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
          }
        } catch (error) {
          if (!canceled) controller.error(error);
        } finally {
          reader.releaseLock();
        }
      })();
    },
    async cancel(reason) {
      canceled = true;
      await reader.cancel(reason).catch(() => undefined);
    },
  });

  const headers = normalizeResponseHeaders(response.headers, "text/event-stream; charset=utf-8");
  headers.set("cache-control", "no-cache");
  return new Response(stream, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function mergeNativeToolCalls(
  value: unknown,
  calls: Map<number, { name: string; arguments: string }>,
): void {
  if (value === undefined || value === null) return;
  if (!Array.isArray(value)) throw new Error("Ollama returned invalid tool calls in its chat stream.");
  value.forEach((entry, index) => {
    const fn = asOllamaRecord(asOllamaRecord(entry)?.function);
    if (!fn || typeof fn.name !== "string" || fn.name.length === 0) {
      throw new Error("Ollama returned a tool call without a function name.");
    }
    const args = serializeToolArguments(fn.arguments);
    const current = calls.get(index);
    calls.set(index, {
      name: fn.name,
      arguments: current && !args.startsWith(current.arguments) ? current.arguments + args : args,
    });
  });
}

function serializeToolArguments(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined) return "{}";
  const serialized = JSON.stringify(value);
  if (serialized === undefined) throw new Error("Ollama returned tool arguments that could not be serialized.");
  return serialized;
}

function readUsage(record: OllamaRecord): Record<string, number> | undefined {
  const promptTokens = nonNegativeInteger(record.prompt_eval_count);
  const completionTokens = nonNegativeInteger(record.eval_count);
  if (promptTokens === undefined && completionTokens === undefined) return undefined;
  const input = promptTokens ?? 0;
  const output = completionTokens ?? 0;
  return { prompt_tokens: input, completion_tokens: output, total_tokens: input + output };
}

function finishReason(reason: unknown, hasToolCalls: boolean): string {
  if (hasToolCalls) return "tool_calls";
  if (typeof reason === "string" && reason.length > 0) return reason;
  return "stop";
}

function nonNegativeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function protocolFailure(message: string): Response {
  return Response.json({ error: { message } }, { status: 502 });
}
