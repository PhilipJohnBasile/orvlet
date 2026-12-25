// The keeper-local `chat` control method (specs/persistent-provider-hosts.md, "CLI parity"): one
// streamed `POST /v1/chat/completions` to the keeper's own engine on loopback, with the engine token,
// which never leaves the keeper. Only a fixed set of fields is accepted, so a control connection is
// not a general HTTP proxy. Deltas are relayed as events; the final answer carries the usage.
import { request as httpRequest } from "node:http";

export const KEEPER_CHAT_METHOD = "chat";
const MAX_MESSAGES = 256;
const MAX_CONTENT_BYTES = 1024 * 1024;
const CHAT_FIELDS = new Set(["model", "messages", "maxTokens", "temperature", "ttl", "excludeThinkingBlocks"]);
const ROLES = new Set(["system", "user", "assistant"]);

export interface KeeperChatParams {
  model: string;
  messages: { role: "system" | "user" | "assistant"; content: string; reasoning_content?: string }[];
  maxTokens?: number;
  temperature?: number;
  excludeThinkingBlocks?: boolean;
  ttl?: number;
}

export interface KeeperChatUsage {
  promptTokens?: number;
  cachedPromptTokens?: number;
  completionTokens?: number;
}

export interface KeeperChatResult {
  text: string;
  reasoning?: string;
  finishReason: string | null;
  usage: KeeperChatUsage;
}

export type KeeperChatEvent = { event: "delta" | "reasoning"; text: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function wholeNumber(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

/** Validates the control request's params; anything outside the fixed shape is refused. Pure. */
export function parseKeeperChatParams(params: unknown): { ok: true; value: KeeperChatParams } | { ok: false; message: string } {
  if (!isRecord(params)) return { ok: false, message: "chat needs a model and messages." };
  for (const key of Object.keys(params)) {
    if (!CHAT_FIELDS.has(key)) return { ok: false, message: `chat does not accept the field '${key}'.` };
  }
  const { model, messages, maxTokens, temperature, ttl, excludeThinkingBlocks } = params;
  if (typeof model !== "string" || model.length === 0 || model.length > 2048) return { ok: false, message: "chat needs a model." };
  if (!Array.isArray(messages) || messages.length === 0 || messages.length > MAX_MESSAGES) {
    return { ok: false, message: `chat needs 1 to ${MAX_MESSAGES} messages.` };
  }
  let bytes = 0;
  const parsed: KeeperChatParams["messages"] = [];
  for (const message of messages) {
    if (!isRecord(message) || Object.keys(message).some((key) => key !== "role" && key !== "content" && key !== "reasoning_content")) {
      return { ok: false, message: "A chat message accepts role, content and optional assistant reasoning_content." };
    }
    if (typeof message.role !== "string" || !ROLES.has(message.role)) return { ok: false, message: "A chat message's role is system, user or assistant." };
    if (typeof message.content !== "string") return { ok: false, message: "A chat message's content is text." };
    const reasoning = message.reasoning_content;
    if (reasoning !== undefined && (message.role !== "assistant" || typeof reasoning !== "string")) {
      return { ok: false, message: "Only assistant messages accept reasoning_content as text." };
    }
    bytes += Buffer.byteLength(message.content, "utf8") + Buffer.byteLength(reasoning ?? "", "utf8");
    parsed.push({ role: message.role as "system" | "user" | "assistant", content: message.content,
      ...(reasoning !== undefined ? { reasoning_content: reasoning } : {}) });
  }
  if (bytes > MAX_CONTENT_BYTES) return { ok: false, message: "The chat messages exceed 1 MiB." };
  if (maxTokens !== undefined && !wholeNumber(maxTokens, 1, 32_768)) return { ok: false, message: "maxTokens must be from 1 to 32768." };
  if (temperature !== undefined && (typeof temperature !== "number" || !Number.isFinite(temperature) || temperature < 0 || temperature > 2)) {
    return { ok: false, message: "temperature must be from 0 to 2." };
  }
  if (excludeThinkingBlocks !== undefined && typeof excludeThinkingBlocks !== "boolean") {
    return { ok: false, message: "excludeThinkingBlocks must be a boolean." };
  }
  if (ttl !== undefined && !wholeNumber(ttl, 0, 86_400)) return { ok: false, message: "ttl must be from 0 to 86400 seconds." };
  return {
    ok: true,
    value: {
      model,
      messages: parsed,
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      ...(temperature !== undefined ? { temperature } : {}),
      ...(excludeThinkingBlocks !== undefined ? { excludeThinkingBlocks } : {}),
      ...(ttl !== undefined ? { ttl } : {}),
    },
  };
}

/** The OpenAI-shaped body the keeper sends to its engine. Pure. */
export function keeperChatBody(params: KeeperChatParams): Record<string, unknown> {
  return {
    model: params.model,
    messages: params.messages,
    stream: true,
    stream_options: { include_usage: true },
    ...(params.maxTokens !== undefined ? { max_tokens: params.maxTokens } : {}),
    ...(params.temperature !== undefined ? { temperature: params.temperature } : {}),
    ...(params.excludeThinkingBlocks !== undefined ? { exclude_thinking_blocks: params.excludeThinkingBlocks } : {}),
    ...(params.ttl !== undefined ? { ttl: params.ttl } : {}),
  };
}

export class KeeperChatError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = "KeeperChatError";
  }
}

function errorMessage(body: string, status: number): string {
  try {
    const parsed = JSON.parse(body) as unknown;
    if (isRecord(parsed) && isRecord(parsed.error) && typeof parsed.error.message === "string") return parsed.error.message;
  } catch {
    // Not JSON.
  }
  return `The engine answered HTTP ${status}.`;
}

/** Streams one chat from the engine on 127.0.0.1:`port`. Aborting `signal` ends the HTTP request. */
export function runKeeperChat(options: {
  port: number;
  token: string;
  params: KeeperChatParams;
  onEvent: (event: KeeperChatEvent) => void;
  signal: AbortSignal;
}): Promise<KeeperChatResult> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(keeperChatBody(options.params));
    const request = httpRequest(
      {
        host: "127.0.0.1",
        port: options.port,
        path: "/v1/chat/completions",
        method: "POST",
        headers: {
          authorization: `Bearer ${options.token}`,
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
        },
        signal: options.signal,
      },
      (response) => {
        response.setEncoding("utf8");
        const status = response.statusCode ?? 0;
        if (status !== 200) {
          let text = "";
          response.on("data", (chunk: string) => {
            if (text.length < 64 * 1024) text += chunk;
          });
          response.on("end", () => reject(new KeeperChatError(errorMessage(text, status), `http_${status}`)));
          return;
        }
        let buffer = "";
        let text = "";
        let reasoning = "";
        let finishReason: string | null = null;
        const usage: KeeperChatUsage = {};
        const handle = (data: string) => {
          if (data === "[DONE]") return;
          let chunk: unknown;
          try {
            chunk = JSON.parse(data);
          } catch {
            return;
          }
          if (!isRecord(chunk)) return;
          if (isRecord(chunk.error)) {
            reject(new KeeperChatError(typeof chunk.error.message === "string" ? chunk.error.message : "The engine failed.", "engine"));
            return;
          }
          const choice = Array.isArray(chunk.choices) && isRecord(chunk.choices[0]) ? chunk.choices[0] : undefined;
          const delta = choice && isRecord(choice.delta) ? choice.delta : undefined;
          if (delta && typeof delta.content === "string" && delta.content) {
            text += delta.content;
            options.onEvent({ event: "delta", text: delta.content });
          }
          if (delta && typeof delta.reasoning_content === "string" && delta.reasoning_content) {
            reasoning += delta.reasoning_content;
            options.onEvent({ event: "reasoning", text: delta.reasoning_content });
          }
          if (choice && typeof choice.finish_reason === "string") finishReason = choice.finish_reason;
          if (isRecord(chunk.usage)) {
            const raw = chunk.usage;
            if (typeof raw.prompt_tokens === "number") usage.promptTokens = raw.prompt_tokens;
            if (typeof raw.completion_tokens === "number") usage.completionTokens = raw.completion_tokens;
            const details = isRecord(raw.prompt_tokens_details) ? raw.prompt_tokens_details : undefined;
            if (details && typeof details.cached_tokens === "number") usage.cachedPromptTokens = details.cached_tokens;
          }
        };
        response.on("data", (chunk: string) => {
          buffer += chunk;
          let boundary = buffer.indexOf("\n");
          while (boundary >= 0) {
            const line = buffer.slice(0, boundary).trim();
            buffer = buffer.slice(boundary + 1);
            if (line.startsWith("data:")) handle(line.slice(5).trim());
            boundary = buffer.indexOf("\n");
          }
        });
        response.on("end", () => resolve({ text, ...(reasoning ? { reasoning } : {}), finishReason, usage }));
        response.on("error", (error) => reject(new KeeperChatError(error.message, "stream")));
      },
    );
    request.on("error", (error) => {
      reject(options.signal.aborted ? new KeeperChatError("The chat was cancelled.", "cancelled") : new KeeperChatError(error.message, "unreachable"));
    });
    request.end(body);
  });
}

/** A writable control connection, as far as the relay needs it. */
interface ChatSocket {
  readonly destroyed: boolean;
  write(line: string): unknown;
}

/**
 * Relays `chat` requests of control connections to the engine. `isRunning` refuses chats once the
 * engine has ended; `onActivity` restarts the keeper's idle timer at the start and end of each chat.
 */
export function createKeeperChatRelay(options: { port: number; token: string; isRunning: () => boolean; onActivity: () => void }) {
  const aborts = new Map<ChatSocket, Set<AbortController>>();
  return {
    relay(socket: ChatSocket, id: string, params: unknown): void {
      const write = (message: Record<string, unknown>) => {
        if (!socket.destroyed) socket.write(`${JSON.stringify({ ...message, id })}\n`);
      };
      const parsed = parseKeeperChatParams(params);
      if (!parsed.ok) {
        write({ type: "response", ok: false, error: { code: "invalid_input", message: parsed.message } });
        return;
      }
      if (!options.isRunning()) {
        write({ type: "response", ok: false, error: { code: "closed", message: "The engine has ended." } });
        return;
      }
      options.onActivity();
      const abort = new AbortController();
      const set = aborts.get(socket) ?? new Set<AbortController>();
      set.add(abort);
      aborts.set(socket, set);
      void runKeeperChat({
        port: options.port,
        token: options.token,
        params: parsed.value,
        signal: abort.signal,
        onEvent: (event) => {
          // A chat that is still producing text keeps the daemon alive past its idle limit.
          options.onActivity();
          write({ type: "event", event: event.event, text: event.text });
        },
      })
        .then((result) => write({ type: "response", ok: true, result }))
        .catch((error: unknown) => {
          const code = error instanceof KeeperChatError ? error.code : "failed";
          write({ type: "response", ok: false, error: { code, message: error instanceof Error ? error.message : String(error) } });
        })
        .finally(() => {
          set.delete(abort);
          options.onActivity();
        });
    },
    /** A control connection that goes away cancels its chats (the engine sees the hang-up). */
    cancel(socket: ChatSocket): void {
      for (const abort of aborts.get(socket) ?? []) abort.abort();
      aborts.delete(socket);
    },
  };
}
