import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { atomicWritePrivateTextFile, withFileLock } from "@orvlet/shared/node";
import {
  meetingTargetSchema, meetingPageSchema, meetingCalendarSettingsSchema, meetingCalendarSnapshotSchema,
  meetingCalendarEventKey, type MeetingTarget, type MeetingPage, type MeetingCalendarSettings,
  type MeetingCalendarRequest, type MeetingCalendarSnapshot,
} from "@orvlet/shared/meetings";
import type { IMeetingsService } from "./meetings.js";

type CalendarService = Pick<IMeetingsService, "getCalendarSettings" | "setCalendarSettings" | "refreshCalendar" | "openCalendarEvent">;
export function createMeetingCalendarService(options: {
  directory(target: MeetingTarget): string;
  load(target: MeetingTarget, id: string): Promise<MeetingPage>;
  save(target: MeetingTarget, page: MeetingPage): Promise<MeetingPage>;
  read(request: MeetingCalendarRequest): Promise<MeetingCalendarSnapshot>;
  now?: () => number;
}): CalendarService {
  const now = options.now ?? Date.now;
  const settingsFile = (target: MeetingTarget) => join(options.directory(target), "calendar-connection.json");
  const getSettings = async (target: MeetingTarget): Promise<MeetingCalendarSettings> => {
    try {
      const path = settingsFile(target);
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size > 200_000) throw new Error("The calendar connection cannot be read safely.");
      return meetingCalendarSettingsSchema.parse(JSON.parse(await readFile(path, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { revision: 0, enabled: false, calendarIds: [] };
      throw error;
    }
  };
  const locked = async <T,>(target: MeetingTarget, action: () => Promise<T>): Promise<T> => {
    await mkdir(options.directory(target), { recursive: true, mode: 0o700 });
    return withFileLock(settingsFile(target), action);
  };
  const pageIds = async (target: MeetingTarget) => (await readdir(options.directory(target)))
    .filter((name) => /^[0-9a-f-]{36}\.json$/u.test(name)).map((name) => name.slice(0, -5));
  const query = async (target: MeetingTarget) => {
    const settings = await getSettings(target);
    if (!settings.enabled) throw new Error("Connect calendars before refreshing meetings.");
    const start = now() - 7 * 86_400_000;
    const end = now() + 30 * 86_400_000;
    const snapshot = meetingCalendarSnapshotSchema.parse(await options.read({ start, end, calendarIds: settings.calendarIds }));
    const ids = new Set(settings.calendarIds);
    const calendars = new Map(snapshot.calendars.map((calendar) => [calendar.id, calendar]));
    if (snapshot.start !== start || snapshot.end !== end || calendars.size !== snapshot.calendars.length || snapshot.events.some((event) =>
      !ids.has(event.calendarId) || calendars.get(event.calendarId)?.sourceId !== event.sourceId || event.start >= end || event.end < start)) {
      throw new Error("The calendar response did not match the selected calendars and date range.");
    }
    const keys = snapshot.events.map(meetingCalendarEventKey);
    if (new Set(keys).size !== keys.length) throw new Error("The calendar returned duplicate event identities. Refresh again before opening notes.");
    snapshot.events.sort((a, b) => a.start - b.start || meetingCalendarEventKey(a).localeCompare(meetingCalendarEventKey(b)));
    return { snapshot, settings };
  };
  const assertCurrent = async (target: MeetingTarget, settings: MeetingCalendarSettings) => {
    const current = await getSettings(target);
    if (!current.enabled || current.revision !== settings.revision) throw new Error("The calendar connection changed during refresh. Refresh again with the current selection.");
  };
  const reconcile = async (target: MeetingTarget, id: string, snapshot: MeetingCalendarSnapshot, settings: MeetingCalendarSettings) =>
    withFileLock(join(options.directory(target), `${id}.json`), async () => {
      const page = await options.load(target, id);
      const link = page.calendarLink;
      if (!link || !settings.calendarIds.includes(link.event.calendarId)) return page;
      const event = snapshot.events.find((item) => meetingCalendarEventKey(item) === meetingCalendarEventKey(link.event));
      const inRange = link.event.start < snapshot.end && link.event.end >= snapshot.start;
      const sourceStillPresent = snapshot.calendars.some((calendar) => calendar.id === link.event.calendarId && calendar.sourceId === link.event.sourceId);
      if (!event && (snapshot.truncated || !inRange || !sourceStillPresent)) return page;
      const state = event ? "available" : "unavailable";
      if (link.state === state && (!event || JSON.stringify(link.event) === JSON.stringify(event))) return page;
      return options.save(target, {
        ...page, calendarLink: { event: event ?? link.event, state, syncedAt: now() },
        title: event && page.title === (link.event.title || "Untitled event").slice(0, 200) ? (event.title || "Untitled event").slice(0, 200) : page.title,
        revision: page.revision + 1, updatedAt: now(),
      });
    });
  return {
    async getCalendarSettings(raw) { return getSettings(meetingTargetSchema.parse(raw)); },
    async setCalendarSettings(raw) {
      const { settings, ...target } = meetingTargetSchema.extend({ settings: meetingCalendarSettingsSchema }).parse(raw);
      return locked(target, async () => {
        const current = await getSettings(target);
        if (current.revision !== settings.revision) throw new Error("Calendar selection changed in another window. Reopen Meetings before saving.");
        const next = { ...settings, calendarIds: settings.enabled ? [...new Set(settings.calendarIds)].sort() : [], revision: current.revision + 1 };
        await atomicWritePrivateTextFile(settingsFile(target), JSON.stringify(next));
        return next;
      });
    },
    async refreshCalendar(raw) {
      const target = meetingTargetSchema.parse(raw);
      const { snapshot, settings } = await query(target);
      return locked(target, async () => {
        await assertCurrent(target, settings);
        for (const id of await pageIds(target)) await reconcile(target, id, snapshot, settings);
        return snapshot;
      });
    },
    async openCalendarEvent(raw) {
      const { eventKey, ...target } = meetingTargetSchema.extend({ eventKey: z.string().min(1).max(8500) }).parse(raw);
      const { snapshot, settings } = await query(target);
      return locked(target, async () => {
        await assertCurrent(target, settings);
        const event = snapshot.events.find((item) => meetingCalendarEventKey(item) === eventKey);
        if (!event || event.status === "cancelled") throw new Error("This event is no longer available. Refresh the calendar; existing notes are kept.");
        for (const id of await pageIds(target)) {
          const page = await options.load(target, id);
          if (page.calendarLink && meetingCalendarEventKey(page.calendarLink.event) === eventKey) return reconcile(target, id, snapshot, settings);
        }
        return options.save(target, meetingPageSchema.parse({
          id: randomUUID(), revision: 0, createdAt: now(), updatedAt: now(), title: (event.title || "Untitled event").slice(0, 200),
          personalNotes: "", context: "", segments: [], status: "draft", warning: "", summary: null, summaryModel: null,
          calendarLink: { event, state: "available", syncedAt: now() },
        }));
      });
    },
  };
}
