// Run with: pnpm exec tsx --test packages/shared/test/relative-time-recall.row2521.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { resolveRelativeDate } from "../src/relative-time-recall.js";

// 2026-10-31T03:30:00Z is still Friday 2026-10-30 in Los Angeles, but already Saturday 2026-10-31 in UTC.
const now = new Date("2026-10-31T03:30:00Z");

test("the same instant is a different day in different time zones", () => {
  assert.equal(resolveRelativeDate("today", now, "America/Los_Angeles")?.date, "2026-10-30");
  assert.equal(resolveRelativeDate("today", now, "UTC")?.date, "2026-10-31");
  assert.equal(resolveRelativeDate("yesterday", now, "America/Los_Angeles")?.date, "2026-10-29");
  assert.equal(resolveRelativeDate("yesterday", now, "Asia/Tokyo")?.date, "2026-10-30");
});

test("N days ago and last weekday", () => {
  assert.equal(resolveRelativeDate("3 days ago", now, "UTC")?.date, "2026-10-28");
  assert.equal(resolveRelativeDate("last Friday", now, "UTC")?.date, "2026-10-30");
  assert.equal(resolveRelativeDate("last Friday", now, "America/Los_Angeles")?.date, "2026-10-23");
});

test("last week is the previous Monday to Sunday and unknown phrases are refused", () => {
  assert.deepEqual(resolveRelativeDate("last week", now, "UTC"), { date: "2026-10-19", endDate: "2026-10-25" });
  assert.equal(resolveRelativeDate("next blue moon", now, "UTC"), undefined);
});
