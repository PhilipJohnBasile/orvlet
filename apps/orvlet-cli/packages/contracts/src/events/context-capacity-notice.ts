import {
  SessionEventType,
  type ContextCapacityNoticeDetails,
  type ContextReloadedPayload,
  type SessionEvent,
} from "./session.events.js";
import type { SessionEntryInfo } from "../interfaces/session-store.port.js";

export const SESSION_ENTRY_CONTEXT_CAPACITY_NOTICE = "runtime/context_capacity_notice";
const ID_LIMIT = 256;
const SUMMARY_LIMIT = 2048;
const MAX_TIMESTAMP = 8_640_000_000_000_000;
const MAX_CONTEXT_TOKENS = 1_048_576;

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function identifier(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= ID_LIMIT &&
    value.trim() === value &&
    !hasUnsupportedControl(value, false)
  );
}

function hasUnsupportedControl(value: string, allowWhitespace: boolean): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (
      code === 127 ||
      (code < 32 && (!allowWhitespace || (code !== 9 && code !== 10 && code !== 13)))
    )
      return true;
  }
  return false;
}

function timestamp(value: unknown): value is number {
  return (
    Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= MAX_TIMESTAMP
  );
}

function capacityDetails(
  value: Record<string, unknown> | null,
): ContextCapacityNoticeDetails | null {
  if (value?.outcome === "unavailable") return { outcome: "unavailable" };
  const context = value?.contextTokens;
  if (
    !Number.isSafeInteger(context) ||
    (context as number) < 1 ||
    (context as number) > MAX_CONTEXT_TOKENS
  )
    return null;
  if (value?.outcome === "refused") return { outcome: "refused", contextTokens: context as number };
  const previous = value?.previousContextTokens;
  if (
    value?.outcome !== "expanded" ||
    !Number.isSafeInteger(previous) ||
    (previous as number) < 1 ||
    (previous as number) >= (context as number)
  )
    return null;
  return {
    outcome: "expanded",
    previousContextTokens: previous as number,
    contextTokens: context as number,
  };
}

/** The persistence boundary accepts only bounded, versioned capacity notices. */
export function readContextCapacityNoticeEntry(
  entry: SessionEntryInfo,
  sessionId: string,
): SessionEvent | null {
  const data = record(entry.data);
  const payload = record(data?.payload);
  const notice = record(payload?.capacityNotice);
  const details = capacityDetails(notice);
  if (
    entry.type !== SESSION_ENTRY_CONTEXT_CAPACITY_NOTICE ||
    entry.sessionID !== sessionId ||
    !identifier(sessionId) ||
    data?.version !== 1 ||
    !identifier(data.eventId) ||
    entry.id !== `context-capacity-notice:${data.eventId}` ||
    !identifier(data.traceId) ||
    !identifier(data.turnId) ||
    !identifier(notice?.anchorMessageId) ||
    !details ||
    !Number.isSafeInteger(data.sequenceNumber) ||
    (data.sequenceNumber as number) < 0 ||
    !timestamp(entry.time?.created) ||
    !timestamp(entry.time?.updated) ||
    typeof payload?.summary !== "string" ||
    !payload.summary.trim() ||
    payload.summary.length > SUMMARY_LIMIT ||
    hasUnsupportedControl(payload.summary, true)
  )
    return null;
  return {
    id: data.eventId as SessionEvent["id"],
    sessionId: entry.sessionID,
    type: SessionEventType.ContextReloaded,
    timestamp: new Date(entry.time.created),
    traceId: data.traceId as SessionEvent["traceId"],
    turnId: data.turnId as SessionEvent["turnId"],
    sequenceNumber: data.sequenceNumber as number,
    payload: {
      summary: payload.summary,
      capacityNotice: { anchorMessageId: notice.anchorMessageId, ...details },
    } as ContextReloadedPayload,
  };
}

export function buildContextCapacityNoticeEntry(event: SessionEvent): SessionEntryInfo {
  const created = event.timestamp.getTime();
  const entry: SessionEntryInfo = {
    id: `context-capacity-notice:${event.id}`,
    sessionID: event.sessionId,
    type: SESSION_ENTRY_CONTEXT_CAPACITY_NOTICE,
    touchSession: false,
    time: { created, updated: created },
    data: {
      version: 1,
      eventId: event.id,
      traceId: event.traceId,
      turnId: event.turnId,
      sequenceNumber: event.sequenceNumber,
      payload: event.payload,
    },
  };
  const validated = readContextCapacityNoticeEntry(entry, event.sessionId);
  if (event.type !== SessionEventType.ContextReloaded || !validated) {
    throw new Error("Invalid context capacity notice");
  }
  return {
    ...entry,
    data: {
      version: 1,
      eventId: validated.id,
      traceId: validated.traceId,
      turnId: validated.turnId,
      sequenceNumber: validated.sequenceNumber,
      payload: validated.payload,
    },
  };
}
