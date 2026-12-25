import { randomUUID } from "node:crypto";
import { SessionEventType, type EventId, type MessageWithParts, type SessionEntryInfo, type SessionEvent, type SessionId, type TraceId } from "@orvlet/contracts";
import { TURN_BRIEF_ENTRY, turnBriefSchema } from "@orvlet/shared/turn-briefs";

/** Cold facts are restored only for retained anchors; an abandoned attempt never auto-restarts. */
export function coldTurnBriefEvents(sessionId: string, messages: readonly MessageWithParts[], entries: readonly SessionEntryInfo[], live: readonly SessionEvent[], activeAttempts: readonly string[] = []): SessionEvent[] {
  const ids = new Set(messages.map((message) => String(message.info.id)));
  const liveAttempts = new Map<string, import("@orvlet/shared/turn-briefs").TurnBrief>();
  for (const event of live) {
    if (event.type !== SessionEventType.TurnBriefChanged) continue;
    const parsed = turnBriefSchema.safeParse((event.payload as { brief?: unknown }).brief);
    if (!parsed.success) continue;
    const previous = liveAttempts.get(parsed.data.attemptId);
    if (!previous || previous.updatedAt <= parsed.data.updatedAt) liveAttempts.set(parsed.data.attemptId, parsed.data);
  }
  return entries.flatMap((entry) => {
    if (entry.type !== TURN_BRIEF_ENTRY) return [];
    const parsed = turnBriefSchema.safeParse(entry.data);
    if (!parsed.success || !ids.has(parsed.data.startMessageId) || !ids.has(parsed.data.endMessageId)) return [];
    const published = liveAttempts.get(parsed.data.attemptId);
    if (published && published.updatedAt >= parsed.data.updatedAt && (published.status !== "pending" || activeAttempts.includes(parsed.data.attemptId))) return [];
    const brief = parsed.data.status === "pending"
      ? { ...parsed.data, status: "interrupted" as const, updatedAt: Math.max(parsed.data.updatedAt, published?.updatedAt ?? 0) + 1, error: "Generation was interrupted. Retry explicitly." }
      : parsed.data;
    return [{ id: randomUUID() as EventId, sessionId: sessionId as SessionId,
      type: SessionEventType.TurnBriefChanged, timestamp: new Date(brief.updatedAt),
      traceId: `turn-brief:${brief.attemptId}` as TraceId, sequenceNumber: 0, payload: { brief } }];
  });
}
