// No Full access in an unattended turn (specs/dec-2026-audit-council-upgrades.md, ledger row #3453): the notice is
// kept with the task as a session entry so the run's record still shows it after a restart.
import { SessionEventType, type SessionEvent, type UnattendedFullAccessAttenuatedPayload } from "./session.events.js";
import type { SessionEntryInfo } from "../interfaces/session-store.port.js";

export const SESSION_ENTRY_UNATTENDED_FULL_ACCESS_NOTICE = "runtime/unattended_full_access_notice";
const ID_LIMIT = 256;
const SUMMARY_LIMIT = 400;
const ORIGINS = new Set(["routine-cron", "remote-bridge", "subagent", "automatic"]);
const STORED_MODES = new Set(["yolo", "turbo"]);

const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
const hasControl = (value: string): boolean => [...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);
const identifier = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= ID_LIMIT && value.trim() === value && !hasControl(value);
const timestamp = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/** Reads a stored notice back as its session event; anything out of shape is dropped. */
export function readUnattendedFullAccessNoticeEntry(entry: SessionEntryInfo, sessionId: string): SessionEvent | null {
  const data = record(entry.data);
  const payload = record(data?.payload);
  if (
    entry.type !== SESSION_ENTRY_UNATTENDED_FULL_ACCESS_NOTICE ||
    entry.sessionID !== sessionId ||
    data?.version !== 1 ||
    !identifier(data.eventId) ||
    entry.id !== `unattended-full-access-notice:${data.eventId}` ||
    !identifier(data.traceId) ||
    !identifier(data.turnId) ||
    !Number.isSafeInteger(data.sequenceNumber) ||
    (data.sequenceNumber as number) < 0 ||
    !timestamp(entry.time?.created) ||
    !ORIGINS.has(String(payload?.origin)) ||
    !STORED_MODES.has(String(payload?.storedMode)) ||
    payload?.effectiveMode !== "build" ||
    typeof payload.summary !== "string" ||
    !payload.summary.trim() ||
    payload.summary.length > SUMMARY_LIMIT
  )
    return null;
  return {
    id: data.eventId as SessionEvent["id"],
    sessionId: entry.sessionID,
    type: SessionEventType.UnattendedFullAccessAttenuated,
    timestamp: new Date(entry.time.created),
    traceId: data.traceId as SessionEvent["traceId"],
    turnId: data.turnId as SessionEvent["turnId"],
    sequenceNumber: data.sequenceNumber as number,
    payload: {
      origin: payload.origin,
      storedMode: payload.storedMode,
      effectiveMode: "build",
      summary: payload.summary,
    } as UnattendedFullAccessAttenuatedPayload,
  };
}

export function buildUnattendedFullAccessNoticeEntry(event: SessionEvent): SessionEntryInfo {
  const created = event.timestamp.getTime();
  const entry: SessionEntryInfo = {
    id: `unattended-full-access-notice:${event.id}`,
    sessionID: event.sessionId,
    type: SESSION_ENTRY_UNATTENDED_FULL_ACCESS_NOTICE,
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
  if (event.type !== SessionEventType.UnattendedFullAccessAttenuated || !readUnattendedFullAccessNoticeEntry(entry, event.sessionId)) {
    throw new Error("Invalid unattended Full access notice");
  }
  return entry;
}
