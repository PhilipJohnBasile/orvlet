// The frame wait is bounded by time, not by a pass count (row 1002 verifier finding: the old
// 150-pass bound failed while seven builds starved the Markdown worker).
import assert from "node:assert/strict";
import { test } from "node:test";
import { TUI_TEST_FRAME_DEADLINE_MS, waitForFrameWhere } from "./frame-wait.ts";

function fakeMachine(passMs: number, readyAtMs: number) {
  let clock = 0;
  let passes = 0;
  return {
    get passes() { return passes; },
    now: () => clock,
    step: async () => { passes += 1; clock += passMs; },
    capture: () => (clock >= readyAtMs ? "Answer 1." : "Thinking"),
  };
}

test("a frame that arrives after many passes still settles within the deadline", async () => {
  // 20 ms passes, the worker finishes 8 s in: 400 passes, far beyond the old 150-pass bound.
  const machine = fakeMachine(20, 8_000);
  const frame = await waitForFrameWhere({ ...machine, predicate: (text) => text.includes("Answer 1.") });
  assert.equal(frame, "Answer 1.");
  assert.equal(machine.passes, 400);
});

test("a frame that never arrives fails at the deadline with the last frame", async () => {
  const machine = fakeMachine(20, Number.POSITIVE_INFINITY);
  await assert.rejects(
    waitForFrameWhere({ ...machine, predicate: (text) => text.includes("Answer 1.") }),
    (error: Error) => error.message.startsWith(`Frame did not settle within ${TUI_TEST_FRAME_DEADLINE_MS} ms.`)
      && error.message.endsWith("Last frame:\nThinking"),
  );
  assert.equal(machine.passes, TUI_TEST_FRAME_DEADLINE_MS / 20);
});

test("a frame already drawn returns without a pass", async () => {
  const machine = fakeMachine(20, 0);
  assert.equal(await waitForFrameWhere({ ...machine, predicate: () => true }), "Answer 1.");
  assert.equal(machine.passes, 0);
});
