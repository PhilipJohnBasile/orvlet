import { z } from "zod";

const identifier = z.string().min(1).max(2048);
const timestamp = z.number().int().min(0).max(8_640_000_000_000_000);
export const meetingCalendarSchema = z.object({
  id: identifier, title: z.string().max(500), sourceId: identifier, sourceName: z.string().max(500),
  sourceType: z.enum(["local", "exchange", "caldav", "subscription", "other"]),
}).strict();
export const meetingCalendarEventSchema = z.object({
  calendarId: identifier, calendarName: z.string().max(500), sourceId: identifier, sourceName: z.string().max(500),
  eventId: identifier, occurrence: z.string().max(100), title: z.string().max(500),
  start: timestamp, end: timestamp, allDay: z.boolean(), timeZone: z.string().max(200),
  location: z.string().max(2000), url: z.string().max(4096),
  status: z.enum(["confirmed", "tentative", "cancelled"]),
}).strict().refine((event) => event.end >= event.start, "The event ends before it starts.");
export const meetingCalendarRequestSchema = z.object({
  start: timestamp, end: timestamp, calendarIds: z.array(identifier).max(64),
}).strict().refine((request) => request.end > request.start && request.end - request.start <= 62 * 86_400_000, "Calendar queries must cover at most 62 days.");
export const meetingCalendarSnapshotSchema = z.object({
  calendars: z.array(meetingCalendarSchema).max(512), events: z.array(meetingCalendarEventSchema).max(500),
  start: timestamp, end: timestamp, fetchedAt: timestamp, truncated: z.boolean(),
}).strict();
export const meetingCalendarSettingsSchema = z.object({
  revision: z.number().int().min(0), enabled: z.boolean(), calendarIds: z.array(identifier).max(64),
}).strict();
export const meetingCalendarLinkSchema = z.object({
  event: meetingCalendarEventSchema, state: z.enum(["available", "unavailable"]), syncedAt: timestamp,
}).strict();
export type MeetingCalendar = z.infer<typeof meetingCalendarSchema>;
export type MeetingCalendarEvent = z.infer<typeof meetingCalendarEventSchema>;
export type MeetingCalendarRequest = z.infer<typeof meetingCalendarRequestSchema>;
export type MeetingCalendarSnapshot = z.infer<typeof meetingCalendarSnapshotSchema>;
export type MeetingCalendarSettings = z.infer<typeof meetingCalendarSettingsSchema>;

export function meetingCalendarEventKey(event: Pick<MeetingCalendarEvent, "sourceId" | "calendarId" | "eventId" | "occurrence">): string {
  return JSON.stringify([event.sourceId, event.calendarId, event.eventId, event.occurrence]);
}

export function meetingJoinUrl(value: string): string | null {
  try {
    const url = new URL(value);
    return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

/** All-day events keep the calendar's date instead of drifting into the previous local day. */
export function meetingCalendarTime(event: MeetingCalendarEvent): string {
  const zone = event.allDay && event.timeZone ? { timeZone: event.timeZone } : {};
  try {
    if (event.allDay) return `${new Intl.DateTimeFormat(undefined, { dateStyle: "medium", ...zone }).format(event.start)} · All day`;
    return `${new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(event.start)} – ${new Intl.DateTimeFormat(undefined, { timeStyle: "short" }).format(event.end)}`;
  } catch { return new Date(event.start).toLocaleString(); }
}
