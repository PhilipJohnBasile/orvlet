// WeChat bot channel wire protocol (specs/bot-channel.md, "WeChat iLink protocol", row 1620).
// Pure: schemas, header and body builders, and normalization of one delivered message into the
// shared inbound envelope. No network and no secret lives here; the transport owns both.
//
// Source of every fact below: Tencent's published `@tencent-weixin/openclaw-weixin` 2.4.10 (MIT,
// "Copyright (C) 2026 Tencent"), files src/api/api.ts, src/api/types.ts, src/auth/login-qr.ts,
// src/api/session-guard.ts and src/channel.ts, read 2026-10-20. Nothing here was checked against
// the live service; the owner run steps in the spec do that.
import { z } from "zod";
import type { BotInbound } from "./bot-channel.js";

/** Fixed API host for QR login; message calls use the `baseurl` the confirmed login returns. */
export const WECHAT_ILINK_BASE_URL = "https://ilinkai.weixin.qq.com";
/** `bot_type` query value for get_bot_qrcode in the published channel build. */
export const WECHAT_ILINK_BOT_TYPE = "3";
/** `iLink-App-Id` value (the package.json `ilink_appid` of the published build). */
export const WECHAT_ILINK_APP_ID = "bot";
/** `ret`/`errcode` the service returns for an expired bot session. */
export const WECHAT_ILINK_SESSION_EXPIRED = -14;
/** Text chunk limit the published channel declares (`textChunkLimit`). */
export const WECHAT_ILINK_TEXT_CHUNK_CHARS = 4_000;
/** Client-side long-poll timeout for getupdates and get_qrcode_status. */
export const WECHAT_ILINK_LONG_POLL_MS = 35_000;

export const WECHAT_ILINK_PATHS = {
  qrCode: "ilink/bot/get_bot_qrcode",
  qrStatus: "ilink/bot/get_qrcode_status",
  getUpdates: "ilink/bot/getupdates",
  sendMessage: "ilink/bot/sendmessage",
} as const;

/** iLink message_type values. */
export const WECHAT_MESSAGE_TYPE = { user: 1, bot: 2 } as const;
/** iLink item type for text. */
export const WECHAT_ITEM_TEXT = 1;
/** iLink message_state FINISH. */
export const WECHAT_MESSAGE_STATE_FINISH = 2;

export const wechatQrCodeResponseSchema = z
  .object({ qrcode: z.string().min(1).max(4_096), qrcode_img_content: z.string().min(1).max(65_536) })
  .passthrough();
export type WechatQrCodeResponse = z.infer<typeof wechatQrCodeResponseSchema>;

export const WECHAT_QR_STATUSES = [
  "wait",
  "scaned",
  "confirmed",
  "expired",
  "scaned_but_redirect",
  "need_verifycode",
  "verify_code_blocked",
  "binded_redirect",
] as const;

export const wechatQrStatusResponseSchema = z
  .object({
    status: z.enum(WECHAT_QR_STATUSES),
    bot_token: z.string().min(1).max(4_096).optional(),
    ilink_bot_id: z.string().min(1).max(256).optional(),
    baseurl: z.string().max(2_048).optional(),
    ilink_user_id: z.string().min(1).max(256).optional(),
    redirect_host: z.string().max(512).optional(),
  })
  .passthrough();
export type WechatQrStatusResponse = z.infer<typeof wechatQrStatusResponseSchema>;

const idLike = z.union([z.string(), z.number()]).transform((value) => String(value));

export const wechatMessageItemSchema = z
  .object({
    type: z.number().int().optional(),
    text_item: z.object({ text: z.string().optional() }).passthrough().optional(),
  })
  .passthrough();

export const wechatMessageSchema = z
  .object({
    seq: z.number().optional(),
    message_id: idLike.optional(),
    from_user_id: z.string().optional(),
    to_user_id: z.string().optional(),
    client_id: z.string().optional(),
    create_time_ms: z.number().optional(),
    session_id: z.string().optional(),
    group_id: z.string().optional(),
    message_type: z.number().int().optional(),
    message_state: z.number().int().optional(),
    item_list: z.array(wechatMessageItemSchema).max(64).optional(),
    context_token: z.string().max(4_096).optional(),
  })
  .passthrough();
export type WechatMessage = z.infer<typeof wechatMessageSchema>;

export const wechatGetUpdatesResponseSchema = z
  .object({
    ret: z.number().int().optional(),
    errcode: z.number().int().optional(),
    errmsg: z.string().optional(),
    msgs: z.array(z.unknown()).max(1_000).optional(),
    get_updates_buf: z.string().max(65_536).optional(),
    longpolling_timeout_ms: z.number().optional(),
  })
  .passthrough();
export type WechatGetUpdatesResponse = z.infer<typeof wechatGetUpdatesResponseSchema>;

export const wechatSendMessageResponseSchema = z
  .object({ ret: z.number().int().optional(), errmsg: z.string().optional(), message_id: idLike.optional() })
  .passthrough();

/** `iLink-App-ClientVersion`: 0x00MMNNPP from a semver string. */
export function wechatIlinkClientVersion(version: string): number {
  const [major = 0, minor = 0, patch = 0] = version.split(".").map((part) => Number.parseInt(part, 10) || 0);
  return ((major & 0xff) << 16) | ((minor & 0xff) << 8) | (patch & 0xff);
}

/** `X-WECHAT-UIN`: a random uint32, as a decimal string, base64-encoded. */
export function wechatUinHeader(randomUint32: number): string {
  const value = Math.trunc(Math.abs(randomUint32)) >>> 0;
  return btoa(String(value));
}

/** Headers on every iLink request (GET and POST). */
export function wechatCommonHeaders(channelVersion: string): Record<string, string> {
  return {
    "iLink-App-Id": WECHAT_ILINK_APP_ID,
    "iLink-App-ClientVersion": String(wechatIlinkClientVersion(channelVersion)),
  };
}

/** Headers on authenticated POSTs. The token is the bot_token from a confirmed QR login. */
export function wechatPostHeaders(options: {
  channelVersion: string;
  randomUint32: number;
  token?: string;
}): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    AuthorizationType: "ilink_bot_token",
    "X-WECHAT-UIN": wechatUinHeader(options.randomUint32),
    ...wechatCommonHeaders(options.channelVersion),
  };
  if (options.token?.trim()) headers.Authorization = `Bearer ${options.token.trim()}`;
  return headers;
}

export function wechatBaseInfo(channelVersion: string): { channel_version: string; bot_agent: string } {
  return { channel_version: channelVersion, bot_agent: `Orvlet/${channelVersion}` };
}

export function wechatSendMessageBody(options: {
  toUserId: string;
  text: string;
  clientId: string;
  contextToken?: string;
  channelVersion: string;
}): Record<string, unknown> {
  return {
    msg: {
      from_user_id: "",
      to_user_id: options.toUserId,
      client_id: options.clientId,
      message_type: WECHAT_MESSAGE_TYPE.bot,
      message_state: WECHAT_MESSAGE_STATE_FINISH,
      item_list: [{ type: WECHAT_ITEM_TEXT, text_item: { text: options.text } }],
      ...(options.contextToken ? { context_token: options.contextToken } : {}),
    },
    base_info: wechatBaseInfo(options.channelVersion),
  };
}

/** True when a getupdates or sendmessage answer reports the expired-session code. */
export function wechatSessionExpired(response: { ret?: number | undefined; errcode?: number | undefined }): boolean {
  return response.ret === WECHAT_ILINK_SESSION_EXPIRED || response.errcode === WECHAT_ILINK_SESSION_EXPIRED;
}

export type WechatNormalizeResult =
  | { ok: true; inbound: BotInbound; contextToken: string | undefined }
  | { ok: false; reason: "invalid" | "not-user-message" | "missing-ids" | "no-text" };

/**
 * One delivered iLink message as the shared inbound envelope. Only user-originated messages with
 * text are admitted; bot echoes are dropped. iLink bot conversations are one-to-one with the
 * person who scanned the QR code; a message carrying `group_id` is normalized as a group message
 * without a mention, which admission refuses.
 */
export function normalizeWechatMessage(raw: unknown): WechatNormalizeResult {
  const parsed = wechatMessageSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, reason: "invalid" };
  const message = parsed.data;
  if (message.message_type !== WECHAT_MESSAGE_TYPE.user) return { ok: false, reason: "not-user-message" };
  const from = message.from_user_id?.trim();
  const messageId = message.message_id ?? (message.client_id ? message.client_id : undefined);
  if (!from || !messageId) return { ok: false, reason: "missing-ids" };
  const text = (message.item_list ?? [])
    .filter((item) => item.type === WECHAT_ITEM_TEXT)
    .map((item) => item.text_item?.text ?? "")
    .join("\n")
    .trim();
  if (!text) return { ok: false, reason: "no-text" };
  const group = message.group_id?.trim();
  return {
    ok: true,
    inbound: {
      platform: "wechat",
      messageId: messageId.slice(0, 128),
      conversationId: group ? `group:${group}` : from,
      senderId: from,
      senderLabel: "",
      text,
      sentAt: Math.max(0, Math.trunc(message.create_time_ms ?? 0)),
      conversationKind: group ? "group" : "direct",
      mentionsBot: false,
    },
    contextToken: message.context_token,
  };
}

const LOSSLESS_ID_KEYS = new Set(["message_id", "msg_id", "svr_id"]);

/**
 * JSON.parse for iLink responses: uint64 ids (`message_id`, `msg_id`, `svr_id`) arrive as bare
 * numbers beyond 2^53 and are quoted before parsing so they survive exactly. Only real object keys
 * are rewritten, never text inside strings.
 */
export function parseIlinkJson(text: string): unknown {
  let output = "";
  let index = 0;
  while (index < text.length) {
    const char = text[index] ?? "";
    if (char !== '"') {
      output += char;
      index += 1;
      continue;
    }
    const start = index;
    index += 1;
    let escaped = false;
    while (index < text.length) {
      const next = text[index++];
      if (escaped) escaped = false;
      else if (next === "\\") escaped = true;
      else if (next === '"') break;
    }
    const token = text.slice(start, index);
    output += token;
    let cursor = index;
    while (/\s/u.test(text[cursor] ?? "")) cursor += 1;
    if (text[cursor] !== ":") continue;
    let key: unknown;
    try {
      key = JSON.parse(token);
    } catch {
      continue;
    }
    if (typeof key !== "string" || !LOSSLESS_ID_KEYS.has(key)) continue;
    output += text.slice(index, cursor + 1);
    cursor += 1;
    while (/\s/u.test(text[cursor] ?? "")) output += text[cursor++] ?? "";
    const numberStart = cursor;
    if (text[cursor] === "-") cursor += 1;
    while (/[0-9]/u.test(text[cursor] ?? "")) cursor += 1;
    if (cursor > numberStart && !(cursor === numberStart + 1 && text[numberStart] === "-")) {
      output += `"${text.slice(numberStart, cursor)}"`;
      index = cursor;
    } else {
      index = numberStart;
    }
  }
  return JSON.parse(output) as unknown;
}

/** Splits reply text into platform-sized chunks on line boundaries where possible. */
export function chunkBotReplyText(text: string, limit: number): string[] {
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf("\n", limit);
    if (cut <= limit / 2) cut = limit;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/u, "");
  }
  if (rest.length > 0) chunks.push(rest);
  return chunks;
}
