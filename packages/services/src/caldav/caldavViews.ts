// CalDAV cache-to-view helpers (specs/caldav-calendar-accounts.md): the renderer never receives the
// raw iCalendar body, and a conflict view names both sides with their ETags.
import type { CalDavCachedEvent, CalDavConflict, CalDavConflictView } from "@orvlet/shared/caldav";
import { conflictView } from "./caldavSync.js";
import { parseICalendarEvent } from "./icalendar.js";

export function cachedEvent(
  href: string,
  calendarHref: string,
  raw: string,
  etag: string,
  now: number,
): CalDavCachedEvent {
  const parsed = parseICalendarEvent(raw, href);
  return {
    uid: parsed.uid,
    href,
    calendarHref,
    etag,
    summary: parsed.summary,
    description: parsed.description,
    location: parsed.location,
    start: parsed.start,
    end: parsed.end,
    allDay: parsed.allDay,
    status: parsed.status,
    sequence: parsed.sequence,
    lastSeenAt: now,
    raw,
  };
}

export function eventView(event: CalDavCachedEvent) {
  const { raw: _raw, ...view } = event;
  return view;
}

export function toConflictView(conflict: CalDavConflict): CalDavConflictView {
  const view = conflictView(conflict);
  return {
    id: conflict.id,
    kind: conflict.kind,
    href: conflict.href,
    calendarHref: conflict.calendarHref,
    detectedAt: conflict.detectedAt,
    local: view.local ? side(view.local) : null,
    remote: view.remote ? side(view.remote) : null,
  };
}

function side(value: {
  etag: string | null;
  uid: string;
  summary: string;
  description: string;
  location: string;
  start: number;
  end: number;
  allDay: boolean;
  status: "confirmed" | "tentative" | "cancelled";
  sequence: number;
}) {
  return {
    etag: value.etag,
    uid: value.uid,
    summary: value.summary,
    description: value.description,
    location: value.location,
    start: value.start,
    end: value.end,
    allDay: value.allDay,
    status: value.status,
    sequence: value.sequence,
  };
}
