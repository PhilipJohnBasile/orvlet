// Run with: TZ=America/New_York pnpm exec tsx --test tests/cron-run-idle-task.row1625.test.ts
// specs/idle-time-tasks.md: the Local Host's admission of an idle-time task (checkIdleTaskRunnable)
// uses the stored conditions and Main's local signals; a waiting task is deferred with its reason and
// recheck time; a manual run and an ordinary automation are not checked; missing signals and
// unreadable conditions fail closed; "stop at the end" gives the end of the current allowed hours.
// Main's signal reader (readIdleTaskSignals) reports power and thermal state from powerMonitor.
import assert from "node:assert/strict";
import test from "node:test";
import {
  IDLE_TASK_RECHECK_MS,
  IDLE_TASK_RUNNING_REASON,
  IDLE_TASK_SIGNALS_MISSING_REASON,
  IDLE_TASK_UNREADABLE_REASON,
  type IdleTaskConditions,
} from "../packages/shared/src/index.ts";
import {
  checkIdleTaskRunnable,
  CronRunDeferredError,
  DotResearchDeferredError,
  idleTaskRunStopAt,
} from "../packages/desktop/src/host/cronRunTask.ts";
import { readIdleTaskSignals } from "../packages/desktop/src/main/idleTaskSignals.ts";

const noon = new Date(2026, 9, 20, 12, 0).getTime();
const free = { idleSeconds: 3_600, runningTaskCount: 0, onBatteryPower: false, thermalState: "nominal" as const };
const conditions: IdleTaskConditions = { idleMinutes: 10, requireAcPower: true };

function deferral(run: () => void): CronRunDeferredError {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof CronRunDeferredError, String(error));
    return error;
  }
  assert.fail("expected the run to wait");
}

test("a free Mac starts a scheduled idle-time task; a busy one defers it with the reason", () => {
  assert.doesNotThrow(() => checkIdleTaskRunnable({ idleConditions: conditions, trigger: "schedule", userActivity: free, now: noon }));
  const running = deferral(() => checkIdleTaskRunnable({ idleConditions: conditions, trigger: "schedule", userActivity: { ...free, runningTaskCount: 1 }, now: noon }));
  assert.equal(running.message, IDLE_TASK_RUNNING_REASON);
  assert.equal(running.retryAt, noon + IDLE_TASK_RECHECK_MS);
  const window = deferral(() =>
    checkIdleTaskRunnable({
      idleConditions: { ...conditions, allowedHours: { startMinute: 22 * 60, endMinute: 6 * 60 } },
      trigger: "schedule",
      userActivity: free,
      now: noon,
    }),
  );
  assert.equal(window.message, "Waiting for the allowed hours (22:00–06:00).");
  assert.equal(window.retryAt, new Date(2026, 9, 20, 22, 0).getTime(), "checked again when the hours begin");
});

test("fail closed without signals or with unreadable conditions", () => {
  assert.equal(deferral(() => checkIdleTaskRunnable({ idleConditions: conditions, trigger: "schedule", userActivity: undefined, now: noon })).message, IDLE_TASK_SIGNALS_MISSING_REASON);
  assert.equal(deferral(() => checkIdleTaskRunnable({ idleConditions: "unreadable", trigger: "schedule", userActivity: free, now: noon })).message, IDLE_TASK_UNREADABLE_REASON);
});

test("a manual run and an ordinary automation are not checked", () => {
  assert.doesNotThrow(() => checkIdleTaskRunnable({ idleConditions: conditions, trigger: "manual", userActivity: undefined, now: noon }));
  assert.doesNotThrow(() => checkIdleTaskRunnable({ idleConditions: undefined, trigger: "schedule", userActivity: undefined, now: noon }));
});

test("research deferrals share the deferred error the Host maps to failureKind deferred", () => {
  assert.ok(new DotResearchDeferredError("Research waits while a task is running.", 1) instanceof CronRunDeferredError);
});

test("stop at the end of the allowed hours", () => {
  const night: IdleTaskConditions = { ...conditions, allowedHours: { startMinute: 22 * 60, endMinute: 6 * 60 }, stopAtWindowEnd: true };
  const late = new Date(2026, 9, 20, 23, 30).getTime();
  assert.equal(idleTaskRunStopAt(night, late), new Date(2026, 9, 21, 6, 0).getTime());
  assert.equal(idleTaskRunStopAt({ ...night, stopAtWindowEnd: false }, late), undefined);
  assert.equal(idleTaskRunStopAt(conditions, late), undefined);
  assert.equal(idleTaskRunStopAt("unreadable", late), undefined);
  assert.equal(idleTaskRunStopAt(undefined, late), undefined);
});

test("Main reads power and thermal state from powerMonitor", () => {
  const monitor = (battery: boolean, thermal: string) => ({
    getSystemIdleTime: () => 120,
    isOnBatteryPower: () => battery,
    getCurrentThermalState: () => thermal,
  });
  assert.deepEqual(readIdleTaskSignals({ powerMonitor: monitor(true, "serious"), runningTaskCount: () => 2, platform: "darwin" }), {
    idleSeconds: 120,
    runningTaskCount: 2,
    onBatteryPower: true,
    thermalState: "serious",
  });
  assert.equal(readIdleTaskSignals({ powerMonitor: monitor(false, "serious"), runningTaskCount: () => 0, platform: "linux" }).thermalState, "unknown", "macOS only");
  assert.equal(readIdleTaskSignals({ powerMonitor: monitor(false, "boiling"), runningTaskCount: () => 0, platform: "darwin" }).thermalState, "unknown");
});
