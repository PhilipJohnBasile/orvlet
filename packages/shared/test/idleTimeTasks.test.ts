// Run with: TZ=America/New_York pnpm exec tsx --test packages/shared/test/idleTimeTasks.test.ts
// Idle-time tasks (specs/idle-time-tasks.md, row 1625): the wait reasons and their order, allowed
// hours that wrap midnight, the recheck time, the window end for "stop at the end", the queue states
// and positions, the strict schemas and the dispatch mode.
import assert from "node:assert/strict";
import test from "node:test";
import {
  IDLE_TASK_BATTERY_REASON,
  IDLE_TASK_RECHECK_MS,
  IDLE_TASK_RUNNING_REASON,
  IDLE_TASK_SIGNALS_MISSING_REASON,
  IDLE_TASK_THERMAL_REASON,
  IDLE_TASK_UNREADABLE_REASON,
  hostCronRunMessageSchema,
  idleTaskConditionsSchema,
  idleTaskDispatchMode,
  idleTaskQueuePositions,
  idleTaskQueueStatus,
  idleTaskRecheckAt,
  idleTaskWaitReason,
  idleTaskWindowEndAt,
  isInsideAllowedHours,
  parseIdleTaskConditions,
  type IdleTaskConditions,
  type IdleTaskSignals,
} from "../src/index.js";

const at = (hours: number, minutes = 0) => new Date(2026, 9, 20, hours, minutes, 0, 0);
const free: IdleTaskSignals = { idleSeconds: 3_600, runningTaskCount: 0, onBatteryPower: false, thermalState: "nominal" };
const base: IdleTaskConditions = { idleMinutes: 10, requireAcPower: true };

test("a free Mac starts the task; each busy signal gives its reason", () => {
  assert.equal(idleTaskWaitReason(base, free, at(12)), null);
  assert.equal(idleTaskWaitReason(base, undefined, at(12)), IDLE_TASK_SIGNALS_MISSING_REASON, "missing signals fail closed");
  assert.equal(idleTaskWaitReason("unreadable", free, at(12)), IDLE_TASK_UNREADABLE_REASON);
  assert.equal(idleTaskWaitReason(base, { ...free, runningTaskCount: 1 }, at(12)), IDLE_TASK_RUNNING_REASON);
  assert.equal(idleTaskWaitReason(base, { ...free, onBatteryPower: true }, at(12)), IDLE_TASK_BATTERY_REASON);
  assert.equal(idleTaskWaitReason({ ...base, requireAcPower: false }, { ...free, onBatteryPower: true }, at(12)), null);
  assert.equal(idleTaskWaitReason(base, { ...free, thermalState: "serious" }, at(12)), IDLE_TASK_THERMAL_REASON);
  assert.equal(idleTaskWaitReason(base, { ...free, thermalState: "critical" }, at(12)), IDLE_TASK_THERMAL_REASON);
  assert.equal(idleTaskWaitReason(base, { ...free, thermalState: "fair" }, at(12)), null);
  assert.equal(idleTaskWaitReason(base, { ...free, idleSeconds: 599 }, at(12)), "Waiting until this Mac has been idle for 10 minutes.");
  assert.equal(idleTaskWaitReason({ ...base, idleMinutes: 1 }, { ...free, idleSeconds: 0 }, at(12)), "Waiting until this Mac has been idle for 1 minute.");
  assert.equal(idleTaskWaitReason({ ...base, idleMinutes: 0 }, { ...free, idleSeconds: 0 }, at(12)), null, "0 does not wait for input");
});

test("reasons come in the documented order", () => {
  const busy: IdleTaskSignals = { idleSeconds: 0, runningTaskCount: 2, onBatteryPower: true, thermalState: "critical" };
  const night: IdleTaskConditions = { ...base, allowedHours: { startMinute: 22 * 60, endMinute: 7 * 60 } };
  assert.equal(idleTaskWaitReason(night, busy, at(12)), "Waiting for the allowed hours (22:00–07:00).");
  assert.equal(idleTaskWaitReason(night, busy, at(23)), IDLE_TASK_RUNNING_REASON);
  assert.equal(idleTaskWaitReason(night, { ...busy, runningTaskCount: 0 }, at(23)), IDLE_TASK_BATTERY_REASON);
  assert.equal(idleTaskWaitReason(night, { ...busy, runningTaskCount: 0, onBatteryPower: false }, at(23)), IDLE_TASK_THERMAL_REASON);
});

test("allowed hours, including a window across midnight", () => {
  const night = { allowedHours: { startMinute: 22 * 60, endMinute: 7 * 60 } };
  assert.equal(isInsideAllowedHours(night, at(22)), true);
  assert.equal(isInsideAllowedHours(night, at(3)), true);
  assert.equal(isInsideAllowedHours(night, at(6, 59)), true);
  assert.equal(isInsideAllowedHours(night, at(7)), false, "the end is exclusive");
  assert.equal(isInsideAllowedHours(night, at(12)), false);
  const day = { allowedHours: { startMinute: 9 * 60, endMinute: 17 * 60 + 30 } };
  assert.equal(isInsideAllowedHours(day, at(9)), true);
  assert.equal(isInsideAllowedHours(day, at(17, 29)), true);
  assert.equal(isInsideAllowedHours(day, at(17, 30)), false);
  assert.equal(isInsideAllowedHours({}, at(4)), true, "no window means any time");
});

test("recheck one minute later, or at the start of the allowed hours", () => {
  const night: IdleTaskConditions = { ...base, allowedHours: { startMinute: 22 * 60, endMinute: 7 * 60 } };
  assert.equal(idleTaskRecheckAt(base, at(12)), at(12).getTime() + IDLE_TASK_RECHECK_MS);
  assert.equal(idleTaskRecheckAt(night, at(23)), at(23).getTime() + IDLE_TASK_RECHECK_MS, "inside the window");
  assert.equal(idleTaskRecheckAt(night, at(12)), at(22).getTime(), "outside: the start of the window today");
  assert.equal(idleTaskRecheckAt(night, at(21, 59)), at(21, 59).getTime() + IDLE_TASK_RECHECK_MS, "the start is under a minute away");
  const early: IdleTaskConditions = { ...base, allowedHours: { startMinute: 1 * 60, endMinute: 2 * 60 } };
  assert.equal(idleTaskRecheckAt(early, at(3)), new Date(2026, 9, 21, 1, 0).getTime(), "a start already past today is tomorrow");
});

test("the window end of a running task", () => {
  const night: IdleTaskConditions = { ...base, allowedHours: { startMinute: 22 * 60, endMinute: 7 * 60 }, stopAtWindowEnd: true };
  assert.equal(idleTaskWindowEndAt(night, at(23)), new Date(2026, 9, 21, 7, 0).getTime());
  assert.equal(idleTaskWindowEndAt(night, at(3)), at(7).getTime());
  assert.equal(idleTaskWindowEndAt(night, at(12)), null, "outside the window");
  assert.equal(idleTaskWindowEndAt(base, at(12)), null, "no window");
});

test("the strict schemas", () => {
  assert.equal(idleTaskConditionsSchema.safeParse(base).success, true);
  assert.equal(idleTaskConditionsSchema.safeParse({ ...base, idleMinutes: 241 }).success, false);
  assert.equal(idleTaskConditionsSchema.safeParse({ ...base, idleMinutes: 1.5 }).success, false);
  assert.equal(idleTaskConditionsSchema.safeParse({ ...base, extra: true }).success, false);
  assert.equal(idleTaskConditionsSchema.safeParse({ ...base, allowedHours: { startMinute: 60, endMinute: 60 } }).success, false);
  assert.equal(idleTaskConditionsSchema.safeParse({ ...base, allowedHours: { startMinute: 60, endMinute: 1440 } }).success, false);
  assert.equal(idleTaskConditionsSchema.safeParse({ ...base, stopAtWindowEnd: true }).success, false, "stop needs a window");
  assert.equal(parseIdleTaskConditions(null), undefined);
  assert.deepEqual(parseIdleTaskConditions(JSON.stringify(base)), base);
  assert.equal(parseIdleTaskConditions("not json"), "unreadable");
  assert.equal(parseIdleTaskConditions(JSON.stringify({ idleMinutes: -1, requireAcPower: true })), "unreadable");
  const message = { type: "cron-run", automationId: "a", runId: "a:1", workspacePath: "/p", prompt: "x" };
  assert.equal(hostCronRunMessageSchema.safeParse({ ...message, userActivity: { idleSeconds: 1, runningTaskCount: 0 } }).success, true, "an older Main still validates");
  assert.equal(hostCronRunMessageSchema.safeParse({ ...message, userActivity: free }).success, true);
  assert.equal(hostCronRunMessageSchema.safeParse({ ...message, userActivity: { ...free, thermalState: "melting" } }).success, false);
  assert.equal(hostCronRunMessageSchema.safeParse({ ...message, userActivity: { ...free, other: 1 } }).success, false);
});

test("idle-time runs never use an auto-approving mode", () => {
  assert.equal(idleTaskDispatchMode("plan"), "plan");
  assert.equal(idleTaskDispatchMode("build"), "build");
  for (const mode of ["yolo", "auto", "autoEdit", "edit", "turbo", undefined, "nonsense"]) {
    assert.equal(idleTaskDispatchMode(mode), "build", String(mode));
  }
});

test("queue states and positions", () => {
  const active = { enabled: true, lifecycleStatus: "active" as const };
  assert.equal(idleTaskQueueStatus(active), "queued");
  assert.equal(idleTaskQueueStatus({ ...active, idleWaitReason: IDLE_TASK_RUNNING_REASON }), "waiting");
  assert.equal(idleTaskQueueStatus({ enabled: false, lifecycleStatus: "paused" }), "cancelled");
  const done = { enabled: false, lifecycleStatus: "completed" as const };
  assert.equal(idleTaskQueueStatus(done, { dispatchStatus: "dispatched", outcome: "running" }), "running");
  assert.equal(idleTaskQueueStatus(done, { dispatchStatus: "dispatched" }), "running");
  assert.equal(idleTaskQueueStatus(done, { dispatchStatus: "dispatched", outcome: "succeeded" }), "completed");
  assert.equal(idleTaskQueueStatus(done, { dispatchStatus: "dispatched", outcome: "failed" }), "failed");
  assert.equal(idleTaskQueueStatus(done, { dispatchStatus: "dispatched", outcome: "stopped" }), "stopped");
  assert.equal(idleTaskQueueStatus({ enabled: false, lifecycleStatus: "failed" }, { dispatchStatus: "failed_to_dispatch" }), "failed");
  assert.equal(idleTaskQueueStatus({ enabled: false, lifecycleStatus: "failed" }), "failed");
  const positions = idleTaskQueuePositions([
    { automationId: "c", createdAt: 3, status: "queued" },
    { automationId: "a", createdAt: 1, status: "waiting" },
    { automationId: "b", createdAt: 2, status: "running" },
    { automationId: "d", createdAt: 4, status: "cancelled" },
    { automationId: "e", createdAt: 5, status: "waiting" },
  ]);
  assert.deepEqual([...positions.entries()], [["a", 1], ["c", 2], ["e", 3]]);
});
