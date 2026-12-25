// Feishu/Lark bot channel wire protocol (specs/bot-channel.md, "Feishu protocol", row 1620).
// Pure: the long-connection frame codec (pbbp2), event schemas, normalization of one
// `im.message.receive_v1` event into the shared inbound envelope, card builders for the in-place
// reply card and the separate decision card, and card-action parsing. No network, no secret.
//
// Source of every fact below: Lark's published `@larksuiteoapi/node-sdk` 1.76.0 (MIT): the pbbp2
// Frame/Header codec, WSClient (endpoint `/callback/ws/endpoint`, ping/pong control frames, event
// acknowledgement), the `im.message.receive_v1` and `card.action.trigger` shapes, bot identity
// (`GET /open-apis/bot/v3/info`), tenant tokens and the message create/reply/patch calls, read
// 2026-10-20. Nothing here was checked against the live service; the owner run steps do that.
import { z } from "zod";
import { botApprovalAnswerSchema, type BotApprovalAnswer, type BotInbound } from "./bot-channel.js";

export const FEISHU_OPEN_BASE_URL = "https://open.feishu.cn";
export const LARK_OPEN_BASE_URL = "https://open.larksuite.com";

export const FEISHU_PATHS = {
  tenantToken: "/open-apis/auth/v3/tenant_access_token/internal",
  wsEndpoint: "/callback/ws/endpoint",
  botInfo: "/open-apis/bot/v3/info",
  createMessage: "/open-apis/im/v1/messages",
  message: (messageId: string) => `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`,
  reply: (messageId: string) => `/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reply`,
} as const;

/** Frame `method`: control (ping/pong) or data (events, card callbacks). */
export const FEISHU_FRAME_CONTROL = 0;
export const FEISHU_FRAME_DATA = 1;

export interface FeishuFrameHeader {
  key: string;
  value: string;
}

/** pbbp2.Frame. SeqID and LogID are uint64 on the wire; bigint keeps them exact. */
export interface FeishuFrame {
  seqId: bigint;
  logId: bigint;
  service: number;
  method: number;
  headers: FeishuFrameHeader[];
  payloadEncoding?: string;
  payloadType?: string;
  payload?: Uint8Array;
  logIdNew?: string;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

function writeVarint(out: number[], value: bigint): void {
  let rest = BigInt.asUintN(64, value);
  while (rest >= 0x80n) {
    out.push(Number((rest & 0x7fn) | 0x80n));
    rest >>= 7n;
  }
  out.push(Number(rest));
}

function writeBytesField(out: number[], field: number, bytes: Uint8Array): void {
  writeVarint(out, BigInt((field << 3) | 2));
  writeVarint(out, BigInt(bytes.length));
  for (const byte of bytes) out.push(byte);
}

function encodeHeader(header: FeishuFrameHeader): Uint8Array {
  const out: number[] = [];
  writeBytesField(out, 1, encoder.encode(header.key));
  writeBytesField(out, 2, encoder.encode(header.value));
  return Uint8Array.from(out);
}

/** Encodes one frame exactly as pbbp2.Frame.encode (fields 1-4 always, 5-9 when present). */
export function encodeFeishuFrame(frame: FeishuFrame): Uint8Array {
  const out: number[] = [];
  writeVarint(out, 8n);
  writeVarint(out, frame.seqId);
  writeVarint(out, 16n);
  writeVarint(out, frame.logId);
  writeVarint(out, 24n);
  writeVarint(out, BigInt.asUintN(64, BigInt(frame.service)));
  writeVarint(out, 32n);
  writeVarint(out, BigInt.asUintN(64, BigInt(frame.method)));
  for (const header of frame.headers) writeBytesField(out, 5, encodeHeader(header));
  if (frame.payloadEncoding !== undefined) writeBytesField(out, 6, encoder.encode(frame.payloadEncoding));
  if (frame.payloadType !== undefined) writeBytesField(out, 7, encoder.encode(frame.payloadType));
  if (frame.payload !== undefined) writeBytesField(out, 8, frame.payload);
  if (frame.logIdNew !== undefined) writeBytesField(out, 9, encoder.encode(frame.logIdNew));
  return Uint8Array.from(out);
}

class FrameReader {
  position = 0;
  constructor(readonly bytes: Uint8Array) {}
  get done(): boolean {
    return this.position >= this.bytes.length;
  }
  varint(): bigint {
    let result = 0n;
    let shift = 0n;
    for (;;) {
      if (this.position >= this.bytes.length || shift > 63n) throw new Error("Truncated varint.");
      const byte = this.bytes[this.position++] ?? 0;
      result |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return BigInt.asUintN(64, result);
      shift += 7n;
    }
  }
  lengthDelimited(): Uint8Array {
    const length = Number(this.varint());
    if (this.position + length > this.bytes.length) throw new Error("Truncated field.");
    const slice = this.bytes.subarray(this.position, this.position + length);
    this.position += length;
    return slice;
  }
  skip(wireType: number): void {
    if (wireType === 0) this.varint();
    else if (wireType === 2) this.lengthDelimited();
    else if (wireType === 1) this.position += 8;
    else if (wireType === 5) this.position += 4;
    else throw new Error(`Unsupported wire type ${wireType}.`);
  }
}

function decodeHeader(bytes: Uint8Array): FeishuFrameHeader {
  const reader = new FrameReader(bytes);
  let key = "";
  let value = "";
  while (!reader.done) {
    const tag = Number(reader.varint());
    const field = tag >>> 3;
    if (field === 1 && (tag & 7) === 2) key = decoder.decode(reader.lengthDelimited());
    else if (field === 2 && (tag & 7) === 2) value = decoder.decode(reader.lengthDelimited());
    else reader.skip(tag & 7);
  }
  return { key, value };
}

/** Decodes one pbbp2.Frame; throws on malformed bytes (callers treat that as a dropped frame). */
export function decodeFeishuFrame(bytes: Uint8Array): FeishuFrame {
  const reader = new FrameReader(bytes);
  const frame: FeishuFrame = { seqId: 0n, logId: 0n, service: 0, method: 0, headers: [] };
  while (!reader.done) {
    const tag = Number(reader.varint());
    const field = tag >>> 3;
    const wireType = tag & 7;
    if (wireType === 0 && field >= 1 && field <= 4) {
      const value = reader.varint();
      if (field === 1) frame.seqId = value;
      else if (field === 2) frame.logId = value;
      else if (field === 3) frame.service = Number(BigInt.asIntN(32, value));
      else frame.method = Number(BigInt.asIntN(32, value));
    } else if (wireType === 2 && field === 5) frame.headers.push(decodeHeader(reader.lengthDelimited()));
    else if (wireType === 2 && field === 6) frame.payloadEncoding = decoder.decode(reader.lengthDelimited());
    else if (wireType === 2 && field === 7) frame.payloadType = decoder.decode(reader.lengthDelimited());
    else if (wireType === 2 && field === 8) frame.payload = Uint8Array.from(reader.lengthDelimited());
    else if (wireType === 2 && field === 9) frame.logIdNew = decoder.decode(reader.lengthDelimited());
    else reader.skip(wireType);
  }
  return frame;
}

export function feishuFrameHeader(frame: FeishuFrame, key: string): string | undefined {
  return frame.headers.find((header) => header.key === key)?.value;
}

/** The ping control frame the client sends every `PingInterval` seconds. */
export function feishuPingFrame(serviceId: number): FeishuFrame {
  return { seqId: 0n, logId: 0n, service: serviceId, method: FEISHU_FRAME_CONTROL, headers: [{ key: "type", value: "ping" }] };
}

/** The acknowledgement for one data frame: same frame, `biz_rt` header, `{code}` JSON payload. */
export function feishuAckFrame(frame: FeishuFrame, options: { code: number; elapsedMs: number; data?: unknown }): FeishuFrame {
  const payload: { code: number; data?: string } = { code: options.code };
  if (options.data !== undefined) payload.data = btoa(String.fromCharCode(...encoder.encode(JSON.stringify(options.data))));
  return {
    ...frame,
    headers: [...frame.headers, { key: "biz_rt", value: String(options.elapsedMs) }],
    payload: encoder.encode(JSON.stringify(payload)),
  };
}

export const feishuEndpointResponseSchema = z
  .object({
    code: z.number().int(),
    msg: z.string().optional(),
    data: z
      .object({
        URL: z.string().min(1).max(4_096),
        ClientConfig: z
          .object({
            PingInterval: z.number().positive(),
            ReconnectCount: z.number().int(),
            ReconnectInterval: z.number().nonnegative(),
            ReconnectNonce: z.number().nonnegative(),
          })
          .passthrough(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

export const feishuTenantTokenResponseSchema = z
  .object({
    code: z.number().int(),
    msg: z.string().optional(),
    tenant_access_token: z.string().min(1).max(4_096).optional(),
    expire: z.number().int().positive().optional(),
  })
  .passthrough();

export const feishuApiResponseSchema = z
  .object({ code: z.number().int(), msg: z.string().optional(), data: z.record(z.string(), z.unknown()).optional() })
  .passthrough();

export const feishuBotInfoResponseSchema = z
  .object({
    code: z.number().int(),
    bot: z.object({ open_id: z.string().min(1).max(128), app_name: z.string().max(256).optional() }).passthrough().optional(),
  })
  .passthrough();

/** Schema 2.0 event envelope delivered in a data frame payload. */
export const feishuEventEnvelopeSchema = z
  .object({
    schema: z.literal("2.0"),
    header: z
      .object({
        event_id: z.string().min(1).max(256),
        event_type: z.string().min(1).max(128),
        create_time: z.string().max(32).optional(),
        app_id: z.string().max(128).optional(),
        tenant_key: z.string().max(128).optional(),
      })
      .passthrough(),
    event: z.unknown(),
  })
  .passthrough();
export type FeishuEventEnvelope = z.infer<typeof feishuEventEnvelopeSchema>;

const feishuIdSchema = z
  .object({ open_id: z.string().max(128).optional(), user_id: z.string().max(128).optional(), union_id: z.string().max(128).optional() })
  .passthrough();

export const feishuMessageReceiveEventSchema = z
  .object({
    sender: z.object({ sender_id: feishuIdSchema.optional(), sender_type: z.string().max(32) }).passthrough(),
    message: z
      .object({
        message_id: z.string().min(1).max(128),
        root_id: z.string().max(128).optional(),
        parent_id: z.string().max(128).optional(),
        create_time: z.string().max(32),
        chat_id: z.string().min(1).max(128),
        thread_id: z.string().max(128).optional(),
        chat_type: z.string().max(32),
        message_type: z.string().max(32),
        content: z.string().max(200_000),
        mentions: z
          .array(z.object({ key: z.string().max(64), id: feishuIdSchema, name: z.string().max(256) }).passthrough())
          .max(200)
          .optional(),
      })
      .passthrough(),
  })
  .passthrough();

export type FeishuNormalizeResult =
  | { ok: true; inbound: BotInbound; threadId: string | undefined; rootId: string | undefined }
  | { ok: false; reason: "invalid" | "not-user" | "unsupported-type" | "no-text" | "missing-sender" };

/**
 * One `im.message.receive_v1` event as the shared inbound envelope. A `p2p` chat is direct; a
 * group message with a `thread_id` is a topic message; otherwise a group message. The bot counts
 * as mentioned only when a mention's open_id equals the bot's own open_id (from bot/v3/info);
 * `@_all` never counts. Mention placeholders are rewritten: the bot's is removed, others become
 * `@name`.
 */
export function normalizeFeishuMessage(event: unknown, options: { botOpenId: string }): FeishuNormalizeResult {
  const parsed = feishuMessageReceiveEventSchema.safeParse(event);
  if (!parsed.success) return { ok: false, reason: "invalid" };
  const { sender, message } = parsed.data;
  if (sender.sender_type !== "user") return { ok: false, reason: "not-user" };
  const senderId = sender.sender_id?.open_id?.trim();
  if (!senderId) return { ok: false, reason: "missing-sender" };
  if (message.message_type !== "text") return { ok: false, reason: "unsupported-type" };
  let text = "";
  try {
    const content = JSON.parse(message.content) as { text?: unknown };
    text = typeof content.text === "string" ? content.text : "";
  } catch {
    return { ok: false, reason: "invalid" };
  }
  let mentionsBot = false;
  for (const mention of message.mentions ?? []) {
    const isBot = mention.id.open_id !== undefined && mention.id.open_id === options.botOpenId;
    if (isBot) mentionsBot = true;
    text = text.split(mention.key).join(isBot ? "" : `@${mention.name}`);
  }
  text = text.replace(/\s+/gu, " ").trim();
  if (!text) return { ok: false, reason: "no-text" };
  const kind = message.chat_type === "p2p" ? "direct" : message.thread_id ? "topic" : "group";
  const sentAt = Number.parseInt(message.create_time, 10);
  return {
    ok: true,
    inbound: {
      platform: "feishu",
      messageId: message.message_id,
      conversationId: message.chat_id,
      senderId,
      senderLabel: "",
      text,
      sentAt: Number.isFinite(sentAt) && sentAt > 0 ? sentAt : 0,
      conversationKind: kind,
      mentionsBot,
    },
    threadId: message.thread_id,
    rootId: message.root_id,
  };
}

export const feishuCardActionEventSchema = z
  .object({
    operator: z.object({ open_id: z.string().max(128).optional() }).passthrough().optional(),
    action: z.object({ tag: z.string().max(64).optional(), value: z.unknown() }).passthrough().optional(),
    context: z
      .object({ open_message_id: z.string().max(128).optional(), open_chat_id: z.string().max(128).optional() })
      .passthrough()
      .optional(),
  })
  .passthrough();

export type FeishuCardDecision =
  | { ok: true; operatorOpenId: string; chatId: string; messageId: string; answer: BotApprovalAnswer }
  | { ok: false; reason: "invalid" | "missing-operator" };

/** A decision-card button press as a bound approval answer. Unknown actions are invalid. */
export function parseFeishuCardDecision(event: unknown): FeishuCardDecision {
  const parsed = feishuCardActionEventSchema.safeParse(event);
  if (!parsed.success) return { ok: false, reason: "invalid" };
  const operatorOpenId = parsed.data.operator?.open_id?.trim();
  if (!operatorOpenId) return { ok: false, reason: "missing-operator" };
  const value = parsed.data.action?.value;
  const answer = botApprovalAnswerSchema.safeParse(
    value && typeof value === "object" ? (value as Record<string, unknown>).orvlet_decision : undefined,
  );
  if (!answer.success) return { ok: false, reason: "invalid" };
  return {
    ok: true,
    operatorOpenId,
    chatId: parsed.data.context?.open_chat_id ?? "",
    messageId: parsed.data.context?.open_message_id ?? "",
    answer: answer.data,
  };
}

export * from "./bot-channel-feishu-cards.js";
