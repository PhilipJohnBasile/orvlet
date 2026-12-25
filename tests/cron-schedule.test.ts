// Run with: pnpm exec tsx --test tests/cron-schedule.test.ts
// specs/remote-scheduled-routines.md "Schedule": five-field cron in local time (pinned to UTC here).
process.env.TZ = "UTC";

import assert from "node:assert/strict";
import test from "node:test";
import {
  CronScheduleError,
  cronMatches,
  latestCronOccurrence,
  nextCronOccurrence,
  parseCronSchedule,
} from "../packages/shared/src/cron-schedule.ts";

const at = (iso: string) => new Date(iso);
const iso = (date: Date | undefined) => date?.toISOString();

test("fields: lists, ranges, steps, names and Sunday as 0 or 7", () => {
  const schedule = parseCronSchedule("*/15 9-17/4 1,15 jan-mar MON-fri");
  assert.deepEqual([...schedule.minutes], [0, 15, 30, 45]);
  assert.deepEqual([...schedule.hours], [9, 13, 17]);
  assert.deepEqual([...schedule.daysOfMonth], [1, 15]);
  assert.deepEqual([...schedule.months], [1, 2, 3]);
  assert.deepEqual([...schedule.daysOfWeek], [1, 2, 3, 4, 5]);
  assert.deepEqual([...parseCronSchedule("0 0 * * 7").daysOfWeek], [0]);
  assert.deepEqual([...parseCronSchedule("5/20 * * * *").minutes], [5, 25, 45]);
  assert.equal(parseCronSchedule("  0   3 * * *  ").expression, "0 3 * * *");
});

test("invalid expressions are refused with a reason", () => {
  for (const [expression, reason] of [
    ["0 3 * *", /five fields/u],
    ["60 * * * *", /minute 60 is outside 0–59/u],
    ["* 24 * * *", /hour 24/u],
    ["* * 0 * *", /day of month 0/u],
    ["* * * 13 *", /month 13/u],
    ["* * * * 8", /day of week 8/u],
    ["*/0 * * * *", /invalid step/u],
    ["5-1 * * * *", /ends before it starts/u],
    ["a * * * *", /not a valid minute/u],
    ["1,,2 * * * *", /empty list item/u],
  ] as const) {
    assert.throws(() => parseCronSchedule(expression), (error: unknown) => error instanceof CronScheduleError && reason.test(error.message), expression);
  }
});

test("day of month and day of week combine as in cron", () => {
  // Both restricted: the 13th OR any Friday.
  const either = parseCronSchedule("0 0 13 * 5");
  assert.equal(cronMatches(either, at("2026-10-13T00:00:00Z")), true, "Tuesday the 13th");
  assert.equal(cronMatches(either, at("2026-10-02T00:00:00Z")), true, "a Friday");
  assert.equal(cronMatches(either, at("2026-10-05T00:00:00Z")), false, "a Monday the 5th");
  // Day of week restricted only.
  const fridays = parseCronSchedule("0 0 * * 5");
  assert.equal(cronMatches(fridays, at("2026-10-13T00:00:00Z")), false);
  // A starred step does not restrict the day.
  const everyOtherDay = parseCronSchedule("0 0 */2 * 5");
  assert.equal(cronMatches(everyOtherDay, at("2026-10-02T00:00:00Z")), true, "Friday the 2nd is not odd");
  assert.equal(cronMatches(everyOtherDay, at("2026-10-03T00:00:00Z")), false, "the 3rd is not a Friday");
});

test("next occurrence skips months, days and hours and crosses month and year ends", () => {
  const nightly = parseCronSchedule("30 3 * * *");
  assert.equal(iso(nextCronOccurrence(nightly, at("2026-09-30T03:30:00Z"))), "2026-10-01T03:30:00.000Z");
  assert.equal(iso(nextCronOccurrence(nightly, at("2026-09-30T03:29:59Z"))), "2026-09-30T03:30:00.000Z");
  assert.equal(iso(nextCronOccurrence(parseCronSchedule("0 0 1 1 *"), at("2026-03-04T10:00:00Z"))), "2027-01-01T00:00:00.000Z");
  assert.equal(iso(nextCronOccurrence(parseCronSchedule("0 12 29 2 *"), at("2026-03-01T00:00:00Z"))), "2028-02-29T12:00:00.000Z");
  assert.equal(iso(nextCronOccurrence(parseCronSchedule("* * * * *"), at("2026-09-30T23:59:10Z"))), "2026-10-01T00:00:00.000Z");
  // 31st of a month: skips months that have none.
  assert.equal(iso(nextCronOccurrence(parseCronSchedule("0 0 31 * *"), at("2026-09-01T00:00:00Z"))), "2026-10-31T00:00:00.000Z");
});

test("latest occurrence at or before a time, after a lower bound", () => {
  const hourly = parseCronSchedule("0 * * * *");
  assert.equal(iso(latestCronOccurrence(hourly, at("2026-09-30T12:59:00Z"), at("2026-09-30T00:00:00Z"))), "2026-09-30T12:00:00.000Z");
  assert.equal(iso(latestCronOccurrence(hourly, at("2026-09-30T12:00:30Z"), at("2026-09-30T00:00:00Z"))), "2026-09-30T12:00:00.000Z");
  assert.equal(latestCronOccurrence(hourly, at("2026-09-30T12:00:30Z"), at("2026-09-30T12:00:00Z")), undefined, "the bound is exclusive");
  // A long gap resolves quickly to the most recent one.
  const monthly = parseCronSchedule("15 4 1 * *");
  const started = Date.now();
  assert.equal(iso(latestCronOccurrence(monthly, at("2027-03-10T00:00:00Z"), at("2026-01-01T00:00:00Z"))), "2027-03-01T04:15:00.000Z");
  assert.equal(iso(latestCronOccurrence(parseCronSchedule("* * * * *"), at("2027-03-10T00:00:00Z"), at("2026-01-01T00:00:00Z"))), "2027-03-10T00:00:00.000Z");
  assert.ok(Date.now() - started < 1_000);
  assert.equal(latestCronOccurrence(parseCronSchedule("0 0 29 2 *"), at("2027-01-01T00:00:00Z"), at("2026-12-01T00:00:00Z")), undefined);
});
