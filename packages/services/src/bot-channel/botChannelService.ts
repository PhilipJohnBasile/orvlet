// Bot channel service (specs/bot-channel.md, row 1620): routes one owner-paired WeChat/Feishu bot
// message into the task flow and the reply back out, over two injected ports. `transport` is the
// platform seam (a recording fake in tests; no real connector exists yet). `taskPort` is the
// bounded stand-in for the messaging-channels window relay (task.start -> createSession through a
// window's conversation provider); wiring it to the real Host surface is Main work this slice does
// not fake. The input handed to the port is always `botTaskInput`, so the Ask-before-changes cap,
// tool approvals and admission ordering downstream are untouched.
import {
  BOT_CHANNEL_MAX_BINDINGS,
  BOT_CHANNEL_MAX_REPLY_CHARS,
  botChannelStoreSchema,
  botTaskInput,
  decideBotAdmission,
  parseBotInbound,
  type BotBinding,
  type BotChannelStore,
  type BotOutbound,
  type BotPlatform,
  type BotRefusalReason,
} from "@orvlet/shared";

/** Delivers one outbound envelope to the platform; returns the platform message reference. */
export interface BotChannelTransport {
  send(reply: BotOutbound): Promise<{ messageRef: string }>;
}

export interface BotChannelTaskRequest {
  workspace: string;
  platform: BotPlatform;
  conversationId: string;
  input: ReturnType<typeof botTaskInput>;
}

export type BotChannelTaskResult =
  | { outcome: "started"; taskId: string; replyText?: string }
  | { outcome: "refused"; message: string };

/** Starts a task for an admitted message. The real implementation is the window relay. */
export interface BotChannelTaskPort {
  startTask(request: BotChannelTaskRequest): Promise<BotChannelTaskResult>;
}

export type BotChannelOutcome =
  | { kind: "started"; taskId: string; replyDelivered: boolean }
  | { kind: "refused"; reason: BotRefusalReason }
  | { kind: "rejected"; message: string }
  | { kind: "oversized"; replied: boolean }
  | { kind: "malformed" };

const OVERSIZED_REPLY = "That message is too long. Please send a shorter message (up to 8,000 characters).";
const STARTED_REPLY = "Started a task in Orvlet.";
const TASK_FAILED_REPLY = "Orvlet could not start the task. Try again in Orvlet.";

export interface BotChannelService {
  pairBinding(input: {
    id: string;
    platform: BotPlatform;
    senderId: string;
    label: string;
    workspaces: readonly string[];
    expiresAt?: number | null;
  }): BotBinding;
  revokeBinding(id: string): boolean;
  listBindings(): readonly BotBinding[];
  storeSnapshot(): BotChannelStore;
  restoreStore(store: unknown): boolean;
  handleRaw(raw: unknown, options?: { workspace?: string }): Promise<BotChannelOutcome>;
}

export function createBotChannelService(deps: {
  transport: BotChannelTransport;
  taskPort: BotChannelTaskPort;
  /** Clock, injected so behaviour is deterministic in tests. Defaults to `Date.now`. */
  now?: () => number;
}): BotChannelService {
  const now = deps.now ?? Date.now;
  let bindings: BotBinding[] = [];

  async function trySend(reply: BotOutbound): Promise<boolean> {
    try {
      // Reply text from the task port is bounded to the outbound cap before it leaves.
      await deps.transport.send({ ...reply, text: reply.text.slice(0, BOT_CHANNEL_MAX_REPLY_CHARS) || STARTED_REPLY });
      return true;
    } catch {
      return false;
    }
  }

  return {
    pairBinding(input) {
      const binding: BotBinding = {
        id: input.id,
        platform: input.platform,
        senderId: input.senderId,
        label: input.label,
        pairedAt: now(),
        expiresAt: input.expiresAt ?? null,
        revokedAt: null,
        workspaces: [...input.workspaces],
      };
      // Re-pairing the same platform sender replaces its record (fresh expiry, revocation cleared).
      bindings = bindings.filter((b) => !(b.platform === binding.platform && b.senderId === binding.senderId));
      bindings.push(binding);
      if (bindings.length > BOT_CHANNEL_MAX_BINDINGS) bindings = bindings.slice(-BOT_CHANNEL_MAX_BINDINGS);
      return binding;
    },

    revokeBinding(id) {
      const binding = bindings.find((b) => b.id === id);
      if (binding === undefined) return false;
      binding.revokedAt = now();
      return true;
    },

    listBindings() {
      return bindings.map((b) => ({ ...b, workspaces: [...b.workspaces] }));
    },

    storeSnapshot() {
      return botChannelStoreSchema.parse({ version: 1, bindings });
    },

    restoreStore(store) {
      const parsed = botChannelStoreSchema.safeParse(store);
      if (!parsed.success) return false;
      bindings = parsed.data.bindings.map((b) => ({ ...b, workspaces: [...b.workspaces] }));
      return true;
    },

    async handleRaw(raw, options) {
      const parsed = parseBotInbound(raw);
      if (!parsed.ok) {
        if (parsed.kind === "malformed") return { kind: "malformed" };
        // Oversized: refuse in place only when the sender is admitted; a stranger gets no reply.
        const { envelope } = parsed;
        const admission = decideBotAdmission(
          { ...envelope, text: "x" },
          bindings,
          now(),
          options?.workspace,
        );
        if (!admission.admitted) return { kind: "oversized", replied: false };
        const replied = await trySend({
          platform: envelope.platform,
          conversationId: envelope.conversationId,
          text: OVERSIZED_REPLY,
          replyToMessageId: envelope.messageId,
        });
        return { kind: "oversized", replied };
      }

      const message = parsed.message;
      const admission = decideBotAdmission(message, bindings, now(), options?.workspace);
      if (!admission.admitted) return { kind: "refused", reason: admission.reason };
      // workspace is non-null here: admission refuses when no allowed workspace applies.
      const workspace = admission.workspace ?? "";

      let result: BotChannelTaskResult;
      try {
        result = await deps.taskPort.startTask({
          workspace,
          platform: message.platform,
          conversationId: message.conversationId,
          input: botTaskInput(message.text),
        });
      } catch {
        // The thrown text may carry internals; chat only ever hears the fixed message.
        await trySend({
          platform: message.platform,
          conversationId: message.conversationId,
          text: TASK_FAILED_REPLY,
          replyToMessageId: message.messageId,
        });
        return { kind: "rejected", message: TASK_FAILED_REPLY };
      }

      if (result.outcome === "refused") {
        await trySend({
          platform: message.platform,
          conversationId: message.conversationId,
          text: result.message,
          replyToMessageId: message.messageId,
        });
        return { kind: "rejected", message: result.message };
      }

      const replyDelivered = await trySend({
        platform: message.platform,
        conversationId: message.conversationId,
        text: result.replyText ?? STARTED_REPLY,
        replyToMessageId: message.messageId,
      });
      return { kind: "started", taskId: result.taskId, replyDelivered };
    },
  };
}
