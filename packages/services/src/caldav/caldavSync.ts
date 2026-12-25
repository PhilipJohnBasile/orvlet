// CalDAV cache reconciliation (specs/caldav-calendar-accounts.md, "Reconciliation"): apply only the
// calendars that answered, keep cached data for a failed calendar, delete what a successful report no
// longer contains, and never drop a conflict's local copy.
import type {
  CalDavCache,
  CalDavCalendar,
  CalDavCachedEvent,
  CalDavConflict,
  CalDavSyncError,
} from "@orvlet/shared/caldav";
import type { CalDavRemoteEvent } from "./caldavClient.js";
import { parseICalendarEvent, type ParsedCalDavEvent } from "./icalendar.js";

export interface CalDavCalendarFetch {
  calendar: CalDavCalendar;
  events?: CalDavRemoteEvent[];
  errors?: CalDavSyncError[];
}

function eventOf(calendarHref: string, remote: CalDavRemoteEvent, now: number): CalDavCachedEvent {
  return {
    uid: remote.parsed.uid,
    href: remote.href,
    calendarHref,
    etag: remote.etag,
    summary: remote.parsed.summary,
    description: remote.parsed.description,
    location: remote.parsed.location,
    start: remote.parsed.start,
    end: remote.parsed.end,
    allDay: remote.parsed.allDay,
    status: remote.parsed.status,
    sequence: remote.parsed.sequence,
    lastSeenAt: now,
    raw: remote.raw,
  };
}

export function applyCalDavSync(
  cache: CalDavCache,
  discovered: CalDavCalendar[],
  fetches: CalDavCalendarFetch[],
  now: number,
): CalDavCache {
  const keepCalendars = new Set(discovered.map((calendar) => calendar.href));
  const calendars = discovered.map((calendar) => ({ ...calendar }));
  const keptHrefs = new Set(
    cache.calendars
      .filter((calendar) => keepCalendars.has(calendar.href))
      .map((calendar) => calendar.href),
  );
  for (const fetch of fetches) keptHrefs.add(fetch.calendar.href);
  let events = cache.events.filter((event) => keptHrefs.has(event.calendarHref));
  // A calendar deletion must never discard a pending local draft.
  let conflicts = cache.conflicts.map((conflict) => keptHrefs.has(conflict.calendarHref)
    ? conflict : { ...conflict, remote: null });
  const errors: CalDavSyncError[] = [];

  for (const fetch of fetches) {
    const calendarHref = fetch.calendar.href;
    if (!calendars.some((calendar) => calendar.href === calendarHref))
      calendars.push({ ...fetch.calendar });
    const partial = Boolean(fetch.errors && fetch.errors.length > 0);
    if (fetch.errors && fetch.errors.length > 0) errors.push(...fetch.errors);
    if (!fetch.events) continue;
    const remote = new Map(fetch.events.map((event) => [event.href, event]));
    const previous = events.filter((event) => event.calendarHref === calendarHref);
    const next: CalDavCachedEvent[] = [];
    for (const event of previous) {
      const current = remote.get(event.href);
      if (!current) {
        // A partial report cannot prove an event is gone: keep it. A complete report can.
        if (partial) {
          next.push(event);
          continue;
        }
        // The server no longer has this object. If a local conflict is waiting, its local side
        // stays in the conflict; the cached remote event is removed.
        conflicts = conflicts.map((conflict) =>
          conflict.href === event.href ? { ...conflict, remote: null } : conflict,
        );
        continue;
      }
      next.push(eventOf(calendarHref, current, now));
      remote.delete(event.href);
    }
    for (const added of remote.values()) next.push(eventOf(calendarHref, added, now));
    events = [...events.filter((event) => event.calendarHref !== calendarHref), ...next];
    // A remote change while a conflict is open refreshes the remote side, never the local one.
    conflicts = conflicts.map((conflict) => {
      const current = fetch.events!.find((event) => event.href === conflict.href);
      return current ? { ...conflict, remote: { etag: current.etag, raw: current.raw } } : conflict;
    });
  }

  return { ...cache, calendars, events, conflicts, errors, syncedAt: now };
}

export function conflictView(conflict: CalDavConflict): {
  local: (ParsedCalDavEvent & { etag: string | null }) | null;
  remote: (ParsedCalDavEvent & { etag: string | null }) | null;
} {
  return {
    local: conflict.local ? sideView(conflict.local.raw, conflict.local.etag, conflict.href) : null,
    remote: conflict.remote
      ? sideView(conflict.remote.raw, conflict.remote.etag, conflict.href)
      : null,
  };
}

function sideView(
  raw: string,
  etag: string | null,
  fallbackUid: string,
): ParsedCalDavEvent & { etag: string | null } {
  return { ...parseICalendarEvent(raw, fallbackUid), etag };
}
