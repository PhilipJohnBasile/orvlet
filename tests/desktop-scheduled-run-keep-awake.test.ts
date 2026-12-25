// specs/scheduled-tasks.md "Keeping the Mac awake during a scheduled run": Main holds the blocker
// while a Host reports a run in flight, releases it on the end message, a Host exit or the cap.
import assert from "node:assert/strict";
import test from "node:test";
import {
  createScheduledRunKeepAwake,
  SCHEDULED_RUN_KEEP_AWAKE_MAX_MS,
} from "../packages/desktop/src/main/desktopScheduledRunKeepAwake.ts";

function fakeTimers() {
  const timers = new Map<number, () => void>();
  let next = 1;
  return {
    timers,
    api: {
      setTimeout: (callback: () => void, ms: number) => {
        assert.equal(ms, SCHEDULED_RUN_KEEP_AWAKE_MAX_MS);
        const id = next++;
        timers.set(id, callback);
        return id;
      },
      clearTimeout: (handle: unknown) => void timers.delete(handle as number),
    },
  };
}

test("scheduled runs hold the keep-awake state until they end, their Host exits or the cap passes", () => {
  const { timers, api } = fakeTimers();
  let changes = 0;
  const keepAwake = createScheduledRunKeepAwake(() => changes++, api);
  assert.equal(keepAwake.isActive(), false);
  keepAwake.report({ hostKey: "window-1", runId: "a:1", active: true });
  keepAwake.report({ hostKey: "window-2", runId: "b:1", active: true });
  assert.equal(keepAwake.isActive(), true);
  keepAwake.report({ hostKey: "window-1", runId: "a:1", active: false });
  assert.deepEqual(keepAwake.activeRunIds(), ["b:1"]);
  keepAwake.clearHost("window-2");
  assert.equal(keepAwake.isActive(), false);
  assert.equal(timers.size, 0);
  keepAwake.report({ hostKey: "window-1", runId: "c:1", active: true });
  [...timers.values()][0]!();
  assert.equal(keepAwake.isActive(), false, "released after the cap without an end message");
  assert.ok(changes >= 5);
});
