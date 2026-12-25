// "Summarize up to here" (specs/partial-compaction.md): compaction that replaces everything before a
// chosen user message with a summary and keeps that message and everything after it verbatim.
//
// The stored conversation and the runtime's in-memory history are matched the way the automatic
// compaction tail is (compact-preservation.ts): by assistant-started rounds counted from the end,
// because assistant messages correspond one to one while synthetic user-side entries do not. The
// chosen message sits at the end of the round of the assistant message before it, so the split
// also counts the user messages from the chosen one to the end of that round.
import type { CompactPreservedSegment, MessageId, SessionId, SessionStorePort } from "@orvlet/contracts";
import { isCompactPreservableSessionMessage } from "../../agent/compact-session.js";
import { activeSessionMessages } from "../../agent/session-history-hydrator.js";
import { cloneRuntimeMessageEntry, isRuntimeAttachmentEntry, type RuntimeMessageEntry } from "../../agent/message-history.js";
import { groupByAssistantStartedRounds } from "../../compact/rounds.js";
import { countContextPrefixMessages } from "../deps.js";
import type { CompactEntrySelection } from "./compact-selection.js";

export interface PersistedCompactUpTo {
  /** Whole rounds after the round that holds the chosen message. */
  roundsAfter: number;
  /** User messages from the chosen one to the end of its round (1 unless several were queued). */
  userMessagesFromTarget: number;
  preservedSegment: Omit<CompactPreservedSegment, "anchorMessageId">;
  keptMessageCount: number;
}

export type PersistedCompactUpToResult = { ok: true; value: PersistedCompactUpTo } | { ok: false; reason: string };

export async function resolvePersistedCompactUpTo(input: {
  sessionStore: SessionStorePort;
  sessionId: SessionId;
  messageId: MessageId;
}): Promise<PersistedCompactUpToResult> {
  const [messages, session] = await Promise.all([
    input.sessionStore.messages({ sessionID: input.sessionId }),
    input.sessionStore.getSession(input.sessionId),
  ]);
  const revert = session?.revert;
  const active = activeSessionMessages(messages, {
    branchCutAfterMessageId: revert?.branchCutAfterMessageID,
    rewindCreatedMessageId: revert?.createdMessageID,
    rewindKeptMessageIds: revert?.keptMessageIDs,
    rewindTargetMessageId: revert?.targetMessageID,
  }).filter(isCompactPreservableSessionMessage);
  const targetIndex = active.findIndex((message) => message.info.id === input.messageId);
  if (targetIndex < 0) return { ok: false, reason: "That message is not in the current conversation context." };
  if (active[targetIndex]!.info.role !== "user") return { ok: false, reason: "Pick one of your messages." };
  if (targetIndex === 0) return { ok: false, reason: "Nothing comes before this message to summarize." };
  const rounds = groupByAssistantStartedRounds(active, (message) => message.info.role);
  let position = 0;
  for (let roundIndex = 0; roundIndex < rounds.length; roundIndex += 1) {
    const round = rounds[roundIndex]!;
    if (targetIndex < position + round.length) {
      const offset = targetIndex - position;
      const kept = active.slice(targetIndex);
      return {
        ok: true,
        value: {
          roundsAfter: rounds.length - 1 - roundIndex,
          userMessagesFromTarget: round.slice(offset).filter((message) => message.info.role === "user").length,
          preservedSegment: { headMessageId: kept[0]!.info.id, tailMessageId: kept.at(-1)!.info.id },
          keptMessageCount: kept.length,
        },
      };
    }
    position += round.length;
  }
  return { ok: false, reason: "That message is not in the current conversation context." };
}

const roleOf = (entry: RuntimeMessageEntry) => (isRuntimeAttachmentEntry(entry) ? "user" : entry.message.role);
const isUserMessage = (entry: RuntimeMessageEntry) => !isRuntimeAttachmentEntry(entry) && entry.message.role === "user";

/** The runtime history split at the chosen message; null when it does not match the stored rounds. */
export function selectCompactEntriesUpTo(input: {
  entries: readonly RuntimeMessageEntry[];
  roundsAfter: number;
  userMessagesFromTarget: number;
}): CompactEntrySelection | null {
  const entries = input.entries.map(cloneRuntimeMessageEntry);
  const prefixCount = countContextPrefixMessages(entries);
  const prefixEntries = entries.slice(0, prefixCount);
  const groups = groupByAssistantStartedRounds(entries.slice(prefixCount), roleOf);
  const targetGroupIndex = groups.length - 1 - input.roundsAfter;
  if (targetGroupIndex < 0 || input.userMessagesFromTarget < 1) return null;
  const group = groups[targetGroupIndex]!;
  // The chosen message follows the round's assistant reply and tool results.
  let lastModelSide = -1;
  group.forEach((entry, index) => {
    const role = roleOf(entry);
    if (role === "assistant" || role === "tool") lastModelSide = index;
  });
  const userIndexes = group.flatMap((entry, index) => (index > lastModelSide && isUserMessage(entry) ? [index] : []));
  const start = userIndexes[userIndexes.length - input.userMessagesFromTarget];
  if (start === undefined) return null;
  const entriesForSummary = [...prefixEntries, ...groups.slice(0, targetGroupIndex).flat(), ...group.slice(0, start)];
  if (entriesForSummary.length === prefixEntries.length) return null;
  return {
    entriesForSummary,
    groupsPreserved: input.roundsAfter,
    preservedEntries: [...group.slice(start), ...groups.slice(targetGroupIndex + 1).flat()],
    totalGroups: groups.length,
  };
}
