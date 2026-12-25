// Bot channel router ports and outcomes (specs/bot-channel.md, "Router", row 1620).
import type { BotApprovalAnswer, BotRefusalReason, botTaskInputForMode } from "@orvlet/shared";
import type { BotReplyCardStatus, BotToolSummary } from "@orvlet/shared/bot-channel-feishu";

/** Where a reply goes: the inbound message it answers and whether it lives in a topic thread. */
export interface BotConversationRef {
  conversationId: string;
  senderId: string;
  messageId: string;
  inThread: boolean;
}

export interface BotTaskReplyState {
  status: BotReplyCardStatus;
  text: string;
  tools: readonly BotToolSummary[];
}

export interface BotPendingDecision {
  taskId: string;
  interactionId: string;
  code: string;
  question: string;
  highRisk: boolean;
}

/** One reply surface per platform: Feishu cards updated in place, WeChat plain messages. */
export interface BotReplySink {
  readonly inPlaceUpdates: boolean;
  text(ref: BotConversationRef, text: string): Promise<void>;
  /** Opens the task reply (Feishu: one card; WeChat: nothing until there is something to send). */
  openTaskReply(ref: BotConversationRef, state: BotTaskReplyState): Promise<BotTaskReplyHandle>;
  decision(ref: BotConversationRef, decision: BotPendingDecision): Promise<BotDecisionHandle>;
}

export interface BotTaskReplyHandle {
  update(state: BotTaskReplyState): Promise<void>;
}

export interface BotDecisionHandle {
  resolved(outcome: string): Promise<void>;
}

export type BotTaskEvent =
  | { kind: "text"; text: string }
  | { kind: "tool"; toolCallId: string; name: string; status: BotToolSummary["status"] }
  | { kind: "decision"; interactionId: string; code: string; question: string; highRisk: boolean }
  | { kind: "done"; status: "done" | "failed" | "cancelled"; text?: string };

export interface BotSessionPort {
  startTask(request: {
    accountId: string;
    workspace: string;
    model: string | null;
    input: ReturnType<typeof botTaskInputForMode>;
    conversation: BotConversationRef;
  }): Promise<{ outcome: "started"; taskId: string } | { outcome: "refused"; message: string }>;
  status(request: { workspace: string; taskId: string | null }): Promise<string>;
  answerApproval(answer: BotApprovalAnswer): Promise<{ ok: true; outcome: string } | { ok: false; message: string }>;
}

export type BotRouterOutcome =
  | { kind: "ignored"; reason: "account-disabled" }
  | { kind: "refused"; reason: BotRefusalReason }
  | { kind: "bound"; bindingId: string }
  | { kind: "bind-refused"; reason: string }
  | { kind: "command"; command: string }
  | { kind: "started"; taskId: string }
  | { kind: "rejected"; message: string }
  | { kind: "decision-answered"; outcome: string }
  | { kind: "decision-refused"; message: string };

