import assert from "node:assert/strict";
import { mkdtemp, rm, readdir, readFile, writeFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { createMeetingsService } from "../packages/services/src/meetings/meetingsService.ts";
import { meetingCalendarEventKey, meetingCalendarTime, meetingJoinUrl, meetingSummaryMarkdown, type MeetingCalendarEvent, type MeetingCalendarRequest, type MeetingCalendarSnapshot } from "../packages/shared/src/meetings.ts";

const now = Date.parse("2026-10-07T16:00:00Z");
const target = { workspacePath: "/calendar-project", workspaceIdentity: "local:calendar-a" };
const calendars: MeetingCalendarSnapshot["calendars"] = [
  { id: "google", title: "Work", sourceId: "account-google", sourceName: "Google", sourceType: "caldav" },
  { id: "outlook", title: "Work", sourceId: "account-exchange", sourceName: "Outlook", sourceType: "exchange" },
  { id: "icloud", title: "Home", sourceId: "account-icloud", sourceName: "iCloud", sourceType: "caldav" },
];
function event(patch: Partial<MeetingCalendarEvent> = {}): MeetingCalendarEvent {
  return { calendarId: "google", calendarName: "Work", sourceId: "account-google", sourceName: "Google", eventId: "external:sync", occurrence: "", title: "Release sync", start: now + 3_600_000, end: now + 7_200_000, allDay: false, timeZone: "America/New_York", location: "Room 4", url: "https://meet.google.com/test", status: "confirmed", ...patch };
}
async function fixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-meeting-calendar-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const state = { events: [event()], calendars, truncated: false, fail: false, calls: [] as MeetingCalendarRequest[], delay: null as Promise<void> | null };
  const options = {
    dataRoot: () => root, now: () => now,
    agent: { generateWorkspaceText: async () => { throw new Error("Calendar sync cannot call a model"); }, cancelWorkspaceText: async () => {} },
    readCalendar: async (request: MeetingCalendarRequest) => {
      state.calls.push(request);
      if (state.delay) await state.delay;
      if (state.fail) throw new Error("Calendar permission revoked");
      return { calendars: state.calendars, events: state.events.filter((item) => request.calendarIds.includes(item.calendarId)), start: request.start, end: request.end, fetchedAt: now, truncated: state.truncated };
    },
  };
  const service = createMeetingsService(options);
  const connect = async (ids = ["google"]) => {
    const current = await service.getCalendarSettings(target);
    return service.setCalendarSettings({ ...target, settings: { ...current, enabled: true, calendarIds: ids } });
  };
  return { root, state, options, service, connect, restart: () => createMeetingsService(options) };
}

test("calendar reads require explicit workspace opt-in and selection, persist privately, and reject remote identity", async (t) => {
  const f = await fixture(t);
  assert.equal((await f.service.getCalendarSettings(target)).enabled, false);
  await assert.rejects(f.service.refreshCalendar(target), /Connect calendars/u);
  assert.equal(f.state.calls.length, 0);
  await f.connect([]);
  assert.equal((await f.service.refreshCalendar(target)).events.length, 0, "connection lists names only until selected");
  await f.connect();
  assert.equal((await f.restart().getCalendarSettings(target)).enabled, true);
  assert.equal((await f.service.getCalendarSettings({ ...target, workspaceIdentity: "local:other" })).enabled, false);
  await assert.rejects(f.service.getCalendarSettings({ ...target, workspaceIdentity: "remote:ssh:host:/calendar-project" }), /local projects/u);
  await assert.rejects(f.service.getCalendarSettings({ ...target, remoteSessionId: "remote" }), /local projects/u);
  const dir = (await readdir(join(f.root, "meetings")))[0]!;
  assert.equal((await stat(join(f.root, "meetings", dir, "calendar-connection.json"))).mode & 0o777, 0o600);
  assert.equal((await stat(join(f.root, "meetings", dir))).mode & 0o777, 0o700);
});

test("Google, Exchange and recurring occurrences keep distinct notes; simultaneous opens are idempotent", async (t) => {
  const f = await fixture(t); await f.connect(["google", "outlook", "icloud"]);
  const first = event({ occurrence: String(now) });
  const second = event({ occurrence: String(now + 86_400_000), start: now + 86_400_000, end: now + 90_000_000 });
  const outlook = event({ calendarId: "outlook", sourceId: "account-exchange", sourceName: "Outlook" });
  f.state.events = [first, second, outlook];
  const opened = await Promise.all(Array.from({ length: 3 }, () => f.service.openCalendarEvent({ ...target, eventKey: meetingCalendarEventKey(first) })));
  assert.equal(new Set(opened.map((page) => page.id)).size, 1);
  const next = await f.service.openCalendarEvent({ ...target, eventKey: meetingCalendarEventKey(second) });
  const other = await f.service.openCalendarEvent({ ...target, eventKey: meetingCalendarEventKey(outlook) });
  assert.equal(new Set([opened[0]!.id, next.id, other.id]).size, 3);
  assert.equal((await f.service.list(target)).length, 3);
  assert.equal((await f.restart().openCalendarEvent({ ...target, eventKey: meetingCalendarEventKey(first) })).id, opened[0]!.id);
});

test("event changes update scheduling while preserving custom titles, notes and summaries; stale edits fail", async (t) => {
  const f = await fixture(t); await f.connect();
  let page = await f.service.openCalendarEvent({ ...target, eventKey: meetingCalendarEventKey(event()) });
  page = await f.service.update({ ...target, id: page.id, revision: page.revision, edit: { personalNotes: "Private priorities", context: "Private role", summary: { summary: "Our summary", decisions: [], actions: [] } } });
  f.state.events = [event({ title: "Updated planning", start: now + 8_000_000, end: now + 9_000_000 })];
  await f.service.refreshCalendar(target);
  let refreshed = await f.service.get({ ...target, id: page.id });
  assert.equal(refreshed.title, "Updated planning");
  assert.equal(refreshed.calendarLink?.event.start, now + 8_000_000);
  assert.equal(refreshed.personalNotes, "Private priorities");
  assert.equal(refreshed.summary?.summary, "Our summary");
  await assert.rejects(f.service.update({ ...target, id: page.id, revision: page.revision, edit: { personalNotes: "stale" } }), /changed in another window/u);
  refreshed = await f.service.update({ ...target, id: page.id, revision: refreshed.revision, edit: { title: "My title" } });
  f.state.events = [event({ title: "Changed again", status: "cancelled" })];
  await f.service.refreshCalendar(target);
  const cancelled = await f.service.get({ ...target, id: page.id });
  assert.equal(cancelled.title, "My title"); assert.equal(cancelled.calendarLink?.event.status, "cancelled");
  assert.equal(cancelled.personalNotes, "Private priorities");
  await assert.rejects(f.service.openCalendarEvent({ ...target, eventKey: meetingCalendarEventKey(event()) }), /no longer available/u);
  assert.doesNotMatch(meetingSummaryMarkdown(cancelled), /Private|meet.google|Room 4|account-google/u);
});

test("missing and truncated calendars never delete notes or falsely declare cancellation", async (t) => {
  const f = await fixture(t); await f.connect();
  const page = await f.service.openCalendarEvent({ ...target, eventKey: meetingCalendarEventKey(event()) });
  f.state.events = []; f.state.truncated = true;
  await f.service.refreshCalendar(target);
  assert.equal((await f.service.get({ ...target, id: page.id })).calendarLink?.state, "available");
  f.state.truncated = false; f.state.calendars = [];
  await f.service.refreshCalendar(target);
  assert.equal((await f.service.get({ ...target, id: page.id })).calendarLink?.state, "available", "missing account is not deletion");
  f.state.calendars = calendars;
  await f.service.refreshCalendar(target);
  const absent = await f.service.get({ ...target, id: page.id });
  assert.equal(absent.calendarLink?.state, "unavailable"); assert.equal(absent.calendarLink?.event.status, "confirmed");
  f.state.events = [event()]; await f.service.refreshCalendar(target);
  const restored = await f.service.get({ ...target, id: page.id });
  assert.equal(restored.calendarLink?.state, "available");
  await f.service.refreshCalendar(target);
  assert.equal((await f.service.get({ ...target, id: page.id })).revision, restored.revision, "identical refresh is a no-op");
});

test("late refresh cannot update notes after disconnect and permission failure keeps private pages", async (t) => {
  const f = await fixture(t); await f.connect();
  const page = await f.service.openCalendarEvent({ ...target, eventKey: meetingCalendarEventKey(event()) });
  let release!: () => void;
  f.state.delay = new Promise<void>((resolve) => { release = resolve; });
  const before = f.state.calls.length;
  const pending = f.service.refreshCalendar(target);
  while (f.state.calls.length === before) await new Promise((resolve) => setTimeout(resolve, 5));
  const settings = await f.service.getCalendarSettings(target);
  await f.service.setCalendarSettings({ ...target, settings: { ...settings, enabled: false } });
  release(); await assert.rejects(pending, /changed during refresh/u);
  assert.equal((await f.service.get({ ...target, id: page.id })).revision, page.revision);
  f.state.delay = null; await f.connect(); f.state.fail = true;
  await assert.rejects(f.service.refreshCalendar(target), /permission revoked/u);
  assert.equal((await f.service.list(target)).length, 1);
});

test("unselected, out-of-range, duplicate and malformed native responses fail closed", async (t) => {
  const f = await fixture(t); await f.connect();
  f.state.events = [event(), event()]; await assert.rejects(f.service.refreshCalendar(target), /duplicate event/u);
  f.state.events = [event({ start: now + 100 * 86_400_000, end: now + 101 * 86_400_000 })];
  await assert.rejects(f.service.refreshCalendar(target), /date range/u);
  f.state.events = [event({ sourceId: "wrong-account" })]; await assert.rejects(f.service.refreshCalendar(target), /selected calendars/u);
  const bad = createMeetingsService({ ...f.options, readCalendar: async () => ({}) as MeetingCalendarSnapshot });
  await assert.rejects(bad.refreshCalendar(target));
  const dir = (await readdir(join(f.root, "meetings")))[0]!;
  const path = join(f.root, "meetings", dir, "calendar-connection.json");
  const saved = JSON.parse(await readFile(path, "utf8"));
  await assert.rejects(f.service.setCalendarSettings({ ...target, settings: { ...saved, revision: saved.revision - 1 } }), /changed in another window/u);
  await writeFile(path, "not-json"); await assert.rejects(f.service.getCalendarSettings(target));
});

test("all-day dates keep their calendar timezone and event links reject executable or credential URLs", () => {
  assert.match(meetingCalendarTime(event({ allDay: true, start: Date.parse("2026-10-08T00:00:00+14:00"), end: Date.parse("2026-10-09T00:00:00+14:00"), timeZone: "Pacific/Kiritimati" })), /Oct 8, 2026.*All day/u);
  assert.equal(meetingJoinUrl("https://meet.google.com/abc"), "https://meet.google.com/abc");
  for (const value of ["javascript:alert(1)", "file:///etc/passwd", "orvlet://run/command", "https://user:secret@example.com", "not a url"]) assert.equal(meetingJoinUrl(value), null);
});
