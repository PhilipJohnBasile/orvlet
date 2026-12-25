import assert from "node:assert/strict";
import test from "node:test";
import {
  BoundaryKillSwitchService,
  createBoundaryKillSwitchPortsFromServices,
  executeBoundaryKillSwitch,
} from "../src/safety/boundaryKillSwitch.ts";

test("executeBoundaryKillSwitch atomically aborts active turns and pauses enabled schedules for the matching workspaceIdentity", async () => {
  const aborted: string[] = [];
  const paused: string[] = [];
  const cancelledRuns: string[] = [];

  const report = await executeBoundaryKillSwitch(
    {
      workspacePath: "/Users/dev/orvlet",
      workspaceIdentity: "remote:ssh:studio:/Users/dev/orvlet",
      reason: "Operator triggered pre-run kill switch",
      targetTurns: [
        {
          taskId: "turn-1",
          workspacePath: "/Users/dev/orvlet",
          workspaceIdentity: "remote:ssh:studio:/Users/dev/orvlet",
        },
        // Local workspace with identical path must NOT be touched.
        {
          taskId: "turn-local-different-identity",
          workspacePath: "/Users/dev/orvlet",
        },
      ],
    },
    {
      listRunningTurns: async () => [
        {
          taskId: "turn-1",
          workspacePath: "/Users/dev/orvlet",
          workspaceIdentity: "remote:ssh:studio:/Users/dev/orvlet",
        },
        {
          taskId: "turn-2",
          workspacePath: "/Users/dev/orvlet",
          workspaceIdentity: "remote:ssh:studio:/Users/dev/orvlet",
        },
      ],
      abortTurn: async ({ taskId }) => {
        aborted.push(taskId);
      },
      listActiveAutomations: async () => [
        {
          automationId: "sched-a",
          enabled: true,
          workspacePath: "/Users/dev/orvlet",
          workspaceIdentity: "remote:ssh:studio:/Users/dev/orvlet",
          activeRunId: "run-99",
        },
        {
          automationId: "sched-already-paused",
          enabled: false,
          workspacePath: "/Users/dev/orvlet",
          workspaceIdentity: "remote:ssh:studio:/Users/dev/orvlet",
        },
        {
          automationId: "sched-other-host",
          enabled: true,
          workspacePath: "/Users/dev/orvlet",
        },
      ],
      pauseAutomation: async ({ automationId }) => {
        paused.push(automationId);
      },
      cancelAutomationRun: async ({ runId }) => {
        cancelledRuns.push(runId);
        return true;
      },
    },
  );

  assert.equal(report.status, "completed");
  assert.equal(report.workspaceKey, "remote:ssh:studio:/Users/dev/orvlet");
  assert.deepEqual(report.abortedTurnIds, ["turn-1", "turn-2"]);
  assert.deepEqual(report.pausedScheduleIds, ["sched-a"]);
  assert.deepEqual(report.cancelledAutomationRunIds, ["run-99"]);
  assert.deepEqual(report.errors, []);
  assert.deepEqual(aborted, ["turn-1", "turn-2"]);
  assert.deepEqual(paused, ["sched-a"]);
  assert.deepEqual(cancelledRuns, ["run-99"]);
});

test("executeBoundaryKillSwitch reports partial failures transparently without aborting remaining stops", async () => {
  const report = await executeBoundaryKillSwitch(
    {
      workspacePath: "/repo",
      targetTurns: [
        { taskId: "turn-ok", workspacePath: "/repo" },
        { taskId: "turn-fail", workspacePath: "/repo" },
      ],
      targetAutomationIds: ["sched-ok", "sched-fail"],
    },
    {
      abortTurn: async ({ taskId }) => {
        if (taskId === "turn-fail") throw new Error("IPC pipe closed");
      },
      pauseAutomation: async ({ automationId }) => {
        if (automationId === "sched-fail") throw new Error("SQLite locked");
      },
    },
  );

  assert.equal(report.status, "partial");
  assert.deepEqual(report.abortedTurnIds, ["turn-ok"]);
  assert.deepEqual(report.pausedScheduleIds, ["sched-ok"]);
  assert.equal(report.errors.length, 2);
  assert.deepEqual(report.errors[0], {
    kind: "turn-abort",
    targetId: "turn-fail",
    message: "IPC pipe closed",
  });
  assert.deepEqual(report.errors[1], {
    kind: "schedule-pause",
    targetId: "sched-fail",
    message: "SQLite locked",
  });
});

test("createBoundaryKillSwitchPortsFromServices wires TaskService.stopGeneration and AutomationService.setEnabled(false)", async () => {
  const stopped: string[] = [];
  const disabled: Array<{ id: string; enabled: boolean }> = [];
  const cancelled: string[] = [];

  const ports = createBoundaryKillSwitchPortsFromServices({
    taskService: {
      stopGeneration: async ({ taskId }) => {
        stopped.push(taskId);
      },
    },
    automationService: {
      list: async () => [
        {
          automationId: "auto-1",
          enabled: true,
          workspacePath: "/repo",
        } as never,
      ],
      setEnabled: async (id, enabled) => {
        disabled.push({ id, enabled });
      },
      cancelRun: async (runId) => {
        cancelled.push(runId);
        return true;
      },
    },
    listRunningTurns: async () => [{ taskId: "task-live-1", workspacePath: "/repo" }],
  });

  const service = new BoundaryKillSwitchService(ports);
  const report = await service.execute({
    workspacePath: "/repo",
    targetAutomationRunIds: ["auto-run-7"],
  });

  assert.equal(report.status, "completed");
  assert.deepEqual(stopped, ["task-live-1"]);
  assert.deepEqual(disabled, [{ id: "auto-1", enabled: false }]);
  assert.deepEqual(cancelled, ["auto-run-7"]);

  // No active targets returns noop cleanly.
  const noop = await executeBoundaryKillSwitch(
    { workspacePath: "/repo" },
    {
      abortTurn: async () => undefined,
      pauseAutomation: async () => undefined,
    },
  );
  assert.equal(noop.status, "noop");
});
