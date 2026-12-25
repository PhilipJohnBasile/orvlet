// Platform reply sinks and inbound runners for the bot channel (specs/bot-channel.md, row 1620).
// Feishu replies are one interactive card per task, replied to the inbound message (inside the
// topic thread for topic messages) and updated in place with PATCH; decisions get their own card.
// WeChat replies are plain messages carrying the conversation's context token; it has no in-place
// update, so "stream" granularity degrades to progress messages.
import {
  buildFeishuDecidedCard,
  buildFeishuDecisionCard,
  buildFeishuReplyCard,
  normalizeFeishuMessage,
  parseFeishuCardDecision,
  type FeishuEventEnvelope,
} from "@orvlet/shared/bot-channel-feishu";
import { normalizeWechatMessage } from "@orvlet/shared/bot-channel-wechat";
import type { BotChannelRouter } from "./botChannelRouter.js";
import type { BotConversationRef, BotReplySink, BotRouterOutcome, BotTaskReplyState } from "./botChannelTypes.js";
import type { FeishuClient } from "./feishuClient.js";
import type { WechatIlinkClient } from "./wechatIlinkClient.js";

export function createFeishuReplySink(client: FeishuClient): BotReplySink {
  return {
    inPlaceUpdates: true,
    async text(ref, text) {
      await client.replyText(ref.messageId, text, ref.inThread);
    },
    async openTaskReply(ref, state) {
      const messageId = await client.replyCard(ref.messageId, buildFeishuReplyCard(state), ref.inThread);
      return {
        update: (next: BotTaskReplyState) => client.patchCard(messageId, buildFeishuReplyCard(next)),
      };
    },
    async decision(ref, decision) {
      const messageId = await client.replyCard(ref.messageId, buildFeishuDecisionCard(decision), ref.inThread);
      return {
        resolved: (outcome: string) => client.patchCard(messageId, buildFeishuDecidedCard({ question: decision.question, outcome })),
      };
    },
  };
}

function wechatTaskText(state: BotTaskReplyState): string {
  const tools = state.tools.length > 0 ? `\n\nTool calls:\n${state.tools.map((tool) => `- ${tool.name}: ${tool.status}`).join("\n")}` : "";
  const head =
    state.status === "running" ? "Orvlet is working." : state.status === "done" ? "" : state.status === "failed" ? "Orvlet stopped with an error." : "The task was cancelled.";
  return [head, state.text].filter(Boolean).join("\n\n") + (state.status === "running" ? tools : "");
}

/** WeChat replies need the context token from the user's latest message; the runner keeps it. */
export function createWechatReplySink(client: WechatIlinkClient, contextTokens: Map<string, string>): BotReplySink {
  const send = async (ref: BotConversationRef, text: string) => {
    const contextToken = contextTokens.get(ref.senderId);
    await client.sendText({ toUserId: ref.senderId, text, ...(contextToken ? { contextToken } : {}) });
  };
  return {
    inPlaceUpdates: false,
    text: send,
    async openTaskReply(ref) {
      let lastSent = "";
      return {
        async update(state) {
          const text = wechatTaskText(state) || "Done.";
          if (text === lastSent) return;
          lastSent = text;
          await send(ref, text);
        },
      };
    },
    async decision(ref, decision) {
      const how = decision.highRisk
        ? `This is high-risk: approve it on the Mac, or reply /deny ${decision.code}.`
        : `Reply /approve ${decision.code} or /deny ${decision.code}.`;
      await send(ref, `Orvlet needs a decision:\n${decision.question}\n${how}`);
      return { resolved: (outcome: string) => send(ref, outcome) };
    },
  };
}

export type BotRunnerState = "running" | "stopped" | "session-expired" | "failed";

/**
 * The WeChat inbound loop: long-poll getupdates, normalize, route. The cursor is persisted through
 * `saveCursor` so a restart resumes without replaying messages. An expired session stops the loop
 * with `session-expired` (the owner logs in again); repeated failures stop it with `failed`. It
 * never retries in the background after it stops.
 */
export async function runWechatChannel(options: {
  client: WechatIlinkClient;
  router: BotChannelRouter;
  contextTokens: Map<string, string>;
  cursor: string;
  saveCursor: (cursor: string) => Promise<void> | void;
  signal: AbortSignal;
  maxConsecutiveFailures?: number;
  failureBackoffMs?: number;
  onOutcome?: (outcome: BotRouterOutcome | { kind: "dropped"; reason: string }) => void;
}): Promise<BotRunnerState> {
  let cursor = options.cursor;
  let failures = 0;
  const maxFailures = options.maxConsecutiveFailures ?? 3;
  while (!options.signal.aborted) {
    let batch;
    try {
      batch = await options.client.getUpdates(cursor, options.signal);
      failures = 0;
    } catch {
      if (options.signal.aborted) break;
      failures += 1;
      if (failures >= maxFailures) return "failed";
      await new Promise((resolve) => setTimeout(resolve, options.failureBackoffMs ?? 2_000));
      continue;
    }
    if (batch.sessionExpired) return "session-expired";
    for (const raw of batch.messages) {
      const normalized = normalizeWechatMessage(raw);
      if (!normalized.ok) {
        options.onOutcome?.({ kind: "dropped", reason: normalized.reason });
        continue;
      }
      if (normalized.contextToken) options.contextTokens.set(normalized.inbound.senderId, normalized.contextToken);
      const outcome = await options.router.handleInbound(normalized.inbound, {
        conversationId: normalized.inbound.conversationId,
        senderId: normalized.inbound.senderId,
        messageId: normalized.inbound.messageId,
        inThread: false,
      });
      options.onOutcome?.(outcome);
    }
    if (batch.cursor !== cursor) {
      cursor = batch.cursor;
      await options.saveCursor(cursor);
    }
  }
  return "stopped";
}

/**
 * The Feishu event handler for the long connection: messages go to the router, decision-card
 * presses become bound approval answers. Duplicate deliveries of one event id are ignored.
 */
export function createFeishuEventHandler(options: {
  router: BotChannelRouter;
  botOpenId: string;
  onOutcome?: (outcome: BotRouterOutcome | { kind: "dropped"; reason: string }) => void;
  maxRememberedEvents?: number;
}): (envelope: FeishuEventEnvelope) => Promise<unknown> {
  const seen: string[] = [];
  const seenSet = new Set<string>();
  const limit = options.maxRememberedEvents ?? 1_000;
  return async (envelope) => {
    const eventId = envelope.header.event_id;
    if (seenSet.has(eventId)) {
      options.onOutcome?.({ kind: "dropped", reason: "duplicate-event" });
      return undefined;
    }
    seenSet.add(eventId);
    seen.push(eventId);
    if (seen.length > limit) seenSet.delete(seen.shift() ?? "");
    if (envelope.header.event_type === "im.message.receive_v1") {
      const normalized = normalizeFeishuMessage(envelope.event, { botOpenId: options.botOpenId });
      if (!normalized.ok) {
        options.onOutcome?.({ kind: "dropped", reason: normalized.reason });
        return undefined;
      }
      const outcome = await options.router.handleInbound(normalized.inbound, {
        conversationId: normalized.inbound.conversationId,
        senderId: normalized.inbound.senderId,
        messageId: normalized.inbound.messageId,
        inThread: normalized.inbound.conversationKind === "topic",
      });
      options.onOutcome?.(outcome);
      return undefined;
    }
    if (envelope.header.event_type === "card.action.trigger") {
      const decision = parseFeishuCardDecision(envelope.event);
      if (!decision.ok) {
        options.onOutcome?.({ kind: "dropped", reason: decision.reason });
        return { toast: { type: "error", content: "This action is not valid." } };
      }
      const outcome = await options.router.handleDecision(decision.operatorOpenId, decision.answer);
      options.onOutcome?.(outcome);
      return outcome.kind === "decision-answered"
        ? { toast: { type: "success", content: "Answer recorded." } }
        : { toast: { type: "error", content: "This decision could not be recorded." } };
    }
    options.onOutcome?.({ kind: "dropped", reason: "unhandled-event" });
    return undefined;
  };
}
