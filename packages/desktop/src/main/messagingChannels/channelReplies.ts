// Turning a watched task's projection into chat messages (specs/messaging-channels.md,
// "Replies" and "Approvals"). Pure: a turn remembers what the chat has seen; each report yields the
// streamed texts and one-time announcements to send, and whether the turn is over.
import type { RemotePendingRequest, RemoteTaskDetail } from "@orvlet/shared";
import type { ChatToolSummary } from "./channelConnector.js";
import { PAIRING_ALPHABET } from "./channelPairing.js";

export const TURN_TIMEOUT_MS = 30 * 60_000;
/** A settled report counts only after this long unless new assistant text arrived. */
const SETTLE_GRACE_MS = 1_500;

export interface ReplyTurn {
  /** `${channelId}:${chatId}:${taskId}:${startedAt}`, the prefix of every streamed message key. */
  key: string;
  channelId: string;
  chatId: string;
  taskId: string;
  kind: "start" | "followUp";
  /** Conversation rows with an id up to this one existed before the turn. */
  baseline: number;
  startedAt: number;
  sawActive: boolean;
  /** Interaction id → the code a chat answers it with. */
  approvals: Map<string, string>;
  questions: Set<string>;
  ended: boolean;
  /** The sender whose message started or continued the turn (decision cards, row 1620). */
  senderId?: string;
}

/** At most this many tool calls are summarized with one answer. */
const MAX_TOOL_SUMMARIES = 20;

export type ReplyEffect =
  /** `complete`: the assistant message stopped streaming. */
  | { kind: "stream"; key: string; text: string; tools?: ChatToolSummary[]; complete?: true }
  | { kind: "approval"; code: string; request: Extract<RemotePendingRequest, { kind: "approval" }> }
  | { kind: "question" }
  | { kind: "ended"; outcome: "done" | "failed" | "stopped" | "timedOut" };

export function createReplyTurn(input: {
  channelId: string;
  chatId: string;
  taskId: string;
  kind: ReplyTurn["kind"];
  baseline: number;
  startedAt: number;
  senderId?: string;
}): ReplyTurn {
  return {
    ...input,
    key: `${input.channelId}:${input.chatId}:${input.taskId}:${input.startedAt}`,
    sawActive: false,
    approvals: new Map(),
    questions: new Set(),
    ended: false,
  };
}

function newApprovalCode(taken: ReadonlySet<string>, pick: (max: number) => number): string {
  for (;;) {
    let code = "";
    for (let index = 0; index < 3; index += 1) code += PAIRING_ALPHABET[pick(PAIRING_ALPHABET.length)];
    if (!taken.has(code)) return code;
  }
}

/** Advances a turn with the task's latest projection. Mutates the turn; returns what to send. */
export function advanceReplyTurn(
  turn: ReplyTurn,
  detail: RemoteTaskDetail | null,
  now: number,
  pick: (max: number) => number,
  takenCodes: ReadonlySet<string>,
): ReplyEffect[] {
  if (turn.ended) return [];
  const effects: ReplyEffect[] = [];
  if (detail) {
    let newAssistant = false;
    let newUser = false;
    // Tool calls since the previous answer of this turn are summarized with the next answer.
    let tools: ChatToolSummary[] = [];
    for (const item of detail.items) {
      if (item.id <= turn.baseline) continue;
      if (item.kind === "tool") {
        tools.push({ name: item.tool, status: item.status });
      } else if (item.kind === "assistant" && item.text.trim()) {
        newAssistant = true;
        const summary = tools.slice(-MAX_TOOL_SUMMARIES);
        effects.push({
          kind: "stream",
          key: `${turn.key}:${item.id}`,
          text: item.text,
          ...(summary.length > 0 ? { tools: summary } : {}),
          ...(item.streaming ? {} : { complete: true as const }),
        });
        tools = [];
      } else if (item.kind === "user") {
        newUser = true;
      }
    }
    if (detail.status === "running" || detail.status === "approval" || detail.status === "question") turn.sawActive = true;
    const pending = detail.pending;
    // A private command's approval gets no reply code: it is answered on the Mac only.
    if (pending?.kind === "approval" && pending.private !== true && !turn.approvals.has(pending.interactionId)) {
      const code = newApprovalCode(new Set([...takenCodes, ...turn.approvals.values()]), pick);
      turn.approvals.set(pending.interactionId, code);
      effects.push({ kind: "approval", code, request: pending });
    } else if (pending?.kind === "question" && !turn.questions.has(pending.interactionId)) {
      turn.questions.add(pending.interactionId);
      effects.push({ kind: "question" });
    }
    const settled = detail.status === "done" || detail.status === "failed" || detail.status === "stopped";
    const progressed =
      turn.sawActive || newAssistant || (turn.kind === "followUp" && newUser && now - turn.startedAt >= SETTLE_GRACE_MS);
    if (settled && progressed && (newAssistant || now - turn.startedAt >= SETTLE_GRACE_MS)) {
      turn.ended = true;
      effects.push({ kind: "ended", outcome: detail.status as "done" | "failed" | "stopped" });
      return effects;
    }
  }
  if (now - turn.startedAt >= TURN_TIMEOUT_MS) {
    turn.ended = true;
    effects.push({ kind: "ended", outcome: "timedOut" });
  }
  return effects;
}

export function describeApproval(
  request: Extract<RemotePendingRequest, { kind: "approval" }>,
  code: string,
  approveFromChat: boolean,
): string {
  const subject = request.subject ? `\n${request.subject}` : "";
  const head = `Orvlet needs your approval: ${request.title}${subject}`;
  if (!approveFromChat) return `${head}\nApprove it in Orvlet.`;
  if (request.canApprove && !request.needsMac) {
    return `${head}\nReply /approve ${code} to approve once, or /deny ${code}.`;
  }
  return request.canDeny
    ? `${head}\nThis one can only be approved in Orvlet. Reply /deny ${code} to deny it.`
    : `${head}\nThis one can only be answered in Orvlet.`;
}
