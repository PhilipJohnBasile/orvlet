// Run with: pnpm exec tsx --test packages/services/test/caldav.row3239.test.ts
// Row 3239 (specs/caldav-calendar-accounts.md): user-configured CalDAV accounts, read calendars and
// events, create/update/delete with ETags, If-Match conflicts that keep both copies, remote
// addition/deletion reconciliation, partial failures, URL/redirect safety, OS-backed credentials and
// no secret in state, files, errors or logs. The fixture is a local scripted CalDAV server.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createCalDavService } from "../src/caldav/caldavService.ts";
import { createCalDavStore } from "../src/caldav/caldavStore.ts";
import { startTestCalDavServer } from "../../../tests/support/testCalDavServer.ts";

const PASSWORD = "fixture-password-3239";
const WORK = "/calendars/user/work/";
const HOME = "/calendars/user/home/";

async function setup(t: test.TestContext, fetcher?: typeof fetch) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-caldav-"));
  const server = await startTestCalDavServer({ password: PASSWORD });
  t.after(async () => {
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });
  const secrets = new Map<string, string>();
  const logs: string[] = [];
  let offline = false;
  const service = createCalDavService({
    store: createCalDavStore({ dataRoot: dir }),
    ...(fetcher ? { fetch: fetcher } : {}),
    credentials: {
      load: async (key) => secrets.get(key) ?? null,
      save: async (key, value) => {
        secrets.set(key, value);
      },
      delete: async (key) => {
        secrets.delete(key);
      },
    },
    isOffline: async () => offline,
    now: () => Date.UTC(2026, 10, 6, 12, 0, 0),
    logger: {
      info: (message, details) => logs.push(`${message} ${JSON.stringify(details ?? {})}`),
      warn: (message, details) => logs.push(`${message} ${JSON.stringify(details ?? {})}`),
    },
  });
  const save = await service.run({
    type: "saveAccount",
    draft: { label: "Fixture", url: server.url, username: "fixture" },
    secret: PASSWORD,
  });
  assert.equal(save.ok, true);
  const state = await service.getState();
  const account = state.accounts[0]!.account;
  return {
    dir,
    server,
    service,
    account,
    secrets,
    logs,
    state: async () => service.getState(),
    setOffline: (value: boolean) => {
      offline = value;
    },
  };
}

function eventNamed(
  state: Awaited<ReturnType<Awaited<ReturnType<typeof setup>>["state"]>>,
  summary: string,
) {
  for (const account of state.accounts) {
    const event = account.events.find((candidate) => candidate.summary === summary);
    if (event) return event;
  }
  return undefined;
}

function calendarHref(
  state: Awaited<ReturnType<Awaited<ReturnType<typeof setup>>["state"]>>,
  name: string,
): string {
  return state.accounts[0]!.calendars.find((calendar) => calendar.name === name)!.href;
}

test("row 3239: saving an account and reading state contact nothing", async (t) => {
  const fixture = await setup(t);
  assert.deepEqual(fixture.server.requests, []);
  const state = await fixture.state();
  assert.equal(state.accounts.length, 1);
  assert.equal(state.accounts[0]!.account.label, "Fixture");
  assert.equal(state.accounts[0]!.calendars.length, 0);
  assert.equal(state.problem, undefined);
  const persisted = await readFile(join(fixture.dir, "caldav", "accounts.json"), "utf8");
  assert.ok(!persisted.includes(PASSWORD));
  assert.ok(!JSON.stringify(state).includes(PASSWORD));
});

test("row 3239: sync discovers calendars and reads events with ETags", async (t) => {
  const fixture = await setup(t);
  const result = await fixture.service.run({ type: "sync", accountId: fixture.account.id });
  assert.equal(result.ok, true, result.ok ? "" : result.message);
  const state = await fixture.state();
  assert.deepEqual(state.accounts[0]!.calendars.map((calendar) => calendar.name).sort(), [
    "Home",
    "Work",
  ]);
  assert.equal(state.accounts[0]!.events.length, 2);
  const standup = eventNamed(state, "Standup")!;
  assert.equal(standup.allDay, false);
  assert.ok(standup.etag.length > 0);
  assert.equal(standup.calendarHref.endsWith(WORK), true);
  // Raw calendar data lives in the Host cache, not in the renderer state.
  assert.equal(Object.hasOwn(standup, "raw"), false);
  const cache = JSON.parse(
    await readFile(join(fixture.dir, "caldav", "cache", `${fixture.account.id}.json`), "utf8"),
  ) as { events: Array<{ raw: string }> };
  assert.equal(
    cache.events.some((event) => event.raw.includes("DTSTART")),
    true,
  );
  assert.ok(!JSON.stringify(cache).includes(PASSWORD));
});

test("row 3239: create, update and delete use If-None-Match and If-Match", async (t) => {
  const fixture = await setup(t);
  await fixture.service.run({ type: "sync", accountId: fixture.account.id });
  const work = calendarHref(await fixture.state(), "Work");
  const created = await fixture.service.run({
    type: "createEvent",
    accountId: fixture.account.id,
    calendarHref: work,
    event: {
      summary: "Review",
      description: "Read the diff",
      location: "Room 1",
      start: Date.UTC(2026, 10, 12, 9),
      end: Date.UTC(2026, 10, 12, 10),
      allDay: false,
    },
  });
  assert.equal(created.ok, true, created.ok ? "" : created.message);
  const afterCreate = await fixture.state();
  const review = eventNamed(afterCreate, "Review")!;
  assert.ok(review.etag);
  assert.equal(
    [...fixture.server.calendars.get(WORK)!.events.values()].some((event) =>
      event.raw.includes("SUMMARY:Review"),
    ),
    true,
  );

  const updated = await fixture.service.run({
    type: "updateEvent",
    accountId: fixture.account.id,
    href: review.href,
    changes: {
      summary: "Review moved",
      start: Date.UTC(2026, 10, 12, 11),
      end: Date.UTC(2026, 10, 12, 12),
    },
  });
  assert.equal(updated.ok, true, updated.ok ? "" : updated.message);
  const afterUpdate = await fixture.state();
  assert.equal(eventNamed(afterUpdate, "Review moved")!.etag !== review.etag, true);
  assert.equal(
    [...fixture.server.calendars.get(WORK)!.events.values()].some((event) =>
      event.raw.includes("SUMMARY:Review moved"),
    ),
    true,
  );

  const removed = await fixture.service.run({
    type: "deleteEvent",
    accountId: fixture.account.id,
    href: review.href,
  });
  assert.equal(removed.ok, true, removed.ok ? "" : removed.message);
  assert.equal(eventNamed(await fixture.state(), "Review moved"), undefined);
  assert.equal(
    [...fixture.server.calendars.get(WORK)!.events.values()].some((event) =>
      event.raw.includes("SUMMARY:Review moved"),
    ),
    false,
  );
});

test("row 3239: an If-Match conflict keeps both local and remote data", async (t) => {
  const fixture = await setup(t);
  await fixture.service.run({ type: "sync", accountId: fixture.account.id });
  const state = await fixture.state();
  const standup = eventNamed(state, "Standup")!;
  // Another CalDAV client changes the same object after Orvlet cached its ETag.
  fixture.server.replaceEvent(
    WORK,
    "standup.ics",
    "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:standup@fixture\r\nDTSTART:20261110T090000Z\r\nDTEND:20261110T093000Z\r\nSUMMARY:Standup by someone else\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n",
  );
  const conflict = await fixture.service.run({
    type: "updateEvent",
    accountId: fixture.account.id,
    href: standup.href,
    changes: { summary: "Standup locally edited" },
  });
  assert.equal(conflict.ok, false);
  if (conflict.ok) return;
  assert.equal(conflict.code, "conflict");
  assert.ok(conflict.conflict);
  assert.equal(conflict.conflict.local?.summary, "Standup locally edited");
  assert.equal(conflict.conflict.remote?.summary, "Standup by someone else");
  // The refused write never replaced the server's copy.
  assert.equal(
    [...fixture.server.calendars.get(WORK)!.events.values()].some((event) =>
      event.raw.includes("SUMMARY:Standup by someone else"),
    ),
    true,
  );
  const cached = JSON.parse(
    await readFile(join(fixture.dir, "caldav", "cache", `${fixture.account.id}.json`), "utf8"),
  ) as { conflicts: Array<{ local: { raw: string } | null; remote: { raw: string } | null }> };
  assert.equal(cached.conflicts.length, 1);
  assert.ok(cached.conflicts[0]!.local?.raw.includes("SUMMARY:Standup locally edited"));
  assert.ok(cached.conflicts[0]!.remote?.raw.includes("SUMMARY:Standup by someone else"));

  const requestsBeforeRetry = fixture.server.requests.length;
  for (const command of [
    { type: "updateEvent" as const, accountId: fixture.account.id, href: standup.href,
      changes: { summary: "An ordinary second Save" } },
    { type: "deleteEvent" as const, accountId: fixture.account.id, href: standup.href },
  ]) {
    const refused = await fixture.service.run(command);
    assert.equal(refused.ok, false);
    if (refused.ok) continue;
    assert.equal(refused.code, "conflict");
    assert.deepEqual(refused.conflict, conflict.conflict);
  }
  assert.equal(fixture.server.requests.length, requestsBeforeRetry);
  assert.deepEqual(
    (await fixture.state()).accounts[0]!.conflicts,
    [conflict.conflict],
  );

  const resolved = await fixture.service.run({
    type: "resolveConflict",
    accountId: fixture.account.id,
    conflictId: conflict.conflict.id,
    resolution: "keepLocal",
  });
  assert.equal(resolved.ok, true, resolved.ok ? "" : resolved.message);
  assert.equal(
    [...fixture.server.calendars.get(WORK)!.events.values()].some((event) =>
      event.raw.includes("SUMMARY:Standup locally edited"),
    ),
    true,
  );
  assert.equal((await fixture.state()).accounts[0]!.conflicts.length, 0);
});

test("row 3239: synchronization reconciles remote additions and deletions", async (t) => {
  const fixture = await setup(t);
  await fixture.service.run({ type: "sync", accountId: fixture.account.id });
  fixture.server.addEvent(
    HOME,
    "new.ics",
    "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:new@fixture\r\nDTSTART:20261113T090000Z\r\nDTEND:20261113T100000Z\r\nSUMMARY:New remote event\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n",
  );
  fixture.server.removeEvent(HOME, "dinner.ics");
  const result = await fixture.service.run({ type: "sync", accountId: fixture.account.id });
  assert.equal(result.ok, true, result.ok ? "" : result.message);
  const state = await fixture.state();
  assert.equal(eventNamed(state, "New remote event") !== undefined, true);
  assert.equal(eventNamed(state, "Dinner"), undefined);
});

test("row 3239: a partial calendar failure keeps that calendar's cached data", async (t) => {
  const fixture = await setup(t);
  await fixture.service.run({ type: "sync", accountId: fixture.account.id });
  fixture.server.setReportFailure(WORK);
  fixture.server.addEvent(
    HOME,
    "new.ics",
    "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:new2@fixture\r\nDTSTART:20261114T090000Z\r\nDTEND:20261114T100000Z\r\nSUMMARY:Still synced\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n",
  );
  const result = await fixture.service.run({ type: "sync", accountId: fixture.account.id });
  assert.equal(result.ok, true, result.ok ? "" : result.message);
  const state = await fixture.state();
  assert.equal(
    eventNamed(state, "Standup") !== undefined,
    true,
    "the failed calendar keeps its old events",
  );
  assert.equal(
    eventNamed(state, "Still synced") !== undefined,
    true,
    "the successful calendar is applied",
  );
  assert.ok(state.accounts[0]!.lastErrors.length > 0);
  fixture.server.setReportFailure(null);
});

test("row 3239: redirects, plain-HTTP hosts, auth failures and Work offline fail closed without secrets", async (t) => {
  const fixture = await setup(t);
  await fixture.service.run({ type: "sync", accountId: fixture.account.id });
  fixture.server.redirectNext();
  const redirected = await fixture.service.run({ type: "sync", accountId: fixture.account.id });
  assert.equal(redirected.ok, false);
  if (!redirected.ok) assert.equal(redirected.code, "redirect");

  const publicHttp = await fixture.service.run({
    type: "saveAccount",
    draft: { label: "Public", url: "http://example.com/caldav/", username: "user" },
    secret: PASSWORD,
  });
  assert.equal(publicHttp.ok, false);
  if (!publicHttp.ok) assert.equal(publicHttp.code, "invalid");

  const wrong = await fixture.service.run({
    type: "saveAccount",
    draft: { label: "Wrong", url: fixture.server.url, username: "fixture" },
    secret: "wrong-password-3239",
  });
  assert.equal(wrong.ok, true);
  const wrongId = (await fixture.state()).accounts.find((view) => view.account.label === "Wrong")!
    .account.id;
  const rejected = await fixture.service.run({ type: "sync", accountId: wrongId });
  assert.equal(rejected.ok, false);
  if (!rejected.ok) {
    assert.equal(rejected.code, "auth");
    assert.equal(rejected.message.includes("wrong-password-3239"), false);
    assert.equal(JSON.stringify(rejected.state).includes("wrong-password-3239"), false);
  }

  fixture.setOffline(true);
  const offline = await fixture.service.run({ type: "sync", accountId: fixture.account.id });
  assert.equal(offline.ok, false);
  if (!offline.ok) assert.equal(offline.code, "offline");
  assert.equal(
    fixture.logs.some((line) => line.includes(PASSWORD) || line.includes("wrong-password-3239")),
    false,
  );
});

test("row 3239: one failed event response is partial and the other events still apply", async (t) => {
  const fixture = await setup(t);
  fixture.server.addEvent(
    HOME,
    "extra.ics",
    "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:extra@fixture\r\nDTSTART:20261115T090000Z\r\nDTEND:20261115T100000Z\r\nSUMMARY:Extra\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n",
  );
  fixture.server.addEvent(
    HOME,
    "ok.ics",
    "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:ok@fixture\r\nDTSTART:20261116T090000Z\r\nDTEND:20261116T100000Z\r\nSUMMARY:Applied partial\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n",
  );
  fixture.server.setEventFailure("extra.ics");
  const result = await fixture.service.run({ type: "sync", accountId: fixture.account.id });
  assert.equal(result.ok, true, result.ok ? "" : result.message);
  const state = await fixture.state();
  assert.equal(eventNamed(state, "Standup") !== undefined, true);
  assert.equal(eventNamed(state, "Extra"), undefined);
  assert.equal(
    eventNamed(state, "Applied partial") !== undefined,
    true,
    "events that did arrive are applied",
  );
  assert.ok(state.accounts[0]!.lastErrors.length > 0);
});

test("row 3239: a delete conflict keeps the server copy and can keep it", async (t) => {
  const fixture = await setup(t);
  await fixture.service.run({ type: "sync", accountId: fixture.account.id });
  const state = await fixture.state();
  const standup = eventNamed(state, "Standup")!;
  fixture.server.replaceEvent(
    WORK,
    "standup.ics",
    "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:standup@fixture\r\nDTSTART:20261110T090000Z\r\nDTEND:20261110T093000Z\r\nSUMMARY:Standup changed\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n",
  );
  const conflict = await fixture.service.run({
    type: "deleteEvent",
    accountId: fixture.account.id,
    href: standup.href,
  });
  assert.equal(conflict.ok, false);
  if (conflict.ok) return;
  assert.equal(conflict.code, "conflict");
  assert.equal(conflict.conflict?.local?.summary, "Standup");
  assert.equal(conflict.conflict?.remote?.summary, "Standup changed");
  assert.equal(
    [...fixture.server.calendars.get(WORK)!.events.values()].some((event) =>
      event.raw.includes("SUMMARY:Standup changed"),
    ),
    true,
  );
  const kept = await fixture.service.run({
    type: "resolveConflict",
    accountId: fixture.account.id,
    conflictId: conflict.conflict!.id,
    resolution: "keepRemote",
  });
  assert.equal(kept.ok, true, kept.ok ? "" : kept.message);
  const after = await fixture.state();
  assert.equal(after.accounts[0]!.conflicts.length, 0);
  assert.equal(eventNamed(after, "Standup changed") !== undefined, true);
});

test("row 3239: a recurring series keeps its master, RRULE and VALARM through a settings edit", async (t) => {
  const fixture = await setup(t);
  const recurring =
    "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:weekly@fixture\r\nDTSTART:20261109T090000Z\r\nDTEND:20261109T093000Z\r\nSUMMARY:Weekly\r\nRRULE:FREQ=WEEKLY;COUNT=4\r\nBEGIN:VALARM\r\nTRIGGER:-PT10M\r\nACTION:DISPLAY\r\nDESCRIPTION:Reminder\r\nEND:VALARM\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
  fixture.server.addEvent(HOME, "weekly.ics", recurring);
  await fixture.service.run({ type: "sync", accountId: fixture.account.id });
  const event = eventNamed(await fixture.state(), "Weekly")!;
  const updated = await fixture.service.run({
    type: "updateEvent",
    accountId: fixture.account.id,
    href: event.href,
    changes: { summary: "Weekly renamed" },
  });
  assert.equal(updated.ok, true, updated.ok ? "" : updated.message);
  const stored = [...fixture.server.calendars.get(HOME)!.events.values()].find((entry) =>
    entry.raw.includes("UID:weekly@fixture"),
  )!;
  assert.ok(stored.raw.includes("SUMMARY:Weekly renamed"));
  assert.ok(stored.raw.includes("RRULE:FREQ=WEEKLY;COUNT=4"));
  assert.ok(stored.raw.includes("BEGIN:VALARM"));
});

test("partial calendar discovery preserves prior calendars; a complete empty discovery reconciles deletion", async (t) => {
  const fixture = await setup(t);
  await fixture.service.run({ type: "sync", accountId: fixture.account.id });
  const before = await fixture.state();
  fixture.server.setDiscoveryFailure(true);
  const partial = await fixture.service.run({ type: "sync", accountId: fixture.account.id });
  assert.equal(partial.ok, false);
  assert.deepEqual((await fixture.state()).accounts[0]!.events, before.accounts[0]!.events);
  fixture.server.setDiscoveryFailure(false);
  fixture.server.calendars.clear();
  const empty = await fixture.service.run({ type: "sync", accountId: fixture.account.id });
  assert.equal(empty.ok, true);
  assert.equal((await fixture.state()).accounts[0]!.events.length, 0);
});

test("keeping a local delete conflict uses DELETE and never recreates the event", async (t) => {
  const fixture = await setup(t);
  await fixture.service.run({ type: "sync", accountId: fixture.account.id });
  const event = (await fixture.state()).accounts[0]!.events[0]!;
  const calendar = new URL(event.calendarHref).pathname;
  const name = new URL(event.href).pathname.split('/').at(-1)!;
  fixture.server.replaceEvent(calendar, name, (fixture.server.calendars.get(calendar)!.events.get(name)!.raw).replace('SUMMARY:', 'SUMMARY:Changed '));
  const conflict = await fixture.service.run({ type: "deleteEvent", accountId: fixture.account.id, href: event.href });
  assert.equal(conflict.ok, false);
  const pending = (await fixture.state()).accounts[0]!.conflicts[0]!;
  const before = fixture.server.requests.length;
  const resolved = await fixture.service.run({ type: "resolveConflict", accountId: fixture.account.id,
    conflictId: pending.id, resolution: "keepLocal" });
  assert.equal(resolved.ok, true);
  assert.equal(fixture.server.requests.slice(before).filter((request) => request.method === 'PUT').length, 0);
  assert.equal(fixture.server.calendars.get(calendar)!.events.has(name), false);
});


test("mixed property statuses cannot erase cached calendars and events", async (t) => {
  let mixed = false;
  const fixture = await setup(t, async (input, init) => {
    if (mixed && init?.method === "PROPFIND" && new URL(String(input)).pathname === "/calendars/user/") {
      return new Response(`<d:multistatus xmlns:d="DAV:"><d:response><d:href>/calendars/user/work/</d:href><d:propstat><d:prop><d:displayname>Work</d:displayname></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat><d:propstat><d:prop><d:resourcetype/></d:prop><d:status>HTTP/1.1 403 Forbidden</d:status></d:propstat></d:response></d:multistatus>`, { status: 207 });
    }
    return fetch(input, init);
  });
  assert.equal((await fixture.service.run({ type: "sync", accountId: fixture.account.id })).ok, true);
  const before = (await fixture.state()).accounts[0]!;
  mixed = true;
  const result = await fixture.service.run({ type: "sync", accountId: fixture.account.id });
  assert.equal(result.ok, false);
  const after = (await fixture.state()).accounts[0]!;
  assert.deepEqual(after.calendars, before.calendars);
  assert.deepEqual(after.events, before.events);
});

for (const kind of ["update", "delete"] as const) {
  test(`Keep mine resolves confirmed absent ${kind} conflict`, async (t) => {
    const fixture = await setup(t);
    await fixture.service.run({ type: "sync", accountId: fixture.account.id });
    const event = eventNamed(await fixture.state(), "Standup")!;
    // Force a 412 on the original write, with follow-up GET proving absence.
    fixture.server.removeEvent(WORK, "standup.ics");
    if (kind === "delete") {
      fixture.server.replaceEvent(WORK, "standup.ics", "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:standup@fixture\r\nDTSTART:20261110T090000Z\r\nSUMMARY:Other\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n");
    }
    const result = await fixture.service.run(kind === "update"
      ? { type: "updateEvent", accountId: fixture.account.id, href: event.href, changes: { summary: "Mine" } }
      : { type: "deleteEvent", accountId: fixture.account.id, href: event.href });
    assert.equal(result.ok, false);
    fixture.server.removeEvent(WORK, "standup.ics");
    await fixture.service.run({ type: "sync", accountId: fixture.account.id });
    const conflict = (await fixture.state()).accounts[0]!.conflicts[0]!;
    assert.equal(conflict.remote, null);
    const resolved = await fixture.service.run({ type: "resolveConflict", accountId: fixture.account.id, conflictId: conflict.id, resolution: "keepLocal" });
    assert.equal(resolved.ok, true, JSON.stringify(resolved));
    assert.equal((await fixture.state()).accounts[0]!.conflicts.length, 0);
    assert.equal(fixture.server.calendars.get(WORK)!.events.has("standup.ics"), kind === "update");
  });
}

test("GET 404 followed by racing recreation keeps conflict after one conditional create 412", async (t) => {
  let racing = false;
  let puts = 0;
  const fixture = await setup(t, async (input, init) => {
    if (racing && init?.method === "PUT") {
      puts++;
      assert.equal(new Headers(init.headers).get("if-none-match"), "*");
      fixture.server.addEvent(WORK, "standup.ics", "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:standup@fixture\r\nDTSTART:20261110T090000Z\r\nSUMMARY:Racing writer\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n");
    }
    return fetch(input, init);
  });
  await fixture.service.run({ type: "sync", accountId: fixture.account.id });
  const event = eventNamed(await fixture.state(), "Standup")!;
  fixture.server.removeEvent(WORK, "standup.ics");
  await fixture.service.run({ type: "updateEvent", accountId: fixture.account.id, href: event.href, changes: { summary: "Mine" } });
  const conflict = (await fixture.state()).accounts[0]!.conflicts[0]!;
  racing = true;
  const result = await fixture.service.run({ type: "resolveConflict", accountId: fixture.account.id, conflictId: conflict.id, resolution: "keepLocal" });
  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.code, "conflict");
  assert.equal(puts, 1);
  const kept = (await fixture.state()).accounts[0]!.conflicts[0]!;
  assert.equal(kept.local?.summary, "Mine");
  assert.equal(kept.remote?.summary, "Racing writer");
});


test("service edits preserve temporal forms and write valid duration replacement", async (t) => {
  const fixture = await setup(t);
  const cases = [
    "DTSTART;VALUE=DATE:20260302\r\nDTEND;VALUE=DATE:20260303",
    "DTSTART;TZID=America/New_York:20260302T090000\r\nDTEND;TZID=America/New_York:20260302T100000",
    "DTSTART:20260302T090000\r\nDURATION:PT1H",
  ];
  for (const [index, temporal] of cases.entries()) {
    const name = `temporal-${index}.ics`;
    fixture.server.addEvent(WORK, name, `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:temporal-${index}\r\n${temporal}\r\nRRULE:FREQ=WEEKLY\r\nSUMMARY:Original\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`);
  }
  await fixture.service.run({ type: "sync", accountId: fixture.account.id });
  for (const [index, temporal] of cases.entries()) {
    const event = (await fixture.state()).accounts[0]!.events.find(item => item.uid === `temporal-${index}`)!;
    const renamed = await fixture.service.run({ type: "updateEvent", accountId: fixture.account.id, href: event.href, changes: { summary: "Renamed" } });
    assert.equal(renamed.ok, true, JSON.stringify(renamed));
    assert.ok(fixture.server.calendars.get(WORK)!.events.get(`temporal-${index}.ics`)!.raw.includes(temporal));
    if (index === 2) {
      const changed = await fixture.service.run({ type: "updateEvent", accountId: fixture.account.id, href: event.href, changes: { end: event.end + 3600000 } });
      assert.equal(changed.ok, true, JSON.stringify(changed));
      const raw = fixture.server.calendars.get(WORK)!.events.get(`temporal-${index}.ics`)!.raw;
      assert.doesNotMatch(raw, /DURATION:/u);
      assert.match(raw, /DTEND:\d{8}T\d{6}\r\n/u);
    }
  }
});

test("already absent DELETE 404 resolves without recreating an event", async (t) => {
  const fixture = await setup(t);
  await fixture.service.run({ type: "sync", accountId: fixture.account.id });
  const event = eventNamed(await fixture.state(), "Standup")!;
  fixture.server.replaceEvent(WORK, "standup.ics", "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:standup@fixture\r\nDTSTART:20261110T090000Z\r\nSUMMARY:Other\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n");
  await fixture.service.run({ type: "deleteEvent", accountId: fixture.account.id, href: event.href });
  const conflict = (await fixture.state()).accounts[0]!.conflicts[0]!;
  assert.ok(conflict.remote);
  fixture.server.removeEvent(WORK, "standup.ics");
  const before = fixture.server.requests.length;
  const resolved = await fixture.service.run({ type: "resolveConflict", accountId: fixture.account.id, conflictId: conflict.id, resolution: "keepLocal" });
  assert.equal(resolved.ok, true);
  assert.deepEqual(fixture.server.requests.slice(before).map(item => item.method), ["DELETE"]);
});

test("absent create conflict resolves using one If-None-Match conditional PUT", async (t) => {
  let first = true;
  const preconditions: string[] = [];
  const fixture = await setup(t, async (input, init) => {
    if (init?.method === "PUT") {
      preconditions.push(new Headers(init.headers).get("if-none-match") ?? "missing");
      if (first) { first = false; return new Response("conflict", { status: 412 }); }
    }
    return fetch(input, init);
  });
  await fixture.service.run({ type: "sync", accountId: fixture.account.id });
  const calendar = calendarHref(await fixture.state(), "Work");
  await fixture.service.run({ type: "createEvent", accountId: fixture.account.id, calendarHref: calendar,
    event: { summary: "New local", description: "", location: "", start: Date.UTC(2026, 10, 12, 9), end: Date.UTC(2026, 10, 12, 10), allDay: false } });
  const conflict = (await fixture.state()).accounts[0]!.conflicts[0]!;
  assert.equal(conflict.kind, "create");
  assert.equal(conflict.remote, null);
  const resolved = await fixture.service.run({ type: "resolveConflict", accountId: fixture.account.id, conflictId: conflict.id, resolution: "keepLocal" });
  assert.equal(resolved.ok, true, JSON.stringify(resolved));
  assert.deepEqual(preconditions, ["*", "*"]);
});

test("unconfirmed absence cannot authorize Keep mine creation", async (t) => {
  let unavailable = false;
  let puts = 0;
  const fixture = await setup(t, async (input, init) => {
    if (unavailable && init?.method === "GET") return new Response("unavailable", { status: 503 });
    if (unavailable && init?.method === "PUT") puts++;
    return fetch(input, init);
  });
  await fixture.service.run({ type: "sync", accountId: fixture.account.id });
  const event = eventNamed(await fixture.state(), "Standup")!;
  fixture.server.removeEvent(WORK, "standup.ics");
  await fixture.service.run({ type: "updateEvent", accountId: fixture.account.id, href: event.href, changes: { summary: "Mine" } });
  const conflict = (await fixture.state()).accounts[0]!.conflicts[0]!;
  unavailable = true;
  const result = await fixture.service.run({ type: "resolveConflict", accountId: fixture.account.id, conflictId: conflict.id, resolution: "keepLocal" });
  assert.equal(result.ok, false);
  assert.equal(puts, 0);
  assert.equal((await fixture.state()).accounts[0]!.conflicts[0]!.id, conflict.id);
});

test("REPORT sync and event edits preserve nested repeating VALARM properties", async (t) => {
  const fixture = await setup(t);
  const alarm = "BEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT10M\r\nDURATION:PT5M\r\nREPEAT:2\r\nDESCRIPTION:Alarm body\r\nEND:VALARM";
  const temporal = "DTSTART:20261110T090000Z\r\nDTEND:20261110T100000Z";
  const raw = `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:alarm-event\r\n${temporal}\r\nSUMMARY:Event title\r\n${alarm}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`;
  fixture.server.addEvent(WORK, "alarm.ics", raw);
  const synced = await fixture.service.run({ type: "sync", accountId: fixture.account.id });
  assert.equal(synced.ok, true, JSON.stringify(synced));
  const event = (await fixture.state()).accounts[0]!.events.find(item => item.uid === "alarm-event")!;
  assert.ok(event, "valid REPORT event with a repeating alarm is cached");
  assert.equal(event.end - event.start, 3600000);
  const renamed = await fixture.service.run({ type: "updateEvent", accountId: fixture.account.id, href: event.href, changes: { summary: "Renamed", description: "Event description" } });
  assert.equal(renamed.ok, true, JSON.stringify(renamed));
  let updated = fixture.server.calendars.get(WORK)!.events.get("alarm.ics")!.raw;
  assert.ok(updated.includes(temporal));
  assert.ok(updated.includes(alarm), "event description must not replace alarm description");
  assert.ok(updated.includes("DESCRIPTION:Event description\r\n"));
  const changed = await fixture.service.run({ type: "updateEvent", accountId: fixture.account.id, href: event.href, changes: { end: event.end + 3600000 } });
  assert.equal(changed.ok, true, JSON.stringify(changed));
  updated = fixture.server.calendars.get(WORK)!.events.get("alarm.ics")!.raw;
  assert.match(updated, /DTEND:20261110T110000Z/u);
  assert.ok(updated.includes(alarm), "endpoint edits must not remove alarm duration");
});

test("VEVENT duration exclusion ignores alarms but rejects conflicting event properties", async () => {
  const { parseICalendarEvent, updateICalendarEvent } = await import("../src/caldav/icalendar.js");
  const alarm = "BEGIN:VALARM\r\nACTION:DISPLAY\r\nDURATION:PT5M\r\nREPEAT:2\r\nTRIGGER:-PT10M\r\nDESCRIPTION:Alarm body\r\nEND:VALARM";
  const make = (temporal: string) => `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:nested\r\nDTSTART:20261110T090000Z\r\n${temporal}\r\n${alarm}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`;
  const raw = make("DTEND:20261110T100000Z");
  assert.equal(parseICalendarEvent(raw, "fallback").description, "");
  const changed = updateICalendarEvent(raw, { end: Date.UTC(2026, 10, 10, 11), description: "Event body" }, Date.UTC(2026, 10, 6)).raw;
  assert.ok(changed.includes(alarm));
  assert.equal(parseICalendarEvent(changed, "fallback").description, "Event body");
  assert.equal(parseICalendarEvent(make("SUMMARY:No own endpoint"), "fallback").end, Date.UTC(2026, 10, 10, 10), "alarm duration does not supply event duration");
  assert.throws(() => parseICalendarEvent(make("DTEND:20261110T100000Z\r\nDURATION:PT1H"), "fallback"), /both DTEND and DURATION/u);
});
