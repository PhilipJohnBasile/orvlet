// Fork or resume at an earlier message with a drop guard (row 1880, specs/acp.md "Fork or resume
// at an earlier message"). The caller names the point to keep (`atMessageId`, or `throughTurn` for
// "keep that whole turn") and the turns it expects to drop. A turn is a real, visible user message
// and the messages after it up to the next one. The cut is allowed only when the turns that lose a
// message are exactly the declared ones; anything else is refused with the reason, and nothing is
// copied. Nothing is ever deleted: the cut only decides what the new session starts with.
import type { MessageWithParts, SessionId, TraceContext } from "../deps.js";

export interface SessionTurnSummary {
  /** The id of the turn's user message. */
  turnId: string;
  /** First characters of the user's text. */
  preview: string;
  messageIds: string[];
}

export interface ForkDropGuardRequest {
  atMessageId?: string;
  throughTurn?: string;
  /** The turns the caller expects the new session to lack (fully or in part). */
  expectDrop: { turnIds: readonly string[] };
}

export type ForkDropGuardRefusalCode =
  | "bad_target"
  | "unknown_message"
  | "unknown_turn"
  | "unexpected_drop"
  | "expected_drop_missing"
  | "nothing_to_keep";

export interface ForkDropGuardRefusal {
  ok: false;
  code: ForkDropGuardRefusalCode;
  message: string;
  /** Turns that would lose a message but were not declared. */
  undeclaredTurnIds?: string[];
  /** Declared turns that would lose nothing. */
  untouchedTurnIds?: string[];
}

export interface ForkDropGuardPlan {
  ok: true;
  keptMessages: MessageWithParts[];
  keptMessageIds: string[];
  droppedMessageIds: string[];
  droppedTurnIds: string[];
  /** The last kept message: the point the new session continues from. */
  targetMessageId: string;
}

const PREAMBLE_TURN = "(before the first turn)";

function isRealVisibleUserMessage(message: MessageWithParts): boolean {
  return (
    message.info.role === "user" &&
    message.info.synthetic !== true &&
    message.info.visibility !== "model-only" &&
    !message.info.source &&
    !message.info.summary
  );
}

function previewOf(message: MessageWithParts): string {
  const text = message.parts
    .filter((part): part is Extract<typeof part, { type: "text" }> => part.type === "text")
    .map((part) => part.text)
    .join(" ")
    .replace(/\s+/gu, " ")
    .trim();
  return text.length <= 80 ? text : `${text.slice(0, 79)}…`;
}

/** The turns of the active transcript, oldest first. */
export function summarizeSessionTurns(messages: readonly MessageWithParts[]): SessionTurnSummary[] {
  const turns: SessionTurnSummary[] = [];
  for (const message of messages) {
    if (isRealVisibleUserMessage(message)) {
      turns.push({ turnId: String(message.info.id), preview: previewOf(message), messageIds: [String(message.info.id)] });
    } else if (turns.length > 0) {
      turns.at(-1)!.messageIds.push(String(message.info.id));
    }
  }
  return turns;
}

function turnIdOfEachMessage(messages: readonly MessageWithParts[]): Map<string, string> {
  const owner = new Map<string, string>();
  let current = PREAMBLE_TURN;
  for (const message of messages) {
    if (isRealVisibleUserMessage(message)) current = String(message.info.id);
    owner.set(String(message.info.id), current);
  }
  return owner;
}

export function planForkDropGuard(
  messages: readonly MessageWithParts[],
  request: ForkDropGuardRequest,
): ForkDropGuardPlan | ForkDropGuardRefusal {
  const named = [request.atMessageId, request.throughTurn].filter((value) => value !== undefined);
  if (named.length !== 1) {
    return { ok: false, code: "bad_target", message: "Name exactly one point to keep: atMessageId or throughTurn." };
  }
  const owner = turnIdOfEachMessage(messages);
  let lastKept: number;
  if (request.atMessageId !== undefined) {
    lastKept = messages.findIndex((message) => String(message.info.id) === request.atMessageId);
    if (lastKept < 0) {
      return { ok: false, code: "unknown_message", message: `The session has no message ${request.atMessageId}.` };
    }
  } else {
    const turn = summarizeSessionTurns(messages).find((candidate) => candidate.turnId === request.throughTurn);
    if (!turn) return { ok: false, code: "unknown_turn", message: `The session has no turn ${request.throughTurn}.` };
    lastKept = messages.findIndex((message) => String(message.info.id) === turn.messageIds.at(-1));
  }
  const keptMessages = messages.slice(0, lastKept + 1);
  const dropped = messages.slice(lastKept + 1);
  if (keptMessages.length === 0) {
    return { ok: false, code: "nothing_to_keep", message: "The cut would leave the new session empty." };
  }
  const droppedTurnIds = [...new Set(dropped.map((message) => owner.get(String(message.info.id))!))];
  const declared = new Set(request.expectDrop.turnIds);
  const undeclared = droppedTurnIds.filter((turnId) => !declared.has(turnId));
  const untouched = [...declared].filter((turnId) => !droppedTurnIds.includes(turnId));
  if (undeclared.length > 0) {
    const counts = undeclared.map((turnId) => {
      const count = dropped.filter((message) => owner.get(String(message.info.id)) === turnId).length;
      return `${turnId} (${count} ${count === 1 ? "message" : "messages"})`;
    });
    return {
      ok: false,
      code: "unexpected_drop",
      message: `Refused: the cut would also drop ${undeclared.length === 1 ? "turn" : "turns"} ${counts.join(", ")} that ${undeclared.length === 1 ? "was" : "were"} not declared in expectDrop. Nothing was copied.`,
      undeclaredTurnIds: undeclared,
    };
  }
  if (untouched.length > 0) {
    return {
      ok: false,
      code: "expected_drop_missing",
      message: `Refused: expectDrop names ${untouched.length === 1 ? "turn" : "turns"} ${untouched.join(", ")} that the cut keeps. Nothing was copied.`,
      untouchedTurnIds: untouched,
    };
  }
  return {
    ok: true,
    keptMessages: [...keptMessages],
    keptMessageIds: keptMessages.map((message) => String(message.info.id)),
    droppedMessageIds: dropped.map((message) => String(message.info.id)),
    droppedTurnIds,
    targetMessageId: String(keptMessages.at(-1)!.info.id),
  };
}

/** Options of a guarded fork at an earlier message (row 1880). */
export interface ForkAtMessageGuardedOptions {
  atMessageId?: string;
  throughTurn?: string;
  expectDrop: { turnIds: readonly string[] };
  forkedSessionId?: SessionId;
  sourceCommandId: string;
  traceContext?: TraceContext;
}
