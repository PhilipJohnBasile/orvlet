import type { MessageId, SessionEntryInfo, SessionId } from "@orvlet/contracts";
import { TURN_BRIEF_ENTRY, TURN_BRIEF_PREFERENCES_ENTRY, turnBriefPreferencesSchema, turnBriefSchema } from "@orvlet/shared/turn-briefs";

/** Ready summaries are copied as history, never re-generated or copied as pending work. */
export function forkTurnBriefEntries(entries: readonly SessionEntryInfo[], child: SessionId, messageIds: ReadonlyMap<MessageId, MessageId>, turnIds?: ReadonlyMap<string, string>): SessionEntryInfo[] {
  return entries.flatMap((entry): SessionEntryInfo[] => {
    if (entry.type === TURN_BRIEF_PREFERENCES_ENTRY) {
      const preference = turnBriefPreferencesSchema.safeParse(entry.data);
      return preference.success ? [{ ...entry, id: `${child}:turn_brief_preferences`, sessionID: child, touchSession: false, data: preference.data }] : [];
    }
    if (entry.type !== TURN_BRIEF_ENTRY) return [];
    const parsed = turnBriefSchema.safeParse(entry.data);
    if (!parsed.success || parsed.data.status !== "ready") return [];
    const start = messageIds.get(parsed.data.startMessageId as MessageId);
    const end = messageIds.get(parsed.data.endMessageId as MessageId);
    if (!start || !end) return [];
    return [{ ...entry, id: `${child}:turn_brief:${start}:${parsed.data.attemptId}`, sessionID: child, touchSession: false, data: {
      ...parsed.data, startMessageId: start, endMessageId: end,
      turnId: turnIds?.get(parsed.data.turnId) ?? start, branchGeneration: 0,
    } }];
  });
}
