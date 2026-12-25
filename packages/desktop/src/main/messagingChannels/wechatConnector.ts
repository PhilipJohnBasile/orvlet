// WeChat iLink connector (specs/messaging-channels.md, "WeChat and Feishu", row 1620): long-polls
// getupdates with the bot token from the QR login and sends plain messages with the context token
// of the sender's latest message. WeChat cannot edit a sent message, so the connector reports
// `supportsEdit: false` and the reply stream sends each answer once. Outbound HTTPS only; the token
// is never logged or put in a URL or an error. Electron-free.
import { randomInt } from "node:crypto";
import { createWechatIlinkClient, type WechatIlinkClient } from "@orvlet/services/bot-channel";
import { normalizeWechatMessage, WECHAT_ILINK_BASE_URL } from "@orvlet/shared/bot-channel-wechat";
import {
  ChannelConnectorError,
  isLoopbackHost,
  redactSecrets,
  type ChannelConnection,
  type ChannelConnectionEnd,
  type ChannelConnector,
  type ChannelConnectorOptions,
  type InboundChatMessage,
  type OutboundRef,
} from "./channelConnector.js";

/** The channel version the published client sends in `base_info` (iLink-App-ClientVersion). */
export const WECHAT_CHANNEL_VERSION = "1.0.0";
const SESSION_EXPIRED_MESSAGE = "The WeChat login expired. Log in with WeChat again.";
const MAX_CONTEXT_TOKENS = 200;
const MAX_CONSECUTIVE_FAILURES = 3;

export interface WechatConnectorOptions extends ChannelConnectorOptions {
  botToken: string;
  /** The message host the confirmed login returned (already checked by `acceptWechatBaseUrl`). */
  baseUrl?: string;
  /** The bot id the confirmed login returned. */
  accountId?: string;
  /** Long-poll timeout in ms (35 s in the app; tests use less). */
  longPollTimeoutMs?: number;
  randomUint32?: () => number;
  /** The saved getupdates cursor to start from (row 1620); empty or absent starts fresh. */
  cursor?: string;
  /**
   * Saves the cursor of an answer that delivered messages, awaited before they are handled, so a
   * restart never replays them (row 1620). A failed save is ignored; the cursor still advances.
   */
  onCursor?: (cursor: string) => Promise<void>;
}

/**
 * The message host from a confirmed login is used only when it is `https:` on `*.weixin.qq.com`
 * (or loopback `http:` under the test override); otherwise the fixed host is used.
 */
export function acceptWechatBaseUrl(value: string | undefined, allowLoopback: boolean): string | undefined {
  if (!value) return undefined;
  let url: URL;
  try {
    url = new URL(value.includes("://") ? value : `https://${value}`);
  } catch {
    return undefined;
  }
  if (url.username || url.password) return undefined;
  if (url.protocol === "https:" && (url.hostname === "weixin.qq.com" || url.hostname.endsWith(".weixin.qq.com"))) {
    return url.origin;
  }
  if (allowLoopback && url.protocol === "http:" && isLoopbackHost(url.hostname)) return `${url.origin}${url.pathname.replace(/\/+$/u, "")}`;
  return undefined;
}

/** Whether a login redirect may be followed (the same host rule). */
export function acceptWechatRedirectHost(host: string, allowLoopback: boolean): boolean {
  return acceptWechatBaseUrl(host, allowLoopback) !== undefined;
}

export class WechatConnector implements ChannelConnector {
  readonly platform = "wechat" as const;
  /** The iLink client splits longer text into 4,000-character messages. */
  readonly maxTextLength = 16_000;
  readonly editIntervalMs = 1_000;
  readonly supportsEdit = false;
  private readonly client: WechatIlinkClient;
  /** The latest message's context token per sender, echoed on every reply (memory only). */
  private readonly contextTokens = new Map<string, string>();
  /** The getupdates cursor; saved through `onCursor` when an answer delivered messages. */
  private cursor: string;

  constructor(private readonly options: WechatConnectorOptions) {
    this.cursor = options.cursor ?? "";
    const random = options.randomUint32 ?? (() => randomInt(0, 0x1_0000_0000));
    const fetchImpl = options.fetch ?? fetch;
    this.client = createWechatIlinkClient({
      fetch: (input, init) => fetchImpl(input, init),
      baseUrl: options.baseUrl ?? options.apiBaseUrl ?? WECHAT_ILINK_BASE_URL,
      channelVersion: WECHAT_CHANNEL_VERSION,
      randomUint32: random,
      token: options.botToken,
      ...(options.longPollTimeoutMs ? { longPollTimeoutMs: options.longPollTimeoutMs } : {}),
    });
  }

  private redact(text: string): string {
    return redactSecrets(text, [this.options.botToken]);
  }

  private failure(error: unknown): ChannelConnectorError {
    if (error instanceof ChannelConnectorError) return error;
    const code = (error as { code?: unknown } | null)?.code;
    if (code === "session-expired") return new ChannelConnectorError("auth", SESSION_EXPIRED_MESSAGE);
    const message = error instanceof Error && error.name === "BotChannelTransportError" ? error.message : "WeChat could not be reached.";
    return new ChannelConnectorError("transient", this.redact(message));
  }

  async connect(onMessage: (message: InboundChatMessage) => void, signal: AbortSignal): Promise<ChannelConnection> {
    // iLink has no identity call and getupdates long-polls for up to 35 s, so the channel reports
    // itself connected at once; an expired session ends the connection as a rejected token.
    if (signal.aborted) throw new ChannelConnectorError("transient", "The request was cancelled.");
    const controller = new AbortController();
    const stop = AbortSignal.any([signal, controller.signal]);
    let planned = false;
    const closed = this.loop(stop, onMessage).then(
      (): ChannelConnectionEnd => ({ planned: true }),
      (error: unknown): ChannelConnectionEnd => (planned || stop.aborted ? { planned: true } : { planned: false, error: this.failure(error) }),
    );
    return {
      identity: { botId: this.options.accountId ?? "wechat-bot", botName: "WeChat bot" },
      closed,
      close: () => {
        planned = true;
        controller.abort();
      },
    };
  }

  private async poll(signal: AbortSignal): Promise<unknown[]> {
    let batch;
    try {
      batch = await this.client.getUpdates(this.cursor, signal);
    } catch (error) {
      if (signal.aborted) throw new ChannelConnectorError("transient", "The request was cancelled.");
      throw this.failure(error);
    }
    if (batch.sessionExpired) throw new ChannelConnectorError("auth", SESSION_EXPIRED_MESSAGE);
    if (batch.messages.length > 0 && batch.cursor && batch.cursor !== this.cursor && this.options.onCursor) {
      await this.options.onCursor(batch.cursor).catch(() => undefined);
    }
    this.cursor = batch.cursor;
    return batch.messages;
  }

  private async loop(signal: AbortSignal, onMessage: (message: InboundChatMessage) => void): Promise<void> {
    let failures = 0;
    while (!signal.aborted) {
      let messages: unknown[];
      try {
        messages = await this.poll(signal);
        failures = 0;
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof ChannelConnectorError && error.kind === "auth") throw error;
        failures += 1;
        // A few failed polls in a row end the connection; the supervisor's backoff decides the next attempt.
        if (failures >= MAX_CONSECUTIVE_FAILURES) throw error;
        continue;
      }
      for (const raw of messages) {
        const message = this.toInbound(raw);
        if (message) onMessage(message);
      }
    }
  }

  private toInbound(raw: unknown): InboundChatMessage | null {
    const normalized = normalizeWechatMessage(raw);
    if (!normalized.ok) return null;
    const inbound = normalized.inbound;
    if (normalized.contextToken && inbound.conversationKind === "direct") {
      this.contextTokens.delete(inbound.senderId);
      this.contextTokens.set(inbound.senderId, normalized.contextToken);
      while (this.contextTokens.size > MAX_CONTEXT_TOKENS) this.contextTokens.delete(this.contextTokens.keys().next().value as string);
    }
    return {
      chatId: inbound.conversationId,
      senderId: inbound.senderId,
      // iLink sends no display name.
      senderLabel: "WeChat user",
      text: inbound.text,
      sentAt: inbound.sentAt,
      direct: inbound.conversationKind === "direct",
      messageId: inbound.messageId,
    };
  }

  async send(chatId: string, text: string): Promise<OutboundRef> {
    const contextToken = this.contextTokens.get(chatId);
    let ids: string[];
    try {
      ids = await this.client.sendText({ toUserId: chatId, text, ...(contextToken ? { contextToken } : {}) });
    } catch (error) {
      throw this.failure(error);
    }
    return { chatId, messageId: ids.at(-1) ?? "" };
  }

  edit(): Promise<void> {
    return Promise.reject(new ChannelConnectorError("transient", "WeChat cannot edit a sent message."));
  }
}
