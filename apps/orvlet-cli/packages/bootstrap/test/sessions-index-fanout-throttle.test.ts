// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/sessions-index-fanout-throttle.test.ts
// specs/dynamic-workflows.md "Task index publishing during workflow progress": a burst of workflow
// progress events publishes the task summary at most once per window, and the last state arrives
// within one window.
import assert from "node:assert/strict";
import test from "node:test";
import {
  SessionsIndexFanoutThrottle,
  WORKFLOW_PROGRESS_INDEX_FANOUT_MS,
} from "../src/orvlet-protocol-v4/sessions-index-fanout-throttle.ts";

function harness() {
  const published: string[] = [];
  const timers = new Map<number, () => void>();
  let nextId = 1;
  let throttle: SessionsIndexFanoutThrottle;
  throttle = new SessionsIndexFanoutThrottle({
    publish: (sessionId) => {
      published.push(sessionId);
      throttle.notePublished(sessionId);
    },
    setTimer: (callback) => {
      const id = nextId++;
      timers.set(id, callback);
      return id;
    },
    clearTimer: (handle) => {
      timers.delete(handle as number);
    },
  });
  const elapse = () => {
    const due = [...timers.entries()];
    timers.clear();
    for (const [, callback] of due) callback();
  };
  return { published, timers, elapse, throttle: () => throttle };
}

test("the window is 250 ms", () => {
  assert.equal(WORKFLOW_PROGRESS_INDEX_FANOUT_MS, 250);
});

test("a burst publishes once immediately and once at the end of the window", () => {
  const h = harness();
  for (let i = 0; i < 1_000; i += 1) h.throttle().request("s1");
  assert.deepEqual(h.published, ["s1"], "leading edge");
  h.elapse();
  assert.deepEqual(h.published, ["s1", "s1"], "trailing edge carries the merged progress");
  h.elapse();
  assert.deepEqual(h.published, ["s1", "s1"], "a quiet window closes without publishing");
  assert.equal(h.timers.size, 0);
  h.throttle().request("s1");
  assert.equal(h.published.length, 3, "the next event after quiet is a leading edge again");
});

test("an immediate publish satisfies the pending trailing publish", () => {
  const h = harness();
  h.throttle().request("s1");
  h.throttle().request("s1");
  // A non-progress event publishes the current summary right away (gateway path).
  h.throttle().notePublished("s1");
  h.elapse();
  assert.deepEqual(h.published, ["s1"]);
});

test("sessions have independent windows and cleanup clears timers", () => {
  const h = harness();
  h.throttle().request("s1");
  h.throttle().request("s2");
  assert.deepEqual(h.published, ["s1", "s2"]);
  h.throttle().request("s1");
  h.throttle().clearSession("s1");
  assert.equal(h.timers.size, 1);
  h.throttle().clear();
  assert.equal(h.timers.size, 0);
  h.elapse();
  assert.deepEqual(h.published, ["s1", "s2"]);
});
