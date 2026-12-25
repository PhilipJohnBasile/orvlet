// Run with: pnpm exec tsx --test tests/cron-schedule-dst.row793.test.ts
// Row 793, specs/remote-scheduled-routines.md "Clock changes": a fixed-time routine runs once for a
// local time repeated when the clocks go back and at the first minute after a local time they skip;
// a routine whose minute or hour starts with "*" follows the clock. Each test pins its zone.
import assert from "node:assert/strict";
import test from "node:test";
import {
  latestCronOccurrence,
  nextCronOccurrence,
  parseCronSchedule,
} from "../packages/shared/src/cron-schedule.ts";

const MINUTE = 60_000;

function inZone(zone: string): void {
  // Node applies a changed TZ to later Date calls.
  process.env.TZ = zone;
}

const at = (iso: string) => new Date(iso);
const offsetAt = (iso: string) => at(iso).getTimezoneOffset();

/** What a scheduler that ticks every minute starts: the latest due occurrence per tick. */
function minuteTicks(expression: string, fromIso: string, toIso: string, tickSecond = 5): string[] {
  const schedule = parseCronSchedule(expression);
  let last = new Date(Date.parse(fromIso) - MINUTE);
  const started: string[] = [];
  for (let minute = Date.parse(fromIso); minute <= Date.parse(toIso); minute += MINUTE) {
    const due = latestCronOccurrence(schedule, new Date(minute + tickSecond * 1_000), last);
    if (due) {
      started.push(due.toISOString());
      last = due;
    }
  }
  return started;
}

/** The chain of "next run" values from `fromIso` (exclusive of the minute before it) to `toIso`. */
function nextChain(expression: string, fromIso: string, toIso: string): string[] {
  const schedule = parseCronSchedule(expression);
  const chain: string[] = [];
  let previous = new Date(Date.parse(fromIso) - MINUTE);
  for (let next = nextCronOccurrence(schedule, previous); next && next.getTime() <= Date.parse(toIso); next = nextCronOccurrence(schedule, next)) {
    assert.ok(next.getTime() > previous.getTime(), `${expression}: next run ${next.toISOString()} is after ${previous.toISOString()}`);
    chain.push(next.toISOString());
    previous = next;
  }
  return chain;
}

function expectRuns(expression: string, fromIso: string, toIso: string, expected: readonly string[]): void {
  const iso = expected.map((value) => new Date(value).toISOString());
  assert.deepEqual(minuteTicks(expression, fromIso, toIso), iso, `${expression}: minute ticks`);
  assert.deepEqual(nextChain(expression, fromIso, toIso), iso, `${expression}: next-run chain`);
}

test("fixed-time and starred schedules are told apart as cron does", () => {
  assert.equal(parseCronSchedule("30 2 * * *").fixedTime, true);
  assert.equal(parseCronSchedule("0,30 1-3 * * 1-5").fixedTime, true);
  assert.equal(parseCronSchedule("0-59 1 * * *").fixedTime, true, "a range that does not start with * is fixed");
  assert.equal(parseCronSchedule("*/15 2 * * *").fixedTime, false);
  assert.equal(parseCronSchedule("0 */2 * * *").fixedTime, false);
  assert.equal(parseCronSchedule("0 * * * *").fixedTime, false);
});

test("New York, clocks go back (2026-11-01 02:00 EDT -> 01:00 EST): fixed times run once, starred ones follow the clock", () => {
  inZone("America/New_York");
  assert.equal(offsetAt("2026-11-01T05:59:00Z"), 240);
  assert.equal(offsetAt("2026-11-01T06:00:00Z"), 300, "01:00 EST, the second 01:00");
  const night = ["2026-10-31T12:00:00Z", "2026-11-02T12:00:00Z"] as const;

  // 01:30 happens at 05:30Z (EDT) and again at 06:30Z (EST): it runs at the first only.
  expectRuns("30 1 * * *", ...night, ["2026-11-01T05:30:00Z", "2026-11-02T06:30:00Z"]);
  expectRuns("0,30 1 * * *", ...night, ["2026-11-01T05:00:00Z", "2026-11-01T05:30:00Z", "2026-11-02T06:00:00Z", "2026-11-02T06:30:00Z"]);
  // Outside the repeated hour nothing changes.
  expectRuns("30 3 * * *", ...night, ["2026-11-01T08:30:00Z", "2026-11-02T08:30:00Z"]);

  // Starred schedules run in both copies of 01:xx.
  expectRuns("*/30 * * * *", "2026-11-01T04:00:00Z", "2026-11-01T08:00:00Z", [
    "2026-11-01T04:00:00Z", "2026-11-01T04:30:00Z", "2026-11-01T05:00:00Z", "2026-11-01T05:30:00Z",
    "2026-11-01T06:00:00Z", "2026-11-01T06:30:00Z", "2026-11-01T07:00:00Z", "2026-11-01T07:30:00Z", "2026-11-01T08:00:00Z",
  ]);
  expectRuns("0 * * * *", "2026-11-01T04:00:00Z", "2026-11-01T08:00:00Z", [
    "2026-11-01T04:00:00Z", "2026-11-01T05:00:00Z", "2026-11-01T06:00:00Z", "2026-11-01T07:00:00Z", "2026-11-01T08:00:00Z",
  ]);

  // "Next run" asked inside the second copy is never in the past.
  assert.equal(nextCronOccurrence(parseCronSchedule("*/15 * * * *"), at("2026-11-01T06:10:00Z"))?.toISOString(), "2026-11-01T06:15:00.000Z");
  assert.equal(nextCronOccurrence(parseCronSchedule("15 1 * * *"), at("2026-11-01T06:10:00Z"))?.toISOString(), "2026-11-02T06:15:00.000Z");
  assert.equal(nextCronOccurrence(parseCronSchedule("15 1 * * *"), at("2026-11-01T05:20:00Z"))?.toISOString(), "2026-11-02T06:15:00.000Z");
  assert.equal(nextCronOccurrence(parseCronSchedule("15 1 * * *"), at("2026-11-01T05:10:00Z"))?.toISOString(), "2026-11-01T05:15:00.000Z");
  for (const expression of ["*/15 * * * *", "15 1 * * *", "0 1,2 * * *", "* * * * *"]) {
    const schedule = parseCronSchedule(expression);
    for (let minute = Date.parse("2026-11-01T04:00:00Z"); minute <= Date.parse("2026-11-01T08:00:00Z"); minute += MINUTE) {
      const next = nextCronOccurrence(schedule, new Date(minute + 30_000));
      assert.ok(next && next.getTime() > minute + 30_000, `${expression} after ${new Date(minute).toISOString()}: ${next?.toISOString()}`);
    }
  }
});

test("New York, clocks go forward (2026-03-08 02:00 EST -> 03:00 EDT): a skipped fixed time runs at 03:00", () => {
  inZone("America/New_York");
  assert.equal(offsetAt("2026-03-08T06:59:00Z"), 300);
  assert.equal(offsetAt("2026-03-08T07:00:00Z"), 240, "03:00 EDT follows 01:59 EST");
  const night = ["2026-03-07T12:00:00Z", "2026-03-09T12:00:00Z"] as const;

  expectRuns("30 2 * * *", ...night, ["2026-03-08T07:00:00Z", "2026-03-09T06:30:00Z"]);
  // Two skipped minutes, and a skipped minute together with 03:00 itself, are one run at 03:00.
  expectRuns("0,30 2 * * *", ...night, ["2026-03-08T07:00:00Z", "2026-03-09T06:00:00Z", "2026-03-09T06:30:00Z"]);
  expectRuns("0 2,3 * * *", ...night, ["2026-03-08T07:00:00Z", "2026-03-09T06:00:00Z", "2026-03-09T07:00:00Z"]);
  expectRuns("30 2,3 * * *", ...night, ["2026-03-08T07:00:00Z", "2026-03-08T07:30:00Z", "2026-03-09T06:30:00Z", "2026-03-09T07:30:00Z"]);
  // Restricted days still apply to the skipped minute: 2026-03-08 is a Sunday.
  expectRuns("30 2 * * 0", ...night, ["2026-03-08T07:00:00Z"]);
  expectRuns("30 2 * * 1", ...night, ["2026-03-09T06:30:00Z"]);

  // Starred schedules have no runs in the skipped hour.
  expectRuns("*/30 * * * *", "2026-03-08T05:00:00Z", "2026-03-08T08:00:00Z", [
    "2026-03-08T05:00:00Z", "2026-03-08T05:30:00Z", "2026-03-08T06:00:00Z", "2026-03-08T06:30:00Z",
    "2026-03-08T07:00:00Z", "2026-03-08T07:30:00Z", "2026-03-08T08:00:00Z",
  ]);
  expectRuns("* 2 * * *", ...night, Array.from({ length: 60 }, (_, minute) => new Date(Date.parse("2026-03-09T06:00:00Z") + minute * MINUTE).toISOString()));

  // A runner that was off all night catches up with the 03:00 run, once.
  const schedule = parseCronSchedule("30 2 * * *");
  assert.equal(latestCronOccurrence(schedule, at("2026-03-08T15:00:00Z"), at("2026-03-07T07:30:00Z"))?.toISOString(), "2026-03-08T07:00:00.000Z");
  assert.equal(latestCronOccurrence(schedule, at("2026-03-08T15:00:00Z"), at("2026-03-08T07:00:00Z")), undefined);
});

test("Lord Howe Island, 30-minute clock changes", () => {
  inZone("Australia/Lord_Howe");
  // Forward 2026-10-04 02:00 -> 02:30 (15:30Z); back 2026-04-05 02:00 -> 01:30 (15:00Z).
  assert.equal(offsetAt("2026-10-03T15:29:00Z") - offsetAt("2026-10-03T15:30:00Z"), 30);
  assert.equal(offsetAt("2026-04-04T15:00:00Z") - offsetAt("2026-04-04T14:59:00Z"), 30);

  expectRuns("15 2 * * *", "2026-10-03T00:00:00Z", "2026-10-05T00:00:00Z", ["2026-10-03T15:30:00Z", "2026-10-04T15:15:00Z"]);
  expectRuns("45 1 * * *", "2026-04-04T00:00:00Z", "2026-04-06T00:00:00Z", ["2026-04-04T14:45:00Z", "2026-04-05T15:15:00Z"]);
  expectRuns("*/15 * * * *", "2026-04-04T14:30:00Z", "2026-04-04T15:30:00Z", [
    "2026-04-04T14:30:00Z", "2026-04-04T14:45:00Z", "2026-04-04T15:00:00Z", "2026-04-04T15:15:00Z", "2026-04-04T15:30:00Z",
  ]);
});

test("Chatham Islands, changes at 02:45 that repeat or skip a period across an hour boundary", () => {
  inZone("Pacific/Chatham");
  // Back 2026-04-05 03:45 +13:45 -> 02:45 +12:45 (14:00Z): 02:45-03:44 happens twice.
  // Forward 2026-09-27 02:45 +12:45 -> 03:45 +13:45 (14:00Z): 02:45-03:44 is skipped.
  assert.equal(offsetAt("2026-04-04T14:00:00Z") - offsetAt("2026-04-04T13:59:00Z"), 60);
  assert.equal(offsetAt("2026-09-26T13:59:00Z") - offsetAt("2026-09-26T14:00:00Z"), 60);
  const minutes = (fromIso: string, count: number) =>
    Array.from({ length: count }, (_, minute) => new Date(Date.parse(fromIso) + minute * MINUTE).toISOString());

  // Hour 2 is 02:00-03:14 +13:45 (12:15Z-13:14Z) and again 02:45-02:59 +12:45 (14:00Z-14:14Z).
  // "Next run" must not jump from 03:00 +13:45 to 04:00 past the second 02:45-02:59.
  expectRuns("* 2 * * *", "2026-04-04T12:00:00Z", "2026-04-04T16:30:00Z", [
    ...minutes("2026-04-04T12:15:00Z", 60),
    ...minutes("2026-04-04T14:00:00Z", 15),
  ]);
  expectRuns("50 */2 * * *", "2026-04-04T12:00:00Z", "2026-04-04T16:30:00Z", [
    "2026-04-04T13:05:00Z", "2026-04-04T14:05:00Z", "2026-04-04T16:05:00Z",
  ]);
  assert.equal(nextCronOccurrence(parseCronSchedule("* 2 * * *"), at("2026-04-04T13:14:30Z"))?.toISOString(), "2026-04-04T14:00:00.000Z");
  // A runner that was off from 13:00Z catches up with the latest 02:xx, the second 02:59.
  assert.equal(
    latestCronOccurrence(parseCronSchedule("* 2 * * *"), at("2026-04-04T14:20:30Z"), at("2026-04-04T13:00:00Z"))?.toISOString(),
    "2026-04-04T14:14:00.000Z",
  );
  // A fixed time in the repeated period still runs once.
  expectRuns("50 2 * * *", "2026-04-04T00:00:00Z", "2026-04-06T00:00:00Z", ["2026-04-04T13:05:00Z", "2026-04-05T14:05:00Z"]);

  // Forward: 03:50 exists (+13:45, 14:05Z) although 03:00-03:44 does not; "next run" must not
  // resolve 03:00 to 04:00 and lose the day.
  expectRuns("50 3 * * *", "2026-09-26T00:00:00Z", "2026-09-28T00:00:00Z", ["2026-09-26T14:05:00Z", "2026-09-27T14:05:00Z"]);
  assert.equal(nextCronOccurrence(parseCronSchedule("50 3 * * *"), at("2026-09-26T13:00:00Z"))?.toISOString(), "2026-09-26T14:05:00.000Z");
  expectRuns("* 3 * * *", "2026-09-26T10:00:00Z", "2026-09-26T16:00:00Z", minutes("2026-09-26T14:00:00Z", 15));
  // A skipped fixed time runs at the first minute after the change.
  expectRuns("15 3 * * *", "2026-09-26T00:00:00Z", "2026-09-28T00:00:00Z", ["2026-09-26T14:00:00Z", "2026-09-27T13:30:00Z"]);
});

test("Troll, a two-hour change back: catch-up after a night offline still finds the one run", () => {
  inZone("Antarctica/Troll");
  // Back 2026-10-25 03:00 +02 -> 01:00 +00 (01:00Z): 01:00-02:59 happens twice.
  assert.equal(offsetAt("2026-10-25T01:00:00Z") - offsetAt("2026-10-25T00:59:00Z"), 120);
  expectRuns("30 2 * * *", "2026-10-24T00:00:00Z", "2026-10-26T12:00:00Z", [
    "2026-10-24T00:30:00Z", "2026-10-25T00:30:00Z", "2026-10-26T02:30:00Z",
  ]);
  // Skipping back from hour 1 of the second copy must not pass the first copy of 02:30 (00:30Z).
  assert.equal(
    latestCronOccurrence(parseCronSchedule("30 2 * * *"), at("2026-10-25T10:38:00Z"), at("2026-10-24T17:02:00Z"))?.toISOString(),
    "2026-10-25T00:30:00.000Z",
  );
});

test("a zone change of three hours or more is followed like the clock, also by fixed-time schedules", () => {
  inZone("Pacific/Apia");
  // Samoa moved across the date line: 2011-12-29 23:59 (-10:00) was followed by 2011-12-31 00:00 (+14:00).
  assert.equal(offsetAt("2011-12-30T09:59:00Z") - offsetAt("2011-12-30T10:00:00Z"), 24 * 60);
  expectRuns("0 12 30 12 *", "2011-12-29T00:00:00Z", "2012-01-02T00:00:00Z", []);
  // Local noon on 29 December (-10:00), then 31 December, 1 and 2 January (+14:00); none for the 30th.
  expectRuns("0 12 * * *", "2011-12-29T00:00:00Z", "2012-01-02T00:00:00Z", [
    "2011-12-29T22:00:00Z", "2011-12-30T22:00:00Z", "2011-12-31T22:00:00Z", "2012-01-01T22:00:00Z",
  ]);
});

test("schedules without clock changes behave as before (UTC)", () => {
  inZone("UTC");
  expectRuns("30 2 * * *", "2026-03-07T00:00:00Z", "2026-03-10T00:00:00Z", ["2026-03-07T02:30:00Z", "2026-03-08T02:30:00Z", "2026-03-09T02:30:00Z"]);
  expectRuns("*/20 1 * * *", "2026-11-01T00:00:00Z", "2026-11-01T03:00:00Z", ["2026-11-01T01:00:00Z", "2026-11-01T01:20:00Z", "2026-11-01T01:40:00Z"]);
});
