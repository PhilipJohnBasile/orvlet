// Telegram Bot API connector (specs/messaging-channels.md, "Connectors"): long polling with
// getUpdates, plain-text sendMessage and editMessageText. The token is part of every request path,
// so no URL is ever logged or put in an error. Electron-free.
import {
  abortPromise,
  ChannelConnectorError,
  clampRetryAfterMs,
  oneLineLabel,
  redactSecrets,
  requestJson,
  type ChannelConnection,
  type ChannelConnectionEnd,
  type ChannelConnector,
  type ChannelConnectorOptions,
  type InboundChatMessage,
  type OutboundRef,
} from "./channelConnector.js";

const DEFAULT_API_BASE_URL = "https://api.telegram.org";

interface TelegramAnswer {
  ok?: boolean;
  result?: unknown;
  error_code?: number;
  description?: string;
  parameters?: { retry_after?: number };
}

interface TelegramUpdate {
  update_id?: number;
  message?: {
    message_id?: number;
    date?: number;
    text?: string;
    chat?: { id?: number | string; type?: string };
    from?: { id?: number | string; is_bot?: boolean; first_name?: string; last_name?: string; username?: string };
  };
}

export interface TelegramConnectorOptions extends ChannelConnectorOptions {
  botToken: string;
  /** Long-poll timeout in seconds (25 in the app; tests use less). */
  pollTimeoutSeconds?: number;
}

export class TelegramConnector implements ChannelConnector {
  readonly platform = "telegram" as const;
  readonly maxTextLength = 4_096;
  readonly editIntervalMs = 1_000;
  private readonly base: string;
  private readonly fetchImpl: typeof fetch;
  private readonly pollTimeoutSeconds: number;
  private offset: number | undefined;

  constructor(private readonly options: TelegramConnectorOptions) {
    this.base = (options.apiBaseUrl ?? DEFAULT_API_BASE_URL).replace(/\/+$/u, "");
    this.fetchImpl = options.fetch ?? fetch;
    this.pollTimeoutSeconds = options.pollTimeoutSeconds ?? 25;
  }

  private redact(text: string): string {
    return redactSecrets(text, [this.options.botToken]);
  }

  private async call(method: string, body: unknown, signal: AbortSignal | undefined, timeoutMs?: number): Promise<unknown> {
    const response = await requestJson(
      this.fetchImpl,
      `${this.base}/bot${this.options.botToken}/${method}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body ?? {}),
        ...(timeoutMs ? { timeoutMs } : {}),
      },
      signal,
    );
    const answer = (response.body ?? {}) as TelegramAnswer;
    if (response.status === 401 || response.status === 404) {
      throw new ChannelConnectorError("auth", "The platform rejected the token.");
    }
    if (response.status === 429 || answer.error_code === 429) {
      const seconds = answer.parameters?.retry_after;
      const requestedMs =
        typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0 && Number.isFinite(seconds * 1_000)
          ? seconds * 1_000
          : undefined;
      // Connection retries must see the full server delay so the supervisor can stop rather than
      // shorten a request over its 60 s automatic-retry limit. Outgoing chat operations retain the
      // existing 60 s outbox cap.
      const retryAfterMs =
        method === "getMe" || method === "getUpdates"
          ? requestedMs
          : clampRetryAfterMs(requestedMs);
      throw new ChannelConnectorError(
        "rateLimited",
        "The platform asked Orvlet to slow down.",
        retryAfterMs ?? 1_000,
      );
    }
    if (answer.ok !== true) {
      const description = typeof answer.description === "string" ? oneLineLabel(answer.description, 200) : "";
      throw new ChannelConnectorError(
        "transient",
        this.redact(description ? `Telegram answered: ${description}` : `Telegram answered with status ${response.status}.`),
      );
    }
    return answer.result;
  }

  async connect(onMessage: (message: InboundChatMessage) => void, signal: AbortSignal): Promise<ChannelConnection> {
    const me = (await this.call("getMe", {}, signal)) as { id?: number | string; username?: string; first_name?: string };
    if (me?.id === undefined) throw new ChannelConnectorError("transient", "Telegram sent no bot identity.");
    const identity = { botId: String(me.id), botName: me.username ? `@${me.username}` : (me.first_name ?? "bot") };
    const controller = new AbortController();
    const stop = AbortSignal.any([signal, controller.signal]);
    let planned = false;
    const closed = this.pollLoop(onMessage, stop).then(
      (): ChannelConnectionEnd => ({ planned: true }),
      (error: unknown): ChannelConnectionEnd =>
        planned || stop.aborted
          ? { planned: true }
          : {
              planned: false,
              error:
                error instanceof ChannelConnectorError
                  ? error
                  : new ChannelConnectorError("transient", "The connection to Telegram ended."),
            },
    );
    return {
      identity,
      closed,
      close: () => {
        planned = true;
        controller.abort();
      },
    };
  }

  private async pollLoop(onMessage: (message: InboundChatMessage) => void, signal: AbortSignal): Promise<void> {
    const stopped = abortPromise(signal);
    while (!signal.aborted) {
      const poll = this.call(
        "getUpdates",
        {
          ...(this.offset !== undefined ? { offset: this.offset } : {}),
          timeout: this.pollTimeoutSeconds,
          allowed_updates: ["message"],
        },
        signal,
        (this.pollTimeoutSeconds + 10) * 1_000,
      );
      const updates = await Promise.race([poll, stopped.then(() => null)]);
      if (signal.aborted) {
        poll.catch(() => undefined);
        return;
      }
      if (!Array.isArray(updates)) continue;
      for (const update of updates as TelegramUpdate[]) {
        if (typeof update.update_id === "number") this.offset = Math.max(this.offset ?? 0, update.update_id + 1);
        const message = toInbound(update);
        if (message) onMessage(message);
      }
    }
  }

  async send(chatId: string, text: string, signal?: AbortSignal): Promise<OutboundRef> {
    const result = (await this.call("sendMessage", { chat_id: chatId, text }, signal)) as { message_id?: number };
    if (typeof result?.message_id !== "number") throw new ChannelConnectorError("transient", "Telegram sent no message id.");
    return { chatId, messageId: String(result.message_id) };
  }

  async edit(ref: OutboundRef, text: string, signal?: AbortSignal): Promise<void> {
    try {
      await this.call("editMessageText", { chat_id: ref.chatId, message_id: Number(ref.messageId), text }, signal);
    } catch (error) {
      // An edit to the same text is not a failure.
      if (error instanceof ChannelConnectorError && /not modified/iu.test(error.message)) return;
      throw error;
    }
  }
}

function toInbound(update: TelegramUpdate): InboundChatMessage | null {
  const message = update.message;
  if (!message || typeof message.text !== "string" || !message.from || message.from.is_bot) return null;
  if (message.from.id === undefined || message.chat?.id === undefined) return null;
  const name = [message.from.first_name, message.from.last_name].filter(Boolean).join(" ");
  const label = message.from.username ? `@${message.from.username}` : name || String(message.from.id);
  return {
    chatId: String(message.chat.id),
    senderId: String(message.from.id),
    senderLabel: oneLineLabel(label),
    text: message.text,
    sentAt: typeof message.date === "number" ? message.date * 1_000 : 0,
    direct: message.chat.type === "private",
  };
}
