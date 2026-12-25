import assert from "node:assert/strict";
import test from "node:test";
import {
  createNotificationBatcher,
  createPendingRequestTracker,
} from "../src/notification-center/notificationBatcher.js";

function harness(stillLit: (n: { taskId: string; n: number }) => boolean = () => true) {
  const timers: { cb: () => void; ms: number }[] = [];
  const delivered: { taskId: string; n: number }[][] = [];
  const batcher = createNotificationBatcher<{ taskId: string; n: number }>({
    stillLit,
    deliver: (b) => delivered.push([...b]),
    setTimer: (cb, ms) => { timers.push({ cb, ms }); return timers.length - 1; },
    clearTimer: () => {},
  });
  return { batcher, timers, delivered };
}

test("edges within the window flush once; the latest event per task wins", () => {
  const { batcher, timers, delivered } = harness();
  batcher.push({ taskId: "a", n: 1 });
  batcher.push({ taskId: "b", n: 1 });
  batcher.push({ taskId: "a", n: 2 });
  assert.equal(timers.length, 1);
  assert.equal(timers[0]!.ms, 1000);
  timers[0]!.cb();
  assert.deepEqual(delivered, [[{ taskId: "b", n: 1 }, { taskId: "a", n: 2 }]]);
});
test("pending tracker: a background session noted from the index stays lit; answered and forgotten sessions do not (row 2045)", () => {
  const tracker = createPendingRequestTracker();
  // A background approval the open-conversation hook never saw: unlit until the index notes it.
  assert.equal(tracker.isStillLit({ taskId: "bg", requestId: "r1" }), false);
  tracker.note("bg", ["r1"]);
  assert.equal(tracker.isStillLit({ taskId: "bg", requestId: "r1" }), true);
  // Answered before the flush: the next note drops the id.
  tracker.note("bg", []);
  assert.equal(tracker.isStillLit({ taskId: "bg", requestId: "r1" }), false);
  // Left the index: forgotten.
  tracker.note("gone", ["r2"]);
  tracker.forget("gone");
  assert.equal(tracker.isStillLit({ taskId: "gone", requestId: "r2" }), false);
  // No request id (terminal states) is always lit.
  assert.equal(tracker.isStillLit({ taskId: "any" }), true);
});
test("an edge answered before the flush is dropped; empty batches deliver nothing", () => {
  const answered = new Set(["a"]);
  const { batcher, timers, delivered } = harness((n) => !answered.has(n.taskId));
  batcher.push({ taskId: "a", n: 1 });
  timers[0]!.cb();
  assert.deepEqual(delivered, []);
  batcher.push({ taskId: "b", n: 1 });
  assert.equal(timers.length, 2);
  timers[1]!.cb();
  assert.equal(delivered.length, 1);
});
