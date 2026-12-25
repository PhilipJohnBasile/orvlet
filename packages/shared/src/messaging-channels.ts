// Runtime-validated messages for messaging channels (specs/messaging-channels.md): the state the
// Settings page reads (never a token), the Settings commands, and the requests Main relays to a
// window's renderer with their answers. Main owns the connectors; it never owns task state.
import { z } from "zod";
import { remoteControlTaskDetailReportSchema } from "./remoteControl.js";

export const MESSAGING_PLATFORMS = ["telegram", "slack", "discord", "teams", "wechat", "feishu"] as const;
export const messagingPlatformSchema = z.enum(MESSAGING_PLATFORMS);
export type MessagingPlatform = z.infer<typeof messagingPlatformSchema>;

export const MESSAGING_PLATFORM_LABELS: Readonly<Record<MessagingPlatform, string>> = {
  telegram: "Telegram",
  slack: "Slack",
  discord: "Discord",
  teams: "Microsoft Teams",
  wechat: "WeChat",
  feishu: "Feishu",
};

/** Platforms whose channel needs a second token field (Slack's app-level token, Teams' and Feishu's App ID). */
export function messagingPlatformNeedsAppToken(platform: MessagingPlatform): boolean {
  return platform === "slack" || platform === "teams" || platform === "feishu";
}

/** Platforms whose token comes from a login in Settings instead of a pasted value (WeChat's QR login, row 1620). */
export function messagingPlatformUsesLogin(platform: MessagingPlatform): boolean {
  return platform === "wechat";
}

/** At most this many models an owner may allow a chat to choose (row 1620). */
export const MESSAGING_CHANNELS_MAX_CHAT_MODELS = 20;
/** At most this many projects besides the default an owner may let a chat choose (row 1620). */
export const MESSAGING_CHANNELS_MAX_CHAT_WORKSPACES = 20;

export const MESSAGING_CHANNELS_MAX_CHANNELS = 10;
export const MESSAGING_CHANNELS_MAX_SENDERS = 50;
export const MESSAGING_CHANNELS_MAX_LINKS = 200;
export const MESSAGING_CHANNELS_MAX_IGNORED = 20;
export const MESSAGING_CHANNELS_MAX_MESSAGE_CHARS = 8_000;
export const MESSAGING_CHANNELS_MAX_NAME_CHARS = 60;
export const MESSAGING_CHANNELS_MAX_LABEL_CHARS = 100;
/** How long Main waits for a window's answer. */
export const MESSAGING_CHANNELS_WINDOW_TIMEOUT_MS = 20_000;

const idSchema = z.string().min(1).max(128);
const senderIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  // iLink user ids carry an "@" (`…@im.wechat`, row 1620).
  .regex(/^[A-Za-z0-9_.:@-]+$/u, "A sender id has letters, digits, dots, colons, at signs, dashes or underscores.");
const labelSchema = z.string().max(MESSAGING_CHANNELS_MAX_LABEL_CHARS);
const tokenSchema = z
  .string()
  .trim()
  .min(8, "The token is too short.")
  .max(512, "The token is too long.")
  .regex(/^\S+$/u, "The token cannot contain spaces.");

export const messagingChannelSenderSchema = z
  .object({ id: senderIdSchema, label: labelSchema, addedAt: z.number().int().nonnegative() })
  .strict();
export type MessagingChannelSender = z.infer<typeof messagingChannelSenderSchema>;

/** The project a new task from the chat starts in: its workspace key and a label. */
export const messagingChannelWorkspaceSchema = z
  .object({ key: z.string().min(1).max(4_096), label: z.string().max(200) })
  .strict();
export type MessagingChannelWorkspace = z.infer<typeof messagingChannelWorkspaceSchema>;

/** A model the owner allowed a chat to choose with `/model` (row 1620). */
export const messagingChannelChatModelSchema = z
  .object({ provider: z.string().min(1).max(200), model: z.string().min(1).max(300), label: z.string().max(200) })
  .strict();
export type MessagingChannelChatModel = z.infer<typeof messagingChannelChatModelSchema>;

/**
 * How a channel sends an answer (row 1620): `stream` edits one message in place as it streams (a
 * platform without edits sends each message once when the turn pauses or settles), `progress`
 * sends each assistant message once when it is complete, `final` sends only when the turn pauses
 * or settles. Absent = `stream`.
 */
export const messagingChannelReplyGranularitySchema = z.enum(["stream", "progress", "final"]);
export type MessagingChannelReplyGranularity = z.infer<typeof messagingChannelReplyGranularitySchema>;

/** A channel's non-secret settings, as stored. */
export const messagingChannelConfigSchema = z
  .object({
    id: idSchema,
    platform: messagingPlatformSchema,
    name: z.string().trim().min(1).max(MESSAGING_CHANNELS_MAX_NAME_CHARS),
    enabled: z.boolean(),
    approveFromChat: z.boolean(),
    defaultWorkspace: messagingChannelWorkspaceSchema.nullable(),
    allowedSenders: z.array(messagingChannelSenderSchema).max(MESSAGING_CHANNELS_MAX_SENDERS),
    createdAt: z.number().int().nonnegative(),
    /** The models a chat may choose with `/model`; absent = none (row 1620). */
    chatModels: z.array(messagingChannelChatModelSchema).max(MESSAGING_CHANNELS_MAX_CHAT_MODELS).optional(),
    /** Whether a chat may switch to plan mode with `/mode plan`; absent = off (row 1620). */
    chatPlanMode: z.boolean().optional(),
    /** How answers are sent; absent = `stream` (row 1620). */
    replyGranularity: messagingChannelReplyGranularitySchema.optional(),
    /** Projects besides the default a chat may choose with `/project`; absent = none (row 1620). */
    chatWorkspaces: z.array(messagingChannelWorkspaceSchema).max(MESSAGING_CHANNELS_MAX_CHAT_WORKSPACES).optional(),
  })
  .strict();
export type MessagingChannelConfig = z.infer<typeof messagingChannelConfigSchema>;

export const messagingChannelConnectionSchema = z.enum(["off", "connecting", "connected", "reconnecting", "stopped"]);
export type MessagingChannelConnection = z.infer<typeof messagingChannelConnectionSchema>;

export const messagingChannelStatusSchema = z
  .object({
    connection: messagingChannelConnectionSchema,
    botName: labelSchema.optional(),
    connectedAt: z.number().int().nonnegative().optional(),
    reconnectAt: z.number().int().nonnegative().optional(),
    lastError: z.string().max(300).optional(),
    lastErrorAt: z.number().int().nonnegative().optional(),
  })
  .strict();
export type MessagingChannelStatus = z.infer<typeof messagingChannelStatusSchema>;

export const messagingChannelIgnoredSchema = z
  .object({
    senderId: z.string().max(64),
    label: labelSchema,
    reason: z.enum(["notAllowed", "notDirect"]),
    at: z.number().int().nonnegative(),
  })
  .strict();
export type MessagingChannelIgnored = z.infer<typeof messagingChannelIgnoredSchema>;

export const messagingChannelPairingSchema = z
  .object({
    expiresAt: z.number().int().nonnegative(),
    codesIssued: z.number().int().nonnegative(),
    wrongCodes: z.number().int().nonnegative(),
  })
  .strict();
export type MessagingChannelPairing = z.infer<typeof messagingChannelPairingSchema>;

/**
 * A WeChat QR login in progress or just finished (row 1620). `qrText` is the login link the phone
 * scans (drawn as a QR code in Settings); it is not a secret and never carries the bot token.
 */
export const messagingChannelLoginSchema = z
  .object({
    status: z.enum(["requesting", "waiting", "scanned", "confirmed", "expired", "failed", "cancelled"]),
    qrText: z.string().max(2_048).optional(),
    expiresAt: z.number().int().nonnegative(),
    message: z.string().max(300).optional(),
  })
  .strict();
export type MessagingChannelLogin = z.infer<typeof messagingChannelLoginSchema>;

/** What Settings sees of a channel: never the token, only whether one is saved. */
export const messagingChannelViewSchema = messagingChannelConfigSchema
  .extend({
    hasToken: z.boolean(),
    status: messagingChannelStatusSchema,
    pairing: messagingChannelPairingSchema.nullable(),
    ignored: z.array(messagingChannelIgnoredSchema).max(MESSAGING_CHANNELS_MAX_IGNORED),
    /** The WeChat login, when one runs or just ended (memory only, row 1620). */
    login: messagingChannelLoginSchema.nullable().optional(),
  })
  .strict();
export type MessagingChannelView = z.infer<typeof messagingChannelViewSchema>;

/** Enrolled cross-channel continuity summaries (row 1524): no package text, tokens or message text. */
export const messagingChannelsHandoffStateSchema = z
  .object({
    enrollments: z
      .array(
        z
          .object({
            id: idSchema,
            channelId: idSchema,
            chatId: z.string().min(1).max(512),
            role: z.enum(["participant", "human-destination"]),
            taskId: idSchema,
            workspace: z.string().min(1).max(4_096),
            contextPermission: z.enum(["none", "reviewed-only"]),
            enrolledAt: z.number().int().nonnegative(),
            revokedAt: z.number().int().nonnegative().nullable(),
          })
          .strict(),
      )
      .max(512),
    handoffs: z
      .array(
        z
          .object({
            id: idSchema,
            taskId: idSchema,
            destinationEnrollmentId: idSchema,
            status: z.enum(["awaiting-acknowledgment", "acknowledged"]),
            createdAt: z.number().int().nonnegative(),
            deliveredAt: z.number().int().nonnegative().nullable(),
            acknowledgedAt: z.number().int().nonnegative().nullable(),
          })
          .strict(),
      )
      .max(512),
    outcomes: z
      .array(
        z
          .object({
            at: z.number().int().nonnegative(),
            kind: z.enum(["enrolled", "enrollment-revoked", "joined", "refused", "handoff-delivered", "handoff-acknowledged"]),
            detail: z.string().max(512),
          })
          .strict(),
      )
      .max(2048),
    refusals: z
      .array(
        z
          .object({
            at: z.number().int().nonnegative(),
            action: z.enum(["enroll", "link", "retain", "handoff", "acknowledge"]),
            reason: z.string().max(512),
          })
          .strict(),
      )
      .max(2048),
  })
  .strict();
export type MessagingChannelsHandoffState = z.infer<typeof messagingChannelsHandoffStateSchema>;

export const messagingChannelsStateSchema = z
  .object({
    channels: z.array(messagingChannelViewSchema).max(MESSAGING_CHANNELS_MAX_CHANNELS),
    /** Set when the stored file could not be read or the keychain is unavailable. */
    problem: z.string().max(300).optional(),
    /** Enrollment and handoff summaries, when the handoff registry is configured (row 1524). */
    handoff: messagingChannelsHandoffStateSchema.optional(),
  })
  .strict();
export type MessagingChannelsState = z.infer<typeof messagingChannelsStateSchema>;

const tokensShape = { botToken: tokenSchema, appToken: tokenSchema.optional() };

/** Settings → Main. Tokens travel only in `add` and `setToken`, and are never sent back. */
export const messagingChannelsCommandSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("add"),
      platform: messagingPlatformSchema,
      name: z.string().trim().min(1).max(MESSAGING_CHANNELS_MAX_NAME_CHARS),
      // WeChat has no token to paste: its token comes from the QR login (row 1620). Main checks
      // per platform which fields are required.
      botToken: tokenSchema.optional(),
      appToken: tokenSchema.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("update"),
      channelId: idSchema,
      name: z.string().trim().min(1).max(MESSAGING_CHANNELS_MAX_NAME_CHARS).optional(),
      enabled: z.boolean().optional(),
      approveFromChat: z.boolean().optional(),
      defaultWorkspace: messagingChannelWorkspaceSchema.nullable().optional(),
      chatModels: z.array(messagingChannelChatModelSchema).max(MESSAGING_CHANNELS_MAX_CHAT_MODELS).optional(),
      chatPlanMode: z.boolean().optional(),
      replyGranularity: messagingChannelReplyGranularitySchema.optional(),
      chatWorkspaces: z.array(messagingChannelWorkspaceSchema).max(MESSAGING_CHANNELS_MAX_CHAT_WORKSPACES).optional(),
    })
    .strict(),
  z.object({ type: z.literal("setToken"), channelId: idSchema, ...tokensShape }).strict(),
  /** Starts (or restarts) the WeChat QR login of this channel (row 1620). */
  z.object({ type: z.literal("startLogin"), channelId: idSchema }).strict(),
  z.object({ type: z.literal("cancelLogin"), channelId: idSchema }).strict(),
  z.object({ type: z.literal("remove"), channelId: idSchema }).strict(),
  z.object({ type: z.literal("reconnect"), channelId: idSchema }).strict(),
  z.object({ type: z.literal("startPairing"), channelId: idSchema }).strict(),
  z.object({ type: z.literal("cancelPairing"), channelId: idSchema }).strict(),
  z.object({ type: z.literal("confirmPairing"), channelId: idSchema, code: z.string().trim().min(1).max(16) }).strict(),
  z.object({ type: z.literal("addSender"), channelId: idSchema, senderId: senderIdSchema, label: labelSchema.optional() }).strict(),
  z.object({ type: z.literal("removeSender"), channelId: idSchema, senderId: z.string().min(1).max(64) }).strict(),
  /**
   * A one-use code an allowed chat sends as `/link <code>` to continue this task
   * (specs/channel-context-link.row1373.md). `workspace` is the task's workspace key.
   */
  z.object({ type: z.literal("createContextLink"), taskId: idSchema, workspace: z.string().min(1).max(4_096) }).strict(),
  // Enrolled cross-channel continuity with acknowledged handoff (row 1524). The acknowledgment
  // token travels only in `acknowledgeHandoff`, from the enrolled destination back to Main.
  z
    .object({
      type: z.literal("enrollChat"),
      channelId: idSchema,
      chatId: z.string().min(1).max(512),
      senderId: senderIdSchema,
      role: z.enum(["participant", "human-destination"]),
      taskId: idSchema,
      workspace: z.string().min(1).max(4_096),
      contextPermission: z.enum(["none", "reviewed-only"]),
    })
    .strict(),
  z.object({ type: z.literal("revokeEnrollment"), enrollmentId: idSchema }).strict(),
  z
    .object({
      type: z.literal("triggerHandoff"),
      taskId: idSchema,
      workspace: z.string().min(1).max(4_096),
      destinationEnrollmentId: idSchema,
      reviewedPackage: z.string().min(1).max(64_000),
    })
    .strict(),
  z
    .object({
      type: z.literal("acknowledgeHandoff"),
      handoffId: idSchema,
      enrollmentId: idSchema,
      ackToken: z.string().min(1).max(512),
    })
    .strict(),
]);
export type MessagingChannelsCommand = z.infer<typeof messagingChannelsCommandSchema>;

/** A link code issued by `createContextLink`; shown once in Settings, never logged. */
export interface MessagingChannelContextLink {
  code: string;
  expiresAt: number;
}

export type MessagingChannelsCommandResult =
  | { ok: true; state: MessagingChannelsState; message?: string; contextLink?: MessagingChannelContextLink }
  | { ok: false; state: MessagingChannelsState; message: string };

// ── Main ↔ window ──

export const messagingChannelsWindowMethodSchema = z.enum(["task.start", "task.send", "task.answer", "task.link"]);
export type MessagingChannelsWindowMethod = z.infer<typeof messagingChannelsWindowMethodSchema>;

const taskTextSchema = z.string().min(1).max(MESSAGING_CHANNELS_MAX_MESSAGE_CHARS * 2);

export const messagingChannelsParamsSchemas = {
  "task.start": z
    .object({
      workspace: z.string().min(1).max(4_096),
      text: taskTextSchema,
      /** A model from the channel's owner allowlist, chosen in the chat with `/model` (row 1620). */
      model: z.object({ provider: z.string().min(1).max(200), model: z.string().min(1).max(300) }).strict().optional(),
      /** Plan mode chosen with `/mode plan` (row 1620); the mode itself is always Ask before changes. */
      planEnabled: z.boolean().optional(),
    })
    .strict(),
  "task.send": z.object({ taskId: idSchema, text: taskTextSchema, planEnabled: z.boolean().optional() }).strict(),
  "task.answer": z
    .object({ taskId: idSchema, interactionId: z.string().min(1).max(512), action: z.enum(["approve", "deny"]) })
    .strict(),
  /** Whether this window holds the exact task in the exact workspace (a chat joins it). */
  "task.link": z.object({ taskId: idSchema, workspace: z.string().min(1).max(4_096) }).strict(),
} as const;

export const messagingChannelsResultSchemas = {
  "task.start": z.object({ taskId: idSchema }).strict(),
  /** The last conversation row id when the follow-up was sent (-1 when there was none). */
  "task.send": z.object({ baselineItemId: z.number().int() }).strict(),
  "task.answer": z
    .object({ outcome: z.enum(["done", "stale", "refused", "failed"]), message: z.string().max(300).optional() })
    .strict(),
  "task.link": z.object({ taskId: idSchema }).strict(),
} as const;

export const messagingChannelsErrorCodeSchema = z.enum(["not_found", "busy", "refused", "unavailable", "invalid_params"]);
export type MessagingChannelsErrorCode = z.infer<typeof messagingChannelsErrorCodeSchema>;
export const messagingChannelsErrorSchema = z
  .object({ code: messagingChannelsErrorCodeSchema, message: z.string().max(300) })
  .strict();
export type MessagingChannelsError = z.infer<typeof messagingChannelsErrorSchema>;

export function messagingChannelsError(code: MessagingChannelsErrorCode, message: string): MessagingChannelsError {
  return { code, message };
}

export const messagingChannelsWindowRequestSchema = z
  .object({ requestId: z.string().min(1).max(128), method: messagingChannelsWindowMethodSchema, params: z.unknown() })
  .strict();
export type MessagingChannelsWindowRequest = z.infer<typeof messagingChannelsWindowRequestSchema>;

export const messagingChannelsWindowResponseSchema = z.union([
  z.object({ requestId: z.string().min(1).max(128), ok: z.literal(true), result: z.unknown() }).strict(),
  z.object({ requestId: z.string().min(1).max(128), ok: z.literal(false), error: messagingChannelsErrorSchema }).strict(),
]);
export type MessagingChannelsWindowResponse = z.infer<typeof messagingChannelsWindowResponseSchema>;

/** Main → window: whether any channel is connected, and the tasks whose replies stream to a chat. */
export const messagingChannelsWindowStateSchema = z
  .object({ active: z.boolean(), watchedTaskIds: z.array(idSchema).max(64) })
  .strict();
export type MessagingChannelsWindowState = z.infer<typeof messagingChannelsWindowStateSchema>;

/** Window → Main: the bounded remote-control projection of a watched task. */
export const messagingChannelsTaskReportSchema = remoteControlTaskDetailReportSchema;
export type MessagingChannelsTaskReport = z.infer<typeof messagingChannelsTaskReportSchema>;
