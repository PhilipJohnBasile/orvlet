import {
  buildContextCapacityNoticeEntry,
  readContextCapacityNoticeEntry,
  SessionEventType,
  type ContextReloadedPayload,
  type MessageWithParts,
  type SessionEntryInfo,
  type SessionEvent,
} from "@orvlet/contracts";

function isCapacityNotice(event: SessionEvent): boolean {
  return (
    event.type === SessionEventType.ContextReloaded &&
    event.payload !== null &&
    typeof event.payload === "object" &&
    Object.prototype.hasOwnProperty.call(event.payload, "capacityNotice")
  );
}

/** Restore only anchored capacity facts; ordinary local replies keep their existing live-only path. */
export function mergeContextCapacityNotices(input: {
  events: readonly SessionEvent[];
  entries: readonly SessionEntryInfo[];
  durableAuthority: boolean;
  messages: readonly MessageWithParts[];
  sessionId: string;
  turnByMessageId: ReadonlyMap<string, string>;
}): SessionEvent[] {
  const events = input.events.filter((event) => !isCapacityNotice(event));
  const messages = new Map(input.messages.map((message) => [String(message.info.id), message]));
  const notices = new Map<string, SessionEvent>();
  const accept = (event: SessionEvent, durable: boolean): void => {
    const payload = event.payload as ContextReloadedPayload;
    const anchor = payload.capacityNotice!.anchorMessageId;
    const message = messages.get(String(anchor));
    const liveStart =
      !durable && input.messages.length === 0
        ? events.find(
            (candidate) =>
              candidate.type === SessionEventType.TurnStarted &&
              candidate.sessionId === input.sessionId &&
              candidate.turnId === event.turnId &&
              (candidate.payload as { messageId?: string }).messageId === anchor,
          )
        : undefined;
    if (
      !liveStart &&
      (!message ||
        message.info.role !== "user" ||
        message.info.sessionID !== input.sessionId ||
        message.info.anchor?.turnId !== event.turnId)
    )
      return;
    const projectedTurnId = input.turnByMessageId.get(String(anchor)) ?? liveStart?.turnId;
    if (!projectedTurnId) return;
    if (!notices.has(String(event.id)))
      notices.set(String(event.id), {
        ...event,
        turnId: projectedTurnId as SessionEvent["turnId"],
      });
  };
  // Stored facts take precedence if publication was interrupted or a live copy is stale.
  for (const entry of input.entries) {
    const event = readContextCapacityNoticeEntry(entry, input.sessionId);
    if (event) accept(event, true);
  }
  for (const event of input.events) {
    if (!isCapacityNotice(event) || notices.has(String(event.id))) continue;
    // A failed/uncommitted write in the memory journal is not an accepted durable fact.
    if (input.durableAuthority) continue;
    try {
      const validated = readContextCapacityNoticeEntry(
        buildContextCapacityNoticeEntry(event),
        input.sessionId,
      );
      if (validated) accept(validated, false);
    } catch {
      // An invalid local record cannot create an orphan notice or cross a conversation branch.
    }
  }
  const ordered = [...notices.values()].sort(
    (left, right) =>
      left.timestamp.getTime() - right.timestamp.getTime() ||
      left.sequenceNumber - right.sequenceNumber ||
      String(left.id).localeCompare(String(right.id)),
  );
  const indexesByTurn = new Map<string, number[]>();
  events.forEach((event, index) => {
    if (!event.turnId) return;
    const turnId = String(event.turnId);
    const indexes = indexesByTurn.get(turnId) ?? [];
    indexes.push(index);
    indexesByTurn.set(turnId, indexes);
  });
  const beforeIndex = new Map<number, SessionEvent[]>();
  for (const notice of ordered) {
    const turnIndexes = indexesByTurn.get(String(notice.turnId)) ?? [];
    const start = turnIndexes.find((index) => events[index]!.type === SessionEventType.TurnStarted);
    if (start === undefined) continue;
    const insertion =
      turnIndexes.find(
        (index) =>
          index > start &&
          (events[index]!.timestamp.getTime() >= notice.timestamp.getTime() ||
            events[index]!.type === SessionEventType.TurnComplete ||
            events[index]!.type === SessionEventType.TurnError),
      ) ?? turnIndexes[turnIndexes.length - 1]! + 1;
    beforeIndex.set(insertion, [...(beforeIndex.get(insertion) ?? []), notice]);
  }
  const merged = events.flatMap((event, index) => [...(beforeIndex.get(index) ?? []), event]);
  return [...merged, ...(beforeIndex.get(events.length) ?? [])];
}
