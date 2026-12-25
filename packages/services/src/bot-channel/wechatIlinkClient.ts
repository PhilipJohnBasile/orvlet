// WeChat iLink bot client (specs/bot-channel.md, "WeChat iLink protocol", row 1620): QR login,
// getupdates long-polling and sendmessage over an injected fetch. Outbound HTTPS only; Orvlet
// opens no port. The bot token is passed in by the caller from the sealed store and never logged,
// put in a URL or returned in an error message.
import {
  WECHAT_ILINK_BASE_URL,
  WECHAT_ILINK_BOT_TYPE,
  WECHAT_ILINK_LONG_POLL_MS,
  WECHAT_ILINK_PATHS,
  WECHAT_ILINK_TEXT_CHUNK_CHARS,
  chunkBotReplyText,
  parseIlinkJson,
  wechatBaseInfo,
  wechatCommonHeaders,
  wechatGetUpdatesResponseSchema,
  wechatPostHeaders,
  wechatQrCodeResponseSchema,
  wechatQrStatusResponseSchema,
  wechatSendMessageBody,
  wechatSendMessageResponseSchema,
  wechatSessionExpired,
  type WechatQrStatusResponse,
} from "@orvlet/shared/bot-channel-wechat";

export type BotFetch = (input: string, init?: RequestInit) => Promise<Response>;

export class BotChannelTransportError extends Error {
  constructor(
    message: string,
    readonly code: "http" | "invalid-response" | "session-expired" | "service-error",
  ) {
    super(message);
    this.name = "BotChannelTransportError";
  }
}

export interface WechatIlinkClientOptions {
  fetch: BotFetch;
  /** Message API base URL: the `baseurl` a confirmed login returned, else the fixed host. */
  baseUrl?: string;
  channelVersion: string;
  /** Uniform random uint32 source for X-WECHAT-UIN and client ids (crypto in production). */
  randomUint32: () => number;
  token?: string;
  apiTimeoutMs?: number;
  longPollTimeoutMs?: number;
}

function joinUrl(base: string, path: string): string {
  return new URL(path, base.endsWith("/") ? base : `${base}/`).toString();
}

async function readJson(response: Response, label: string): Promise<unknown> {
  const text = await response.text();
  if (!response.ok) throw new BotChannelTransportError(`${label} failed with HTTP ${response.status}.`, "http");
  try {
    return parseIlinkJson(text);
  } catch {
    throw new BotChannelTransportError(`${label} returned a response that is not JSON.`, "invalid-response");
  }
}

function timeoutSignal(ms: number, outer?: AbortSignal): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException("Timed out.", "TimeoutError")), ms);
  const onAbort = () => controller.abort(outer?.reason);
  if (outer?.aborted) controller.abort(outer.reason);
  else outer?.addEventListener("abort", onAbort, { once: true });
  return {
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timer);
      outer?.removeEventListener("abort", onAbort);
    },
  };
}

export interface WechatUpdates {
  messages: unknown[];
  cursor: string;
  sessionExpired: boolean;
}

export interface WechatIlinkClient {
  requestQrCode(signal?: AbortSignal): Promise<{ qrcode: string; qrContent: string }>;
  pollQrStatus(
    qrcode: string,
    options?: { baseUrl?: string; verifyCode?: string; signal?: AbortSignal },
  ): Promise<WechatQrStatusResponse>;
  getUpdates(cursor: string, signal?: AbortSignal): Promise<WechatUpdates>;
  sendText(request: { toUserId: string; text: string; contextToken?: string }): Promise<string[]>;
}

export function createWechatIlinkClient(options: WechatIlinkClientOptions): WechatIlinkClient {
  const baseUrl = options.baseUrl?.trim() || WECHAT_ILINK_BASE_URL;
  const apiTimeoutMs = options.apiTimeoutMs ?? 15_000;
  const longPollMs = options.longPollTimeoutMs ?? WECHAT_ILINK_LONG_POLL_MS;
  const headers = () =>
    wechatPostHeaders({
      channelVersion: options.channelVersion,
      randomUint32: options.randomUint32(),
      ...(options.token ? { token: options.token } : {}),
    });

  async function post(path: string, body: unknown, timeoutMs: number, label: string, signal?: AbortSignal): Promise<unknown> {
    const bounded = timeoutSignal(timeoutMs, signal);
    try {
      const response = await options.fetch(joinUrl(baseUrl, path), {
        method: "POST",
        headers: headers(),
        body: JSON.stringify(body),
        signal: bounded.signal,
      });
      return await readJson(response, label);
    } finally {
      bounded.dispose();
    }
  }

  return {
    async requestQrCode(signal) {
      const bounded = timeoutSignal(apiTimeoutMs, signal);
      try {
        const response = await options.fetch(
          joinUrl(baseUrl, `${WECHAT_ILINK_PATHS.qrCode}?bot_type=${WECHAT_ILINK_BOT_TYPE}`),
          {
            method: "POST",
            headers: { ...wechatCommonHeaders(options.channelVersion), "Content-Type": "application/json" },
            body: JSON.stringify({ local_token_list: [] }),
            signal: bounded.signal,
          },
        );
        const parsed = wechatQrCodeResponseSchema.safeParse(await readJson(response, "QR code request"));
        if (!parsed.success) throw new BotChannelTransportError("The QR code response has an unexpected shape.", "invalid-response");
        return { qrcode: parsed.data.qrcode, qrContent: parsed.data.qrcode_img_content };
      } finally {
        bounded.dispose();
      }
    },

    async pollQrStatus(qrcode, pollOptions) {
      let path = `${WECHAT_ILINK_PATHS.qrStatus}?qrcode=${encodeURIComponent(qrcode)}`;
      if (pollOptions?.verifyCode) path += `&verify_code=${encodeURIComponent(pollOptions.verifyCode)}`;
      const bounded = timeoutSignal(longPollMs, pollOptions?.signal);
      try {
        const response = await options.fetch(joinUrl(pollOptions?.baseUrl ?? baseUrl, path), {
          method: "GET",
          headers: wechatCommonHeaders(options.channelVersion),
          signal: bounded.signal,
        });
        const parsed = wechatQrStatusResponseSchema.safeParse(await readJson(response, "QR status poll"));
        if (!parsed.success) throw new BotChannelTransportError("The QR status response has an unexpected shape.", "invalid-response");
        return parsed.data;
      } catch (error) {
        // A client-side long-poll timeout is the protocol's "still waiting", not a failure.
        if (error instanceof DOMException && error.name === "TimeoutError" && !pollOptions?.signal?.aborted) return { status: "wait" };
        if (error instanceof Error && error.name === "AbortError" && !pollOptions?.signal?.aborted) return { status: "wait" };
        throw error;
      } finally {
        bounded.dispose();
      }
    },

    async getUpdates(cursor, signal) {
      let raw: unknown;
      try {
        raw = await post(
          WECHAT_ILINK_PATHS.getUpdates,
          { get_updates_buf: cursor, base_info: wechatBaseInfo(options.channelVersion) },
          longPollMs,
          "getupdates",
          signal,
        );
      } catch (error) {
        if (!signal?.aborted && error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
          return { messages: [], cursor, sessionExpired: false };
        }
        throw error;
      }
      const parsed = wechatGetUpdatesResponseSchema.safeParse(raw);
      if (!parsed.success) throw new BotChannelTransportError("The getupdates response has an unexpected shape.", "invalid-response");
      if (wechatSessionExpired(parsed.data)) return { messages: [], cursor, sessionExpired: true };
      if ((parsed.data.ret ?? 0) !== 0 || (parsed.data.errcode ?? 0) !== 0) {
        throw new BotChannelTransportError(`getupdates returned error ${parsed.data.errcode ?? parsed.data.ret}.`, "service-error");
      }
      return { messages: parsed.data.msgs ?? [], cursor: parsed.data.get_updates_buf ?? cursor, sessionExpired: false };
    },

    async sendText(request) {
      const ids: string[] = [];
      for (const chunk of chunkBotReplyText(request.text, WECHAT_ILINK_TEXT_CHUNK_CHARS)) {
        const clientId = `orvlet:${Date.now()}-${(options.randomUint32() >>> 0).toString(16).padStart(8, "0")}`;
        const raw = await post(
          WECHAT_ILINK_PATHS.sendMessage,
          wechatSendMessageBody({
            toUserId: request.toUserId,
            text: chunk,
            clientId,
            ...(request.contextToken ? { contextToken: request.contextToken } : {}),
            channelVersion: options.channelVersion,
          }),
          apiTimeoutMs,
          "sendmessage",
        );
        const parsed = wechatSendMessageResponseSchema.safeParse(raw);
        if (!parsed.success) throw new BotChannelTransportError("The sendmessage response has an unexpected shape.", "invalid-response");
        if (wechatSessionExpired(parsed.data)) throw new BotChannelTransportError("The WeChat bot session expired.", "session-expired");
        if ((parsed.data.ret ?? 0) !== 0) throw new BotChannelTransportError(`sendmessage returned error ${parsed.data.ret}.`, "service-error");
        ids.push(parsed.data.message_id ?? clientId);
      }
      return ids;
    },
  };
}

export type WechatLoginResult =
  | { ok: true; botToken: string; botId: string; baseUrl: string | undefined; ownerUserId: string | undefined }
  | {
      ok: false;
      reason: "expired" | "timeout" | "already-bound" | "verify-code-blocked" | "cancelled" | "incomplete";
    };

/**
 * QR login: request a code, show it through `onQr`, poll until confirmed, expired or timed out.
 * The confirmed status carries the bot token (handed to the caller for the sealed store) and the
 * scanning user's id, which becomes the owner binding. A redirect host is followed only when
 * `allowRedirectHost` accepts it. Nothing retries silently: an expired code ends the attempt.
 */
export async function runWechatQrLogin(options: {
  client: WechatIlinkClient;
  onQr: (qrContent: string) => void;
  onStatus?: (status: WechatQrStatusResponse["status"]) => void;
  requestVerifyCode?: () => Promise<string | undefined>;
  allowRedirectHost: (host: string) => boolean;
  timeoutMs: number;
  pollSpacingMs?: number;
  now?: () => number;
  signal?: AbortSignal;
}): Promise<WechatLoginResult> {
  const now = options.now ?? Date.now;
  const deadline = now() + options.timeoutMs;
  const qr = await options.client.requestQrCode(options.signal);
  options.onQr(qr.qrContent);
  let pollBase: string | undefined;
  let verifyCode: string | undefined;
  while (now() < deadline) {
    if (options.signal?.aborted) return { ok: false, reason: "cancelled" };
    const status = await options.client.pollQrStatus(qr.qrcode, {
      ...(pollBase ? { baseUrl: pollBase } : {}),
      ...(verifyCode ? { verifyCode } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    options.onStatus?.(status.status);
    switch (status.status) {
      case "confirmed":
        if (!status.bot_token || !status.ilink_bot_id) return { ok: false, reason: "incomplete" };
        return {
          ok: true,
          botToken: status.bot_token,
          botId: status.ilink_bot_id,
          baseUrl: status.baseurl,
          ownerUserId: status.ilink_user_id,
        };
      case "expired":
        return { ok: false, reason: "expired" };
      case "binded_redirect":
        return { ok: false, reason: "already-bound" };
      case "verify_code_blocked":
        return { ok: false, reason: "verify-code-blocked" };
      case "need_verifycode": {
        verifyCode = await options.requestVerifyCode?.();
        if (!verifyCode) return { ok: false, reason: "cancelled" };
        continue;
      }
      case "scaned_but_redirect":
        if (status.redirect_host && options.allowRedirectHost(status.redirect_host)) {
          pollBase = `${status.redirect_host.startsWith("http") ? "" : "https://"}${status.redirect_host}`;
        }
        break;
      case "scaned":
        verifyCode = undefined;
        break;
      default:
        break;
    }
    if (options.pollSpacingMs) await new Promise((resolve) => setTimeout(resolve, options.pollSpacingMs));
  }
  return { ok: false, reason: "timeout" };
}
