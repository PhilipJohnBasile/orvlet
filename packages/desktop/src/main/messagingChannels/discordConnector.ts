// Discord Gateway v10 connector (specs/messaging-channels.md, "Connectors"): Hello → Identify
// (direct messages only) or Resume → Ready, heartbeats with ACK checks, MESSAGE_CREATE without a
// guild as inbound; REST create and edit with mentions disabled. Electron-free.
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

const DEFAULT_API_BASE_URL = "https://discord.com/api/v10";
const READY_TIMEOUT_MS = 20_000;
/** GUILD-less messages only: DIRECT_MESSAGES. */
const INTENTS = 1 << 12;
/** Close codes that no reconnect can fix: authentication failed, invalid shard, sharding required, invalid API version, invalid or disallowed intents. */
const FATAL_CLOSE_CODES = new Set([4004, 4010, 4011, 4012, 4013, 4014]);

interface GatewayPayload {
  op?: number;
  d?: unknown;
  s?: number | null;
  t?: string | null;
}

interface DiscordMessage {
  id?: string;
  channel_id?: string;
  guild_id?: string;
  content?: string;
  timestamp?: string;
  author?: { id?: string; username?: string; global_name?: string | null; bot?: boolean };
}

export interface DiscordConnectorOptions extends ChannelConnectorOptions {
  botToken: string;
}

export class DiscordConnector implements ChannelConnector {
  readonly platform = "discord" as const;
  readonly maxTextLength = 2_000;
  readonly editIntervalMs = 1_000;
  private readonly base: string;
  private readonly fetchImpl: typeof fetch;
  private readonly WebSocketImpl: typeof WebSocket;
  /** Kept across connections so the next one can resume. */
  private session: { id: string; resumeUrl: string; seq: number | null; botId: string; botName: string } | null = null;

  constructor(private readonly options: DiscordConnectorOptions) {
    this.base = (options.apiBaseUrl ?? DEFAULT_API_BASE_URL).replace(/\/+$/u, "");
    this.fetchImpl = options.fetch ?? fetch;
    this.WebSocketImpl = options.WebSocket ?? WebSocket;
  }

  private redact(text: string): string {
    return redactSecrets(text, [this.options.botToken]);
  }

  private async rest(method: string, path: string, body: unknown, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const response = await requestJson(
      this.fetchImpl,
      `${this.base}${path}`,
      {
        method,
        headers: {
          authorization: `Bot ${this.options.botToken}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      signal,
    );
    const answer = (response.body ?? {}) as Record<string, unknown>;
    if (response.status === 429) {
      const seconds = typeof answer.retry_after === "number" ? answer.retry_after : Number(response.headers.get("retry-after"));
      throw new ChannelConnectorError(
        "rateLimited",
        "The platform asked Orvlet to slow down.",
        clampRetryAfterMs(Number.isFinite(seconds) ? seconds * 1_000 : undefined) ?? 1_000,
      );
    }
    if (response.status === 401 || response.status === 403) {
      throw new ChannelConnectorError("auth", "The platform rejected the token.");
    }
    if (response.status < 200 || response.status >= 300) {
      const message = typeof answer.message === "string" ? oneLineLabel(answer.message, 120) : `status ${response.status}`;
      throw new ChannelConnectorError("transient", this.redact(`Discord answered: ${message}`));
    }
    return answer;
  }

  async connect(onMessage: (message: InboundChatMessage) => void, signal: AbortSignal): Promise<ChannelConnection> {
    const allowLoopback = this.options.allowLoopbackGateway === true;
    const resuming = this.session;
    const gatewayBase = resuming
      ? checkGatewayUrl(resuming.resumeUrl, allowLoopback)
      : checkGatewayUrl((await this.rest("GET", "/gateway/bot", undefined, signal)).url, allowLoopback);
    const url = new URL(gatewayBase);
    url.searchParams.set("v", "10");
    url.searchParams.set("encoding", "json");
    const socket = new this.WebSocketImpl(url.toString());

    let planned = false;
    let ended = false;
    let heartbeat: ReturnType<typeof setInterval> | null = null;
    let acked = true;
    // The last sequence number seen before READY stored the session.
    let pendingSeq: number | null = resuming?.seq ?? null;
    let settleClosed!: (end: ChannelConnectionEnd) => void;
    const closed = new Promise<ChannelConnectionEnd>((resolve) => {
      settleClosed = resolve;
    });
    const send = (payload: GatewayPayload) => {
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(payload));
    };
    const end = (value: ChannelConnectionEnd) => {
      if (ended) return;
      ended = true;
      if (heartbeat) clearInterval(heartbeat);
      signal.removeEventListener("abort", onAbort);
      try {
        socket.close(planned ? 1000 : 4000);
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

    const identity = await new Promise<{ botId: string; botName: string }>((resolve, reject) => {
      let ready = false;
      let current = resuming ? { botId: resuming.botId, botName: resuming.botName } : null;
      const timer = setTimeout(() => {
        const error = new ChannelConnectorError("transient", "Discord did not open the connection.");
        end({ planned: false, error });
        reject(error);
      }, READY_TIMEOUT_MS);
      const becomeReady = (value: { botId: string; botName: string }) => {
        if (ready) return;
        ready = true;
        clearTimeout(timer);
        resolve(value);
      };
      socket.addEventListener("message", (event) => {
        const payload = parsePayload(event.data);
        if (!payload) return;
        if (typeof payload.s === "number" && this.session) this.session.seq = payload.s;
        if (typeof payload.s === "number" && !this.session) pendingSeq = payload.s;
        switch (payload.op) {
          case 10: {
            const interval = Number((payload.d as { heartbeat_interval?: number } | undefined)?.heartbeat_interval);
            const every = Number.isFinite(interval) && interval > 0 ? interval : 41_250;
            heartbeat = setInterval(() => {
              if (!acked) {
                end({ planned: false, error: new ChannelConnectorError("transient", "Discord stopped answering heartbeats.") });
                return;
              }
              acked = false;
              send({ op: 1, d: this.session?.seq ?? pendingSeq });
            }, every);
            if (resuming) {
              send({ op: 6, d: { token: this.options.botToken, session_id: resuming.id, seq: resuming.seq } });
            } else {
              send({
                op: 2,
                d: {
                  token: this.options.botToken,
                  intents: INTENTS,
                  properties: { os: "macos", browser: "orvlet", device: "orvlet" },
                },
              });
            }
            return;
          }
          case 11:
            acked = true;
            return;
          case 1:
            send({ op: 1, d: this.session?.seq ?? pendingSeq });
            return;
          case 7:
            planned = true;
            end({ planned: true });
            return;
          case 9: {
            // Invalid session: resumable only when d is true.
            if (payload.d !== true) this.session = null;
            planned = true;
            end({ planned: true });
            if (!ready) reject(new ChannelConnectorError("transient", "Discord asked Orvlet to connect again."));
            return;
          }
          case 0:
            break;
          default:
            return;
        }
        if (payload.t === "READY") {
          const data = (payload.d ?? {}) as { session_id?: string; resume_gateway_url?: string; user?: { id?: string; username?: string } };
          current = { botId: data.user?.id ?? "", botName: data.user?.username ? `@${data.user.username}` : "Discord bot" };
          if (data.session_id && data.resume_gateway_url) {
            this.session = { id: data.session_id, resumeUrl: data.resume_gateway_url, seq: payload.s ?? pendingSeq, ...current };
          }
          becomeReady(current);
        } else if (payload.t === "RESUMED") {
          becomeReady(current ?? { botId: "", botName: "Discord bot" });
        } else if (payload.t === "MESSAGE_CREATE") {
          const message = toInbound(payload.d as DiscordMessage, current?.botId ?? "");
          if (message) onMessage(message);
        }
      });
      socket.addEventListener("close", (event) => {
        clearTimeout(timer);
        const fatal = FATAL_CLOSE_CODES.has(event.code);
        if (fatal) this.session = null;
        const error = fatal
          ? new ChannelConnectorError("auth", event.code === 4004 ? "The platform rejected the token." : "Discord refused the connection settings.")
          : new ChannelConnectorError("transient", "The connection to Discord closed.");
        if (!ready) reject(error);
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
    const answer = await this.rest(
      "POST",
      `/channels/${encodeURIComponent(chatId)}/messages`,
      { content: text, allowed_mentions: { parse: [] } },
      signal,
    );
    if (typeof answer.id !== "string") throw new ChannelConnectorError("transient", "Discord sent no message id.");
    return { chatId, messageId: answer.id };
  }

  async edit(ref: OutboundRef, text: string, signal?: AbortSignal): Promise<void> {
    await this.rest(
      "PATCH",
      `/channels/${encodeURIComponent(ref.chatId)}/messages/${encodeURIComponent(ref.messageId)}`,
      { content: text, allowed_mentions: { parse: [] } },
      signal,
    );
  }
}

function parsePayload(data: unknown): GatewayPayload | null {
  if (typeof data !== "string") return null;
  try {
    const value = JSON.parse(data) as unknown;
    return value && typeof value === "object" ? (value as GatewayPayload) : null;
  } catch {
    return null;
  }
}

function toInbound(message: DiscordMessage | undefined, botId: string): InboundChatMessage | null {
  if (!message || typeof message.content !== "string" || typeof message.channel_id !== "string") return null;
  const author = message.author;
  if (!author?.id || author.bot || author.id === botId) return null;
  const sentAt = message.timestamp ? Date.parse(message.timestamp) : Number.NaN;
  return {
    chatId: message.channel_id,
    senderId: author.id,
    senderLabel: oneLineLabel(author.global_name || author.username || author.id),
    text: message.content,
    sentAt: Number.isFinite(sentAt) ? sentAt : 0,
    direct: !message.guild_id,
  };
}
