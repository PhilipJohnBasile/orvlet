// Bot channel for WeChat and Feishu (specs/bot-channel.md, row 1620): the runtime-validated
// protocol only — inbound/outbound envelopes, owner pairings ("bindings"), the pure admission
// decision, the Ask-before-changes task-input cap, and the per-platform capability record. No
// connector, token or network call lives here; platform facts carry their published source. Pairing, expiry, revocation and approval discipline mirror
// specs/remote-control.md and specs/messaging-channels.md rather than inventing a parallel model.
import { z } from "zod";

export const BOT_PLATFORMS = ["wechat", "feishu"] as const;
export const botPlatformSchema = z.enum(BOT_PLATFORMS);
export type BotPlatform = z.infer<typeof botPlatformSchema>;

export const BOT_PLATFORM_LABELS: Readonly<Record<BotPlatform, string>> = {
  wechat: "WeChat",
  feishu: "Feishu",
};

/** Same inbound text cap as messaging channels. */
export const BOT_CHANNEL_MAX_MESSAGE_CHARS = 8_000;
export const BOT_CHANNEL_MAX_REPLY_CHARS = 4_000;
export const BOT_CHANNEL_MAX_BINDINGS = 50;
export const BOT_CHANNEL_MAX_WORKSPACES_PER_BINDING = 50;
/** A message older than this at receipt is stale and never acted on. */
export const BOT_CHANNEL_MAX_MESSAGE_AGE_MS = 5 * 60_000;
/** A message further than this ahead of receipt is not trusted. */
export const BOT_CHANNEL_MAX_FUTURE_SKEW_MS = 30_000;

const idSchema = z.string().min(1).max(128);
const conversationIdSchema = z.string().min(1).max(512);
const senderIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_.:@-]+$/u, "A sender id has letters, digits, dots, colons, at signs, dashes or underscores.");
const labelSchema = z.string().max(100);
const epochSchema = z.number().int().nonnegative();

export const botConversationKindSchema = z.enum(["direct", "group", "topic"]);
export type BotConversationKind = z.infer<typeof botConversationKindSchema>;

/** One inbound bot message, normalized from whatever the platform delivered. */
export const botInboundSchema = z
  .object({
    platform: botPlatformSchema,
    messageId: idSchema,
    conversationId: conversationIdSchema,
    senderId: senderIdSchema,
    senderLabel: labelSchema,
    text: z.string().min(1).max(BOT_CHANNEL_MAX_MESSAGE_CHARS),
    sentAt: epochSchema,
    conversationKind: botConversationKindSchema,
    mentionsBot: z.boolean(),
  })
  .strict();
export type BotInbound = z.infer<typeof botInboundSchema>;

/** The inbound shape without the text cap, so an oversized message can still be refused in place. */
export const botInboundEnvelopeSchema = botInboundSchema.extend({ text: z.string().min(1) });
export type BotInboundEnvelope = z.infer<typeof botInboundEnvelopeSchema>;

/** One reply back to the conversation the message came from. */
export const botOutboundSchema = z
  .object({
    platform: botPlatformSchema,
    conversationId: conversationIdSchema,
    text: z.string().min(1).max(BOT_CHANNEL_MAX_REPLY_CHARS),
    replyToMessageId: idSchema.optional(),
  })
  .strict();
export type BotOutbound = z.infer<typeof botOutboundSchema>;

/**
 * One owner pairing: this platform sender may talk to Orvlet, in these workspaces, until the
 * binding expires or the owner revokes it (unbind). Holds no secret; bot tokens belong in the
 * OS-backed sealed store (specs/bot-channel.md).
 */
export const botBindingSchema = z
  .object({
    id: idSchema,
    platform: botPlatformSchema,
    senderId: senderIdSchema,
    label: labelSchema,
    pairedAt: epochSchema,
    expiresAt: epochSchema.nullable(),
    revokedAt: epochSchema.nullable(),
    workspaces: z.array(z.string().min(1).max(4_096)).max(BOT_CHANNEL_MAX_WORKSPACES_PER_BINDING),
  })
  .strict();
export type BotBinding = z.infer<typeof botBindingSchema>;

/** The persisted shape of the binding list. */
export const botChannelStoreSchema = z
  .object({ version: z.literal(1), bindings: z.array(botBindingSchema).max(BOT_CHANNEL_MAX_BINDINGS) })
  .strict();
export type BotChannelStore = z.infer<typeof botChannelStoreSchema>;

export const botRefusalReasonSchema = z.enum([
  "unpaired-sender",
  "binding-expired",
  "binding-revoked",
  "workspace-not-allowed",
  "group-without-mention",
  "message-stale",
  "message-from-future",
]);
export type BotRefusalReason = z.infer<typeof botRefusalReasonSchema>;

export type BotAdmission =
  | { admitted: true; binding: BotBinding; workspace: string | null }
  | { admitted: false; reason: BotRefusalReason };

/**
 * Whether this inbound message may reach a task. Pure: `now` is supplied so tests are
 * deterministic. When `workspace` is given it must be one the binding allows; when omitted the
 * binding's first allowed workspace (if any) is reported as the target.
 */
export function decideBotAdmission(
  message: BotInbound,
  bindings: readonly BotBinding[],
  now: number,
  workspace?: string,
): BotAdmission {
  if (message.sentAt < now - BOT_CHANNEL_MAX_MESSAGE_AGE_MS) return { admitted: false, reason: "message-stale" };
  if (message.sentAt > now + BOT_CHANNEL_MAX_FUTURE_SKEW_MS) return { admitted: false, reason: "message-from-future" };
  const binding = bindings.find((b) => b.platform === message.platform && b.senderId === message.senderId);
  if (binding === undefined) return { admitted: false, reason: "unpaired-sender" };
  if (binding.revokedAt !== null) return { admitted: false, reason: "binding-revoked" };
  if (binding.expiresAt !== null && binding.expiresAt <= now) return { admitted: false, reason: "binding-expired" };
  if (message.conversationKind !== "direct" && !message.mentionsBot) {
    return { admitted: false, reason: "group-without-mention" };
  }
  const target = workspace ?? binding.workspaces[0] ?? null;
  if (target === null || !binding.workspaces.includes(target)) {
    return { admitted: false, reason: "workspace-not-allowed" };
  }
  return { admitted: true, binding, workspace: target };
}

export type BotParseResult =
  | { ok: true; message: BotInbound }
  | { ok: false; kind: "oversized"; envelope: BotInboundEnvelope }
  | { ok: false; kind: "malformed" };

/**
 * Validate untrusted input once. An oversized text is reported separately (with the rest of the
 * envelope, so the caller can refuse in the same conversation); anything else invalid is simply
 * malformed and must not be answered.
 */
export function parseBotInbound(raw: unknown): BotParseResult {
  const parsed = botInboundSchema.safeParse(raw);
  if (parsed.success) return { ok: true, message: parsed.data };
  const envelope = botInboundEnvelopeSchema.safeParse(raw);
  if (envelope.success && envelope.data.text.length > BOT_CHANNEL_MAX_MESSAGE_CHARS) {
    return { ok: false, kind: "oversized", envelope: envelope.data };
  }
  return { ok: false, kind: "malformed" };
}

/**
 * The only task input a bot message can ever produce: Ask before changes, plan off — the same
 * cap as messaging channels and remote-control starts. No sender-supplied field can widen it, and
 * tool approvals and admission ordering downstream are untouched.
 */
export function botTaskInput(text: string): { text: string; mode: "build"; planEnabled: false } {
  return { text, mode: "build", planEnabled: false };
}

/**
 * A chat answer to a pending approval, bound by code to one task and one interaction. Only a
 * one-time approve or a deny exists; "always" is schema-invalid. High-risk approvals additionally
 * refuse "approve" at the window, exactly as remote control does.
 */
export const botApprovalAnswerSchema = z
  .object({
    taskId: idSchema,
    interactionId: z.string().min(1).max(512),
    code: z.string().trim().min(1).max(16),
    action: z.enum(["approve", "deny"]),
  })
  .strict();
export type BotApprovalAnswer = z.infer<typeof botApprovalAnswerSchema>;

/**
 * What Orvlet may say about each platform, as data. `published-source` means the fact was read
 * from the vendor's own published client package (named in `source`), not checked against the
 * live service; only an owner run with a real account can promote a fact to `live-checked`
 * (specs/bot-channel.md, "Owner run steps"). Both deliveries are outbound-only: Orvlet opens no
 * listening port for either platform.
 */
export interface BotPlatformCapabilities {
  platform: BotPlatform;
  verification: "published-source" | "live-checked";
  source: string;
  delivery: "https-long-poll" | "websocket-long-connection";
  conversationKinds: readonly BotConversationKind[];
  /** Reply chunk size the vendor client declares, or null when it declares none. */
  maxTextChars: number | null;
  /** Whether a sent reply can be updated in place. */
  inPlaceUpdates: boolean;
  binding: "qr-login" | "bind-code";
  note: string;
}

export const BOT_PLATFORM_CAPABILITIES: Readonly<Record<BotPlatform, BotPlatformCapabilities>> = {
  wechat: {
    platform: "wechat",
    verification: "published-source",
    source: "@tencent-weixin/openclaw-weixin 2.4.10 (MIT, Tencent), read 2026-10-20",
    delivery: "https-long-poll",
    conversationKinds: ["direct"],
    maxTextChars: 4_000,
    inPlaceUpdates: false,
    binding: "qr-login",
    note: "iLink bot: QR login returns a bot token for the scanning WeChat user; messages arrive through getupdates long-polling and replies go through sendmessage with the conversation's context token. No group or edit API is used.",
  },
  feishu: {
    platform: "feishu",
    verification: "published-source",
    source: "@larksuiteoapi/node-sdk 1.76.0 (MIT, Lark), read 2026-10-20",
    delivery: "websocket-long-connection",
    conversationKinds: ["direct", "group", "topic"],
    maxTextChars: null,
    inPlaceUpdates: true,
    binding: "bind-code",
    note: "Self-built app with app_id/app_secret: events arrive over the long-connection WebSocket from /callback/ws/endpoint; replies are interactive cards updated in place with PATCH /open-apis/im/v1/messages/:id; a group message counts only when it @-mentions the bot's own open_id.",
  },
};

/** A time-limited one-time code the owner issues on the Mac and the sender types as `/bind <code>`. */
export const BOT_BIND_CODE_TTL_MS = 10 * 60_000;
export const BOT_BIND_CODE_MAX_FAILED_ATTEMPTS = 5;

export const botBindCodeSchema = z
  .object({
    code: z.string().regex(/^[0-9]{6}$/u),
    accountId: idSchema,
    platform: botPlatformSchema,
    label: labelSchema,
    workspaces: z.array(z.string().min(1).max(4_096)).max(BOT_CHANNEL_MAX_WORKSPACES_PER_BINDING),
    issuedAt: epochSchema,
    expiresAt: epochSchema,
    usedAt: epochSchema.nullable(),
  })
  .strict();
export type BotBindCode = z.infer<typeof botBindCodeSchema>;

/** Six digits from a caller-supplied uniform random integer (crypto in the service). */
export function formatBindCode(randomUint32: number): string {
  return String((Math.trunc(Math.abs(randomUint32)) >>> 0) % 1_000_000).padStart(6, "0");
}

export type BindCodeRedemption =
  | { ok: true; code: BotBindCode }
  | { ok: false; reason: "unknown-code" | "code-expired" | "code-used" | "too-many-attempts" };

/**
 * Redeems one code for one account. Pure: the caller records `usedAt` and failed attempts. A code
 * is single-use, expires after its TTL, and an account that failed too many times refuses every
 * code until the owner issues a new one on the Mac.
 */
export function redeemBindCode(
  codes: readonly BotBindCode[],
  attempt: { accountId: string; platform: BotPlatform; code: string; failedAttempts: number },
  now: number,
): BindCodeRedemption {
  if (attempt.failedAttempts >= BOT_BIND_CODE_MAX_FAILED_ATTEMPTS) return { ok: false, reason: "too-many-attempts" };
  const match = codes.find(
    (code) => code.accountId === attempt.accountId && code.platform === attempt.platform && code.code === attempt.code.trim(),
  );
  if (match === undefined) return { ok: false, reason: "unknown-code" };
  if (match.usedAt !== null) return { ok: false, reason: "code-used" };
  if (match.expiresAt <= now) return { ok: false, reason: "code-expired" };
  return { ok: true, code: match };
}

/** How much of a running task a bot posts back. */
export const BOT_REPLY_GRANULARITIES = ["final", "progress", "stream"] as const;
export const botReplyGranularitySchema = z.enum(BOT_REPLY_GRANULARITIES);
export type BotReplyGranularity = z.infer<typeof botReplyGranularitySchema>;

/**
 * One configured bot (a WeChat iLink login or a Feishu app). Holds no secret: `credentialRef`
 * names the sealed-store entry that holds the bot token or app secret.
 */
export const botAccountSchema = z
  .object({
    id: idSchema,
    platform: botPlatformSchema,
    label: labelSchema,
    enabled: z.boolean(),
    replyGranularity: botReplyGranularitySchema,
    /** Workspaces this bot may reach at all; each binding narrows further. */
    workspaces: z.array(z.string().min(1).max(4_096)).max(BOT_CHANNEL_MAX_WORKSPACES_PER_BINDING),
    /** Models a sender may switch between from chat; empty means the desktop default only. */
    allowedModels: z.array(z.string().min(1).max(256)).max(32),
    credentialRef: z.string().min(1).max(256),
    createdAt: epochSchema,
  })
  .strict();
export type BotAccount = z.infer<typeof botAccountSchema>;

/**
 * Run modes a chat may select. Both stay at or below Ask before changes: `ask` is build mode with
 * approvals, `plan` is plan-only. Full access is not selectable from chat.
 */
export const BOT_CHAT_RUN_MODES = ["ask", "plan"] as const;
export type BotChatRunMode = (typeof BOT_CHAT_RUN_MODES)[number];

export type BotCommand =
  | { kind: "help" }
  | { kind: "status" }
  | { kind: "bind"; code: string }
  | { kind: "new"; text: string }
  | { kind: "project"; name: string | null }
  | { kind: "model"; name: string | null }
  | { kind: "mode"; mode: BotChatRunMode | null; requested: string }
  | { kind: "approve" | "deny"; code: string }
  | { kind: "task"; text: string }
  | { kind: "unknown"; command: string };

/** Parses one chat line. Plain text is a task; a leading slash is a command. */
export function parseBotCommand(text: string): BotCommand {
  const trimmed = text.trim();
  const match = /^\/([a-z]+)(?:\s+([\s\S]*))?$/iu.exec(trimmed);
  if (!match) return { kind: "task", text: trimmed };
  const command = (match[1] ?? "").toLowerCase();
  const argument = (match[2] ?? "").trim();
  switch (command) {
    case "help":
      return { kind: "help" };
    case "status":
      return { kind: "status" };
    case "bind":
      return { kind: "bind", code: argument };
    case "new":
      return argument ? { kind: "new", text: argument } : { kind: "unknown", command };
    case "project":
      return { kind: "project", name: argument || null };
    case "model":
      return { kind: "model", name: argument || null };
    case "mode": {
      const requested = argument.toLowerCase();
      const mode = (BOT_CHAT_RUN_MODES as readonly string[]).includes(requested) ? (requested as BotChatRunMode) : null;
      return { kind: "mode", mode, requested };
    }
    case "approve":
    case "deny":
      return { kind: command, code: argument };
    default:
      return { kind: "unknown", command };
  }
}

/** The task input for a chat run mode. Neither mode can widen past Ask before changes. */
export function botTaskInputForMode(text: string, mode: BotChatRunMode): { text: string; mode: "build"; planEnabled: boolean } {
  return { text, mode: "build", planEnabled: mode === "plan" };
}

export const BOT_HELP_TEXT = [
  "Orvlet bot commands:",
  "/status - current project, model, mode and running task",
  "/new <task> - start a new task",
  "/project [name] - list or switch the allowed projects",
  "/model [name] - list or switch the allowed models",
  "/mode ask|plan - Ask before changes, or plan only",
  "/approve <code>, /deny <code> - answer a pending approval",
  "Any other message starts a task in the current project.",
].join("\n");
