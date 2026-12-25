// Slack Socket Mode connector (specs/messaging-channels.md, "Connectors"): auth.test with the bot
// token, apps.connections.open with the app-level token, then the WebSocket it returns. Every
// envelope is acknowledged; only direct-message events are inbound. Electron-free.
import {
  ChannelConnectorError,
  checkGatewayUrl,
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

const DEFAULT_API_BASE_URL = "https://slack.com/api";
const HELLO_TIMEOUT_MS = 15_000;
const AUTH_ERRORS = new Set(["invalid_auth", "not_authed", "token_revoked", "account_inactive", "token_expired"]);

export interface SlackConnectorOptions extends ChannelConnectorOptions {
  botToken: string;
  appToken: string;
}

interface SlackEnvelope {
  envelope_id?: string;
  type?: string;
  payload?: {
    event?: {
      type?: string;
      subtype?: string;
      bot_id?: string;
      user?: string;
      text?: string;
      channel?: string;
      channel_type?: string;
      ts?: string;
    };
  };
}

/** Slack reads `&`, `<` and `>` as markup (mentions, links); plain text escapes them. */
export function escapeSlackText(text: string): string {
  return text.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");
}

export class SlackConnector implements ChannelConnector {
  readonly platform = "slack" as const;
  readonly maxTextLength = 3_900;
  readonly editIntervalMs = 1_100;
  private readonly base: string;
  private readonly fetchImpl: typeof fetch;
  private readonly WebSocketImpl: typeof WebSocket;

  constructor(private readonly options: SlackConnectorOptions) {
    this.base = (options.apiBaseUrl ?? DEFAULT_API_BASE_URL).replace(/\/+$/u, "");
    this.fetchImpl = options.fetch ?? fetch;
    this.WebSocketImpl = options.WebSocket ?? WebSocket;
  }

  private redact(text: string): string {
    return redactSecrets(text, [this.options.botToken, this.options.appToken]);
  }

  private async call(method: string, token: string, body: unknown, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const response = await requestJson(
      this.fetchImpl,
      `${this.base}/${method}`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify(body ?? {}),
      },
      signal,
    );
    if (response.status === 429) {
      const seconds = Number(response.headers.get("retry-after"));
      throw new ChannelConnectorError(
        "rateLimited",
        "The platform asked Orvlet to slow down.",
        clampRetryAfterMs(Number.isFinite(seconds) ? seconds * 1_000 : undefined) ?? 1_000,
      );
    }
    if (response.status === 401 || response.status === 403) {
      throw new ChannelConnectorError("auth", "The platform rejected the token.");
    }
    const answer = (response.body ?? {}) as Record<string, unknown>;
    if (answer.ok !== true) {
      const code = typeof answer.error === "string" ? answer.error : `status ${response.status}`;
      if (AUTH_ERRORS.has(code)) throw new ChannelConnectorError("auth", "The platform rejected the token.");
      throw new ChannelConnectorError("transient", this.redact(`Slack answered: ${oneLineLabel(code, 120)}`));
    }
    return answer;
  }

  async connect(onMessage: (message: InboundChatMessage) => void, signal: AbortSignal): Promise<ChannelConnection> {
    const auth = await this.call("auth.test", this.options.botToken, {}, signal);
    const botUserId = typeof auth.user_id === "string" ? auth.user_id : "";
    const identity = { botId: botUserId, botName: typeof auth.user === "string" ? `@${auth.user}` : "Slack bot" };
    const opened = await this.call("apps.connections.open", this.options.appToken, {}, signal);
    const url = checkGatewayUrl(opened.url, this.options.allowLoopbackGateway === true);
    const socket = new this.WebSocketImpl(url);
    let planned = false;
    let settleClosed!: (end: ChannelConnectionEnd) => void;
    const closed = new Promise<ChannelConnectionEnd>((resolve) => {
      settleClosed = resolve;
    });
    let ended = false;
    const end = (value: ChannelConnectionEnd) => {
      if (ended) return;
      ended = true;
      signal.removeEventListener("abort", onAbort);
      try {
        socket.close();
      } catch {
        // Already closed.
      }
      settleClosed(value);
    };
    const onAbort = () => {
      planned = true;
      end({ planned: true });
    };
    signal.addEventListener("abort", onAbort, { once: true });

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        end({ planned: false, error: new ChannelConnectorError("transient", "Slack did not open the connection.") });
        reject(new ChannelConnectorError("transient", "Slack did not open the connection."));
      }, HELLO_TIMEOUT_MS);
      let hello = false;
      socket.addEventListener("message", (event) => {
        const envelope = parseEnvelope(event.data);
        if (!envelope) return;
        if (envelope.envelope_id) socket.send(JSON.stringify({ envelope_id: envelope.envelope_id }));
        if (envelope.type === "hello" && !hello) {
          hello = true;
          clearTimeout(timer);
          resolve();
          return;
        }
        if (envelope.type === "disconnect") {
          planned = true;
          end({ planned: true });
          return;
        }
        if (envelope.type === "events_api") {
          const message = toInbound(envelope, botUserId);
          if (message) onMessage(message);
        }
      });
      socket.addEventListener("close", () => {
        clearTimeout(timer);
        const error = new ChannelConnectorError("transient", "The connection to Slack closed.");
        if (!hello) reject(error);
        end(planned || signal.aborted ? { planned: true } : { planned: false, error });
      });
      socket.addEventListener("error", () => {
        // The close event follows and settles the connection.
      });
      if (signal.aborted) onAbort();
    });
    return {
      identity,
      closed,
      close: () => {
        planned = true;
        end({ planned: true });
      },
    };
  }

  async send(chatId: string, text: string, signal?: AbortSignal): Promise<OutboundRef> {
    const answer = await this.call("chat.postMessage", this.options.botToken, { channel: chatId, text: escapeSlackText(text) }, signal);
    if (typeof answer.ts !== "string") throw new ChannelConnectorError("transient", "Slack sent no message id.");
    return { chatId: typeof answer.channel === "string" ? answer.channel : chatId, messageId: answer.ts };
  }

  async edit(ref: OutboundRef, text: string, signal?: AbortSignal): Promise<void> {
    await this.call("chat.update", this.options.botToken, { channel: ref.chatId, ts: ref.messageId, text: escapeSlackText(text) }, signal);
  }
}

function parseEnvelope(data: unknown): SlackEnvelope | null {
  if (typeof data !== "string") return null;
  try {
    const value = JSON.parse(data) as unknown;
    return value && typeof value === "object" ? (value as SlackEnvelope) : null;
  } catch {
    return null;
  }
}

function toInbound(envelope: SlackEnvelope, botUserId: string): InboundChatMessage | null {
  const event = envelope.payload?.event;
  if (!event || event.type !== "message" || event.subtype || event.bot_id) return null;
  if (typeof event.user !== "string" || typeof event.channel !== "string" || typeof event.text !== "string") return null;
  if (event.user === botUserId) return null;
  const seconds = Number(event.ts);
  return {
    chatId: event.channel,
    senderId: event.user,
    senderLabel: oneLineLabel(event.user),
    text: event.text.replace(/&lt;/gu, "<").replace(/&gt;/gu, ">").replace(/&amp;/gu, "&"),
    sentAt: Number.isFinite(seconds) ? Math.round(seconds * 1_000) : 0,
    direct: event.channel_type === "im",
    // "channel" is a public and "group" a private channel; "mpim" (a group DM) is not a channel post.
    channelPost: event.channel_type === "channel" || event.channel_type === "group",
    ...(typeof event.ts === "string" ? { messageId: event.ts } : {}),
  };
}
