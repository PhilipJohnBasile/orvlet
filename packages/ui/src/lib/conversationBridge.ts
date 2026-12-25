// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3229 (specs/multi-ai-chat.md, "Rooms, Compare and Council on a conversation"): a Room, Compare or Council can start
// from a conversation with its history as input, and its result comes back to that conversation as a quoted note in the
// message box. Pure: nothing here reads a service or sends anything.
import type { ModelComparisonView } from "@orvlet/shared/model-comparisons";
import { formatModelDisplayName } from "@orvlet/shared";
import type { RoomSnapshot } from "@orvlet/shared/model-rooms";
import type { ConversationExportEntry } from "@/lib/conversationExport.js";

/** The history budget. Whole messages only: a message is included in full or left out, newest first. */
export const BRIDGE_HISTORY_CHARS = 12_000;

export interface ConversationSeed {
  /** The text handed to the other AIs, ending with the question. */
  text: string;
  included: number;
  omitted: number;
}

type TextEntry = Extract<ConversationExportEntry, { role: "user" | "assistant" }>;

function isText(entry: ConversationExportEntry): entry is TextEntry {
  return (entry.role === "user" || entry.role === "assistant") && entry.text.trim().length > 0;
}

/**
 * The conversation's user and assistant messages (already redacted and without private shell turns by the export
 * collector), newest first until the budget is spent, then put back in order. The question is never shortened.
 */
export function buildConversationSeed(
  entries: readonly ConversationExportEntry[],
  question: string,
  options: { title?: string; maxChars?: number } = {},
): ConversationSeed {
  const budget = options.maxChars ?? BRIDGE_HISTORY_CHARS;
  const messages = entries.filter(isText);
  const kept: TextEntry[] = [];
  let used = 0;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const entry = messages[index]!;
    const cost = entry.text.length + 16;
    if (kept.length > 0 && used + cost > budget) break;
    if (kept.length === 0 && cost > budget) break;
    kept.unshift(entry);
    used += cost;
  }
  const omitted = messages.length - kept.length;
  const title = options.title?.trim().replace(/\s+/gu, " ").slice(0, 80);
  const lines = [
    `Conversation${title ? ` "${title}"` : ""} so far (${kept.length} of ${messages.length} messages${omitted > 0 ? `; ${omitted} older left out` : ""}):`,
    "",
    ...kept.flatMap((entry) => [`${entry.role === "user" ? "User" : "Assistant"}:`, entry.text.trim(), ""]),
    "Question:",
    question.trim(),
  ];
  return { text: lines.join("\n"), included: kept.length, omitted };
}

const quote = (text: string) =>
  text
    .trim()
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");

/** A Room's result: the verdict or summary when there is one, plus each speaker's last position. */
export function buildRoomBringBack(room: RoomSnapshot): string | null {
  const lines: string[] = [];
  if (room.verdict) lines.push("**Verdict:**", quote(room.verdict), ">");
  const summary = [...room.messages].reverse().find((message) => message.kind === "summary" && message.status === "done" && message.text.trim());
  if (summary) lines.push("**Summary:**", quote(summary.text), ">");
  for (const participant of room.config.participants) {
    const last = [...room.messages]
      .reverse()
      .find((message) => message.kind === "turn" && message.speaker?.kind === "model" && message.speaker.participantId === participant.id && message.text.trim());
    if (last) lines.push(`**${participant.name}:**`, quote(last.text.trim().slice(0, 1_200)), ">");
  }
  if (lines.length === 0) return null;
  return [`Result of the room "${room.config.title}":`, "", ...lines].join("\n").replace(/\n>\s*$/u, "");
}

/** A comparison turn's result: each model's answer and, when the council ran, its verdict. */
export function buildCompareBringBack(comparison: ModelComparisonView, turnId?: string): string | null {
  const turn = turnId ? comparison.turns.find((candidate) => candidate.id === turnId) : comparison.turns.at(-1);
  if (!turn) return null;
  const done = turn.answers.filter((answer) => answer.status === "done" && answer.text.trim());
  const council = turn.council?.status === "done" ? turn.council : undefined;
  if (done.length === 0 && !council) return null;
  const lines: string[] = [];
  if (council) {
    lines.push(`**Council verdict (chair ${formatModelDisplayName(council.chairModel)}):**`);
    if (council.recommendation) lines.push(quote(council.recommendation), ">");
    if (council.consensus) lines.push("**Agreed:**", quote(council.consensus), ">");
    for (const point of council.disagreements ?? []) lines.push(`> - Disagreement: ${point}`);
    if (council.disagreements?.length) lines.push(">");
  }
  for (const answer of done) {
    lines.push(`**${answer.model ? formatModelDisplayName(answer.model) : `Answer ${answer.slot ?? ""}`.trim()}:**`, quote(answer.text.trim().slice(0, 1_200)), ">");
  }
  return [`Result of ${council ? "the council on" : "comparing models on"} "${comparison.title}":`, "", ...lines].join("\n").replace(/\n>\s*$/u, "");
}
