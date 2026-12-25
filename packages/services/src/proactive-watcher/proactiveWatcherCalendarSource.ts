// The Calendar source of the proactive watcher (specs/proactive-watcher.md, "Connected sources").
// It reads the existing read-only Apple Data EventKit tool and keeps only the event id, title,
// time and calendar name in the watcher file; never a full event body.
import { APPLE_DATA_HELPER_PATH_ENV } from "@orvlet/shared";
import type { ProactiveWatcherSourceItem } from "@orvlet/shared/proactive-watcher";
import { asRecord, createAppleDataMcpClient } from "../apple-connectors/appleDataMcpClient.js";
import type { ProactiveWatcherSource } from "./proactiveWatcherService.js";

export interface ProactiveCalendarEvent {
  id: string;
  title: string;
  start: number;
  end?: number;
  calendar?: string;
  location?: string;
  allDay?: boolean;
}

export interface ProactiveCalendarSourceOptions {
  helperPath?: string;
  limit?: number;
  /** How far ahead an event is worth a brief; default one day. */
  lookaheadMs?: number;
  env?: NodeJS.ProcessEnv;
}

const INVOICE = /\b(?:invoice|payment|past due|due today|approval|signature|renewal)\b/iu;

export function proactiveWatcherCalendarItems(
  events: readonly ProactiveCalendarEvent[],
  since: number,
  now: number,
  lookaheadMs = 86_400_000,
): ProactiveWatcherSourceItem[] {
  return events
    .filter((event) => event.start >= since && event.start <= now + lookaheadMs)
    .map((event) => {
      const when = new Date(event.start).toLocaleString("en-US", { weekday: "short", hour: "2-digit", minute: "2-digit" });
      const location = event.location ? ` · ${event.location}` : "";
      const calendar = event.calendar ? ` · ${event.calendar}` : "";
      const action = INVOICE.test(event.title)
        ? {
            kind: "send" as const,
            summary: `Send a reminder about "${event.title}" to Work chat`,
            body: `Reminder: ${event.title}`,
          }
        : undefined;
      return {
        id: `calendar:${event.id}`,
        source: "Calendar",
        title: event.title,
        summary: `${when}${calendar}${location}`,
        // An event later today is noticed now, not in the future, so the brief can include it.
        occurredAt: Math.min(event.start, now),
        needsAttention: true,
        priority: 2,
        ...(action ? { action } : {}),
      };
    });
}

export function createProactiveWatcherCalendarSource(
  options: ProactiveCalendarSourceOptions = {},
): ProactiveWatcherSource | null {
  const helperPath = options.helperPath ?? (options.env ?? process.env)[APPLE_DATA_HELPER_PATH_ENV];
  if (!helperPath?.trim()) return null;
  const client = createAppleDataMcpClient({
    helperPath: helperPath.trim(),
    connectors: ["calendar"],
    label: "Calendar",
    clientName: "orvlet-proactive-watcher-calendar",
  });
  const limit = options.limit ?? 50;
  const lookaheadMs = options.lookaheadMs ?? 86_400_000;
  return {
    id: "calendar",
    label: "Calendar",
    async readItems(since, now) {
      const listed = await client.callTool("calendar_list_events", {
        start: new Date(Math.max(since, now - 3_600_000)).toISOString(),
        end: new Date(now + lookaheadMs).toISOString(),
        limit,
      });
      return proactiveWatcherCalendarItems(parseCalendarEvents(listed.events), since, now, lookaheadMs);
    },
    close: () => client.close(),
  };
}

export function parseCalendarEvents(value: unknown): ProactiveCalendarEvent[] {
  if (!Array.isArray(value)) return [];
  const events: ProactiveCalendarEvent[] = [];
  for (const raw of value) {
    const event = asRecord(raw);
    const id = bounded(event.id, 500);
    const title = bounded(event.title, 300);
    const start = typeof event.start === "string" ? Date.parse(event.start) : NaN;
    if (!id || !title || !Number.isFinite(start) || start <= 0) continue;
    const end = typeof event.end === "string" ? Date.parse(event.end) : NaN;
    const calendar = bounded(event.calendar, 200);
    const location = bounded(event.location, 300);
    events.push({
      id,
      title,
      start,
      ...(Number.isFinite(end) && end > start ? { end } : {}),
      ...(calendar ? { calendar } : {}),
      ...(location ? { location } : {}),
      ...(event.all_day === true ? { allDay: true } : {}),
    });
  }
  return events;
}

function bounded(value: unknown, limit: number): string | undefined {
  return typeof value === "string" && value.trim() && value.length <= limit && !value.includes(String.fromCharCode(0))
    ? value.trim()
    : undefined;
}
