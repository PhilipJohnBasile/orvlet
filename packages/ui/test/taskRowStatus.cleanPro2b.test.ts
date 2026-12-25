import assert from "node:assert/strict";
import { test } from "node:test";
import {
  advanceTaskStatusClock,
  formatTaskElapsed,
  resolveTaskRowStatusKind,
  TASK_STATUS_CLOCK_STALE_MS,
} from "../src/lib/taskRowStatus.js";

test("phase 2b: a waiting approval outranks a failed or running indicator", () => {
  assert.equal(resolveTaskRowStatusKind({ leadingIndicator: "loading", attention: { kind: "permission", count: 1 } }), "waiting");
  assert.equal(resolveTaskRowStatusKind({ leadingIndicator: "error", attention: null }), "failed");
  assert.equal(resolveTaskRowStatusKind({ leadingIndicator: "loading", attention: null }), "working");
  assert.equal(resolveTaskRowStatusKind({ leadingIndicator: "unread", attention: null }), null);
  assert.equal(resolveTaskRowStatusKind({ leadingIndicator: "none", attention: null }), null);
});

test("phase 2b: elapsed time is compact", () => {
  assert.equal(formatTaskElapsed(-5), "0s");
  assert.equal(formatTaskElapsed(12_400), "12s");
  assert.equal(formatTaskElapsed(3 * 60_000 + 5_000), "3m");
  assert.equal(formatTaskElapsed(60 * 60_000), "1h");
  assert.equal(formatTaskElapsed(65 * 60_000), "1h 5m");
  assert.equal(formatTaskElapsed(49 * 3_600_000), "2d");
});

test("phase 2b: the status clock keeps its start while seen and restarts after a gap or a new kind", () => {
  const first = advanceTaskStatusClock(undefined, "working", 1_000);
  assert.equal(first.since, 1_000);
  const again = advanceTaskStatusClock(first, "working", 6_000);
  assert.equal(again.since, 1_000);
  assert.equal(again.seen, 6_000);
  assert.equal(advanceTaskStatusClock(again, "waiting", 7_000).since, 7_000);
  assert.equal(advanceTaskStatusClock(again, "working", 6_000 + TASK_STATUS_CLOCK_STALE_MS + 1).since, 6_000 + TASK_STATUS_CLOCK_STALE_MS + 1);
});
