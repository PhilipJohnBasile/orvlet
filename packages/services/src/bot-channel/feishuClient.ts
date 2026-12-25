// Feishu/Lark bot client (specs/bot-channel.md, "Feishu protocol", row 1620): tenant token, bot
// identity, long-connection endpoint discovery, the long-connection WebSocket (pbbp2 frames, ping
// loop, event acknowledgement) and card messages (create, reply, in-place PATCH). Outbound only:
// the WebSocket is dialed by Orvlet; no port is opened. The app secret and tenant token come from
// and stay in the caller; they are never logged, put in a URL or echoed in an error.
import {
  FEISHU_FRAME_CONTROL,
  FEISHU_FRAME_DATA,
  FEISHU_OPEN_BASE_URL,
  FEISHU_PATHS,
  decodeFeishuFrame,
  encodeFeishuFrame,
  feishuAckFrame,
  feishuApiResponseSchema,
  feishuBotInfoResponseSchema,
  feishuEndpointResponseSchema,
  feishuEventEnvelopeSchema,
  feishuFrameHeader,
  feishuPingFrame,
  feishuTenantTokenResponseSchema,
  type FeishuEventEnvelope,
  type FeishuFrame,
} from "@orvlet/shared/bot-channel-feishu";
import { BotChannelTransportError, type BotFetch } from "./wechatIlinkClient.js";

export interface FeishuClientOptions {
  fetch: BotFetch;
  baseUrl?: string;
  appId: string;
  appSecret: string;
  now?: () => number;
  apiTimeoutMs?: number;
}

export interface FeishuEndpoint {
  url: string;
  serviceId: number;
  pingIntervalMs: number;
}

export interface FeishuClient {
  tenantToken(): Promise<string>;
  botOpenId(): Promise<string>;
  endpoint(): Promise<FeishuEndpoint>;
  sendCard(chatId: string, card: unknown): Promise<string>;
  replyCard(messageId: string, card: unknown, inThread: boolean): Promise<string>;
  replyText(messageId: string, text: string, inThread: boolean): Promise<string>;
  patchCard(messageId: string, card: unknown): Promise<void>;
}

async function readJson(response: Response, label: string): Promise<unknown> {
  const text = await response.text();
  if (!response.ok) throw new BotChannelTransportError(`${label} failed with HTTP ${response.status}.`, "http");
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new BotChannelTransportError(`${label} returned a response that is not JSON.`, "invalid-response");
  }
}

export function createFeishuClient(options: FeishuClientOptions): FeishuClient {
  const base = (options.baseUrl?.trim() || FEISHU_OPEN_BASE_URL).replace(/\/+$/u, "");
  const now = options.now ?? Date.now;
  const timeoutMs = options.apiTimeoutMs ?? 15_000;
  let cachedToken: { value: string; refreshAt: number } | undefined;
  let cachedBotOpenId: string | undefined;

  async function call(path: string, init: RequestInit, label: string): Promise<unknown> {
    return readJson(await options.fetch(`${base}${path}`, { ...init, signal: AbortSignal.timeout(timeoutMs) }), label);
  }

  async function tenantToken(): Promise<string> {
    if (cachedToken && cachedToken.refreshAt > now()) return cachedToken.value;
    const parsed = feishuTenantTokenResponseSchema.safeParse(
      await call(
        FEISHU_PATHS.tenantToken,
        {
          method: "POST",
          headers: { "Content-Type": "application/json; charset=utf-8" },
          body: JSON.stringify({ app_id: options.appId, app_secret: options.appSecret }),
        },
        "tenant token request",
      ),
    );
    if (!parsed.success || parsed.data.code !== 0 || !parsed.data.tenant_access_token || !parsed.data.expire) {
      throw new BotChannelTransportError(
        `Feishu refused the app credentials (code ${parsed.success ? parsed.data.code : "unknown"}).`,
        "service-error",
      );
    }
    // Refresh three minutes early, as the vendor client does.
    cachedToken = {
      value: parsed.data.tenant_access_token,
      refreshAt: now() + parsed.data.expire * 1_000 - 3 * 60_000,
    };
    return cachedToken.value;
  }

  async function authed(path: string, method: string, body: unknown, label: string): Promise<Record<string, unknown>> {
    const token = await tenantToken();
    const parsed = feishuApiResponseSchema.safeParse(
      await call(
        path,
        {
          method,
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json; charset=utf-8" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        },
        label,
      ),
    );
    if (!parsed.success) throw new BotChannelTransportError(`${label} returned an unexpected shape.`, "invalid-response");
    if (parsed.data.code !== 0) throw new BotChannelTransportError(`${label} returned code ${parsed.data.code}.`, "service-error");
    return parsed.data.data ?? {};
  }

  function messageIdOf(data: Record<string, unknown>, label: string): string {
    const id = data.message_id;
    if (typeof id !== "string" || id.length === 0) {
      throw new BotChannelTransportError(`${label} returned no message id.`, "invalid-response");
    }
    return id;
  }

  return {
    tenantToken,

    async botOpenId() {
      if (cachedBotOpenId) return cachedBotOpenId;
      const token = await tenantToken();
      const parsed = feishuBotInfoResponseSchema.safeParse(
        await call(FEISHU_PATHS.botInfo, { method: "GET", headers: { Authorization: `Bearer ${token}` } }, "bot identity request"),
      );
      if (!parsed.success || parsed.data.code !== 0 || !parsed.data.bot) {
        throw new BotChannelTransportError("Feishu did not return the bot identity.", "service-error");
      }
      cachedBotOpenId = parsed.data.bot.open_id;
      return cachedBotOpenId;
    },

    async endpoint() {
      const parsed = feishuEndpointResponseSchema.safeParse(
        await call(
          FEISHU_PATHS.wsEndpoint,
          {
            method: "POST",
            headers: { "Content-Type": "application/json", locale: "en" },
            body: JSON.stringify({ AppID: options.appId, AppSecret: options.appSecret }),
          },
          "long-connection endpoint request",
        ),
      );
      if (!parsed.success || parsed.data.code !== 0 || !parsed.data.data) {
        throw new BotChannelTransportError(
          `Feishu refused the long connection (code ${parsed.success ? parsed.data.code : "unknown"}).`,
          "service-error",
        );
      }
      const url = parsed.data.data.URL;
      let serviceId: number;
      try {
        serviceId = Number.parseInt(new URL(url).searchParams.get("service_id") ?? "", 10);
      } catch {
        throw new BotChannelTransportError("The long-connection URL is invalid.", "invalid-response");
      }
      if (!Number.isInteger(serviceId)) throw new BotChannelTransportError("The long-connection URL has no service id.", "invalid-response");
      return { url, serviceId, pingIntervalMs: parsed.data.data.ClientConfig.PingInterval * 1_000 };
    },

    async sendCard(chatId, card) {
      const data = await authed(
        `${FEISHU_PATHS.createMessage}?receive_id_type=chat_id`,
        "POST",
        { receive_id: chatId, msg_type: "interactive", content: JSON.stringify(card) },
        "message create",
      );
      return messageIdOf(data, "message create");
    },

    async replyCard(messageId, card, inThread) {
      const data = await authed(
        FEISHU_PATHS.reply(messageId),
        "POST",
        { msg_type: "interactive", content: JSON.stringify(card), reply_in_thread: inThread },
        "message reply",
      );
      return messageIdOf(data, "message reply");
    },

    async replyText(messageId, text, inThread) {
      const data = await authed(
        FEISHU_PATHS.reply(messageId),
        "POST",
        { msg_type: "text", content: JSON.stringify({ text }), reply_in_thread: inThread },
        "message reply",
      );
      return messageIdOf(data, "message reply");
    },

    async patchCard(messageId, card) {
      await authed(FEISHU_PATHS.message(messageId), "PATCH", { content: JSON.stringify(card) }, "card update");
    },
  };
}

/** The minimal WHATWG WebSocket surface the connection uses (Node's global WebSocket in Main). */
export interface BotWebSocket {
  binaryType: string;
  readonly readyState: number;
  send(data: Uint8Array): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open" | "close" | "error" | "message", listener: (event: { data?: unknown }) => void): void;
}
export type BotWebSocketFactory = (url: string) => BotWebSocket;

export type FeishuConnectionState = "connecting" | "connected" | "closed" | "failed";

export interface FeishuConnection {
  readonly state: FeishuConnectionState;
  close(): void;
  /** Resolves when the socket closes (by `close()`, the server, or a failure). */
  closed: Promise<FeishuConnectionState>;
}

const MAX_FRAGMENTS = 64;

/**
 * Dials the long connection and dispatches every event envelope to `onEvent`, acknowledging each
 * data frame with the handler's outcome (200 or 500) exactly as the vendor client does. Pings
 * follow the server's interval (updated from pong payloads). Fragmented events (`sum` > 1) are
 * reassembled by `message_id`. A close is final: reconnecting is the owner's or the channel
 * supervisor's explicit decision, never a hidden loop here.
 */
export async function openFeishuConnection(options: {
  client: FeishuClient;
  webSocket: BotWebSocketFactory;
  onEvent: (envelope: FeishuEventEnvelope) => Promise<unknown>;
  onState?: (state: FeishuConnectionState) => void;
}): Promise<FeishuConnection> {
  const endpoint = await options.client.endpoint();
  const socket = options.webSocket(endpoint.url);
  socket.binaryType = "arraybuffer";
  let state: FeishuConnectionState = "connecting";
  let pingIntervalMs = endpoint.pingIntervalMs;
  let pingTimer: ReturnType<typeof setTimeout> | undefined;
  const fragments = new Map<string, { parts: (Uint8Array | undefined)[]; received: number }>();
  let resolveClosed: (value: FeishuConnectionState) => void = () => undefined;
  const closed = new Promise<FeishuConnectionState>((resolve) => {
    resolveClosed = resolve;
  });
  const setState = (next: FeishuConnectionState) => {
    state = next;
    options.onState?.(next);
  };
  const send = (frame: FeishuFrame) => {
    if (socket.readyState === 1) socket.send(encodeFeishuFrame(frame));
  };
  const schedulePing = () => {
    pingTimer = setTimeout(() => {
      send(feishuPingFrame(endpoint.serviceId));
      schedulePing();
    }, pingIntervalMs);
  };

  async function handleData(frame: FeishuFrame): Promise<void> {
    if (feishuFrameHeader(frame, "type") !== "event") return;
    const messageId = feishuFrameHeader(frame, "message_id") ?? "";
    const sum = Number.parseInt(feishuFrameHeader(frame, "sum") ?? "1", 10);
    const seq = Number.parseInt(feishuFrameHeader(frame, "seq") ?? "0", 10);
    let payload = frame.payload ?? new Uint8Array();
    if (Number.isInteger(sum) && sum > 1) {
      if (sum > MAX_FRAGMENTS || !Number.isInteger(seq) || seq < 0 || seq >= sum) return;
      const entry = fragments.get(messageId) ?? { parts: Array.from({ length: sum }, (): Uint8Array | undefined => undefined), received: 0 };
      if (entry.parts[seq] === undefined) entry.received += 1;
      entry.parts[seq] = payload;
      fragments.set(messageId, entry);
      if (entry.received < sum) return;
      fragments.delete(messageId);
      const total = entry.parts.reduce((length, part) => length + (part?.length ?? 0), 0);
      payload = new Uint8Array(total);
      let offset = 0;
      for (const part of entry.parts) {
        payload.set(part ?? new Uint8Array(), offset);
        offset += part?.length ?? 0;
      }
    }
    const started = Date.now();
    let code = 200;
    let data: unknown;
    try {
      const envelope = feishuEventEnvelopeSchema.parse(JSON.parse(new TextDecoder().decode(payload)));
      data = await options.onEvent(envelope);
    } catch {
      code = 500;
    }
    send(feishuAckFrame(frame, { code, elapsedMs: Date.now() - started, ...(data === undefined ? {} : { data }) }));
  }

  socket.addEventListener("open", () => {
    setState("connected");
    schedulePing();
  });
  socket.addEventListener("message", (event) => {
    const raw = event.data;
    const bytes = raw instanceof ArrayBuffer ? new Uint8Array(raw) : raw instanceof Uint8Array ? raw : undefined;
    if (!bytes) return;
    let frame: FeishuFrame;
    try {
      frame = decodeFeishuFrame(bytes);
    } catch {
      return;
    }
    if (frame.method === FEISHU_FRAME_CONTROL) {
      if (feishuFrameHeader(frame, "type") === "pong" && frame.payload) {
        try {
          const pong = JSON.parse(new TextDecoder().decode(frame.payload)) as { PingInterval?: unknown };
          if (typeof pong.PingInterval === "number" && pong.PingInterval > 0) pingIntervalMs = pong.PingInterval * 1_000;
        } catch {
          // A malformed pong changes nothing.
        }
      }
      return;
    }
    if (frame.method === FEISHU_FRAME_DATA) void handleData(frame);
  });
  const finish = (final: FeishuConnectionState) => {
    if (pingTimer) clearTimeout(pingTimer);
    pingTimer = undefined;
    if (state === "closed" || state === "failed") return;
    setState(final);
    resolveClosed(final);
  };
  socket.addEventListener("close", () => finish("closed"));
  socket.addEventListener("error", () => finish("failed"));

  return {
    get state() {
      return state;
    },
    close() {
      finish("closed");
      socket.close(1000, "Orvlet bot channel stopped");
    },
    closed,
  };
}
