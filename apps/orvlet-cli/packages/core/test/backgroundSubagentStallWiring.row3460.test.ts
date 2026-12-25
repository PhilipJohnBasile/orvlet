// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3460: live wiring of BackgroundSubagentStallClock into createExploreSubagentPort and dequeue staleness validation.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionEventType, type SessionId, type TraceContext } from "@orvlet/contracts";
import { InMemoryRuntimeTaskRegistry } from "../src/runtime-task/registry.ts";
import {
  createExploreSubagentPort,
  type ExploreSubagentRuntimeRequest,
  type ParentTaskNotificationCommand,
} from "../src/subagent/runner.ts";
import {
  enqueueBackgroundTaskNotification,
  shouldSuppressTaskNotificationRuntimeCommand,
} from "../src/runtime/methods/background-notifications.ts";
import {
  createRuntimeCommandQueue,
  type TaskNotificationRuntimeCommand,
} from "../src/runtime/command-queue.ts";

const trace = { traceId: "trace_stall", spanId: "span_stall" } as unknown as TraceContext;

test("row 3460: live background subagent emits <background-agent-stall> after configured delay, backs off, resets on real progress, pauses on permission, and cleans up on completion", async () => {
  const outputRootDir = await mkdtemp(join(tmpdir(), "orvlet-bg-stall-"));
  const registry = new InMemoryRuntimeTaskRegistry();
  const notifications: ParentTaskNotificationCommand[] = [];

  let now = 500_000;
  let scheduledCb: (() => void) | null = null;
  let scheduledDelay: number | null = null;
  let activeTimers = 0;

  let capturedRequest!: ExploreSubagentRuntimeRequest;
  let finishChild!: () => void;
  const childDone = new Promise<void>((resolve) => {
    finishChild = resolve;
  });

  const port = createExploreSubagentPort({
    outputRootDir,
    runtimeTaskRegistry: registry,
    createAgentId: () => "agent_stall_1",
    emitParentEvent: async () => undefined,
    enqueueParentTaskNotification: (notification) => {
      notifications.push(notification);
      return undefined;
    },
    backgroundStall: {
      firstAfterMs: 60_000,
      maxIntervalMs: 240_000,
      now: () => now,
      setTimer: (cb, delayMs) => {
        let settled = false;
        const wrapped = () => {
          if (settled) return;
          settled = true;
          activeTimers -= 1;
          if (scheduledCb === wrapped) scheduledCb = null;
          cb();
        };
        scheduledCb = wrapped;
        scheduledDelay = delayMs;
        activeTimers += 1;
        return () => {
          if (settled) return;
          settled = true;
          activeTimers -= 1;
          if (scheduledCb === wrapped) scheduledCb = null;
        };
      },
    },
    runExploreAgent: async (request) => {
      capturedRequest = request;
      await request.onSessionReady?.();
      await childDone;
      return { response: "finished cleanly", traceId: trace.traceId, events: [] };
    },
  });

  try {
    await port.start!({
      sessionId: "sess_parent" as SessionId,
      parentToolCallId: "call_parent",
      agentType: "general-purpose",
      description: "Run slow integration tests",
      prompt: "Run suite",
      workingDirectory: outputRootDir,
      workspaceRoot: outputRootDir,
      trace,
    });

    assert.equal(activeTimers, 1, "stall timer must be armed when background subagent starts");
    assert.equal(scheduledDelay, 60_000);
    assert.equal(notifications.length, 0);

    // Real tool start schedules tool summary; noisy ToolCallProgress heartbeat does NOT advance progress.
    capturedRequest.reportEvent?.({
      type: SessionEventType.ToolCallScheduled,
      payload: { toolCallId: "tc-bash", toolName: "Bash", input: { command: "pnpm test:integration" } },
    });
    capturedRequest.reportEvent?.({
      type: SessionEventType.ToolCallStarted,
      payload: { toolCallId: "tc-bash", toolName: "Bash" },
    });

    now += 30_000;
    capturedRequest.reportEvent?.({
      type: SessionEventType.ToolCallProgress,
      payload: { toolCallId: "tc-bash", stdout: "still running..." },
    });
    assert.equal(scheduledDelay, 30_000, "ToolCallProgress heartbeat must not reset the stall timer");

    // Advance past firstAfterMs -> stall reminder fires with <background-agent-stall> and stallCheck.
    now += 30_000;
    scheduledCb?.();
    assert.equal(notifications.length, 1);
    assert.ok(notifications[0]!.text.includes("<background-agent-stall>"));
    assert.ok(!notifications[0]!.text.includes("<task-notification>"));
    assert.ok(notifications[0]!.text.includes("pnpm test:integration"));
    assert.ok(notifications[0]!.stallCheck?.executionId);
    assert.equal(notifications[0]!.stallCheck?.lastProgressAt, 500_000);
    // Exponential backoff schedules 2x delay next (120_000 ms).
    assert.equal(scheduledDelay, 120_000);

    // Pending permission pauses the stall clock (cancels active timer).
    capturedRequest.reportEvent?.({
      type: SessionEventType.PermissionRequested,
      payload: { toolCallId: "tc-perm", requestId: "req-perm" },
    });
    assert.equal(activeTimers, 0, "pending user approval must pause the stall timer");
    assert.equal(scheduledCb, null);

    // Resolving permission resets progress clock and restarts 60_000 ms first interval.
    now += 45_000;
    capturedRequest.reportEvent?.({
      type: SessionEventType.PermissionResolved,
      payload: { toolCallId: "tc-perm", requestId: "req-perm" },
    });
    assert.equal(activeTimers, 1);
    assert.equal(scheduledDelay, 60_000);

    // Real progress (ToolCallResult) resets progress timestamp cleanly; earlier stallCheck is now stale.
    now += 20_000;
    capturedRequest.reportEvent?.({
      type: SessionEventType.ToolCallResult,
      payload: { toolCallId: "tc-bash" },
    });
    assert.equal(scheduledDelay, 60_000);

    // Verify dequeue-time staleness suppression in AgentRuntime background-notifications:
    // the older stall notice (lastProgressAt = 500_000) is dropped, while a fresh one passes.
    const queue = createRuntimeCommandQueue();
    let ledgerWrites = 0;
    const fakeRuntime = {
      shuttingDown: false,
      branchGeneration: 0,
      runtimeTaskRegistry: registry,
      runtimeCommandQueue: queue,
      backgroundTaskNotificationsSealed: false,
      config: { taskType: "interactive" },
      sessionId: "sess_parent",
      sessionStore: {
        saveSessionInput: () => {
          ledgerWrites += 1;
          return Promise.resolve();
        },
      },
      enqueueRuntimeCommand: (command: TaskNotificationRuntimeCommand) => {
        queue.enqueue(command);
      },
    };
    enqueueBackgroundTaskNotification.call(fakeRuntime as never, notifications[0]!);
    assert.equal(ledgerWrites, 0, "transient stall notices must not write to durable restart ledger");
    const queuedCommand = queue.dequeue() as TaskNotificationRuntimeCommand;
    assert.ok(queuedCommand);
    assert.equal(
      shouldSuppressTaskNotificationRuntimeCommand.call(fakeRuntime as never, queuedCommand),
      true,
      "stale stall notice must be suppressed at dequeue once child resumed progress",
    );

    // Finishing the child clears the stall timer cleanly AND still delivers the terminal <task-notification>!
    finishChild();
    const deadline = Date.now() + 5_000;
    while ((await port.getTask!("agent_stall_1"))?.status === "running" && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal((await port.getTask!("agent_stall_1"))?.status, "completed");
    assert.equal(activeTimers, 0, "stall timer must be cleared when background subagent finishes");
    assert.equal(notifications.length, 2, "terminal <task-notification> must still be enqueued after stall reminders");
    assert.ok(notifications[1]!.text.includes("<task-notification>"));
    assert.equal(notifications[1]!.stallCheck, undefined);
  } finally {
    finishChild();
    await rm(outputRootDir, { recursive: true, force: true });
  }
});

test("row 3460: foreground subagent promoted to background starts stall clock and cancels timer on stopTask", async () => {
  const outputRootDir = await mkdtemp(join(tmpdir(), "orvlet-fg-to-bg-stall-"));
  const registry = new InMemoryRuntimeTaskRegistry();
  const notifications: ParentTaskNotificationCommand[] = [];

  let now = 200_000;
  let scheduledCb: (() => void) | null = null;
  let activeTimers = 0;

  let releaseChild!: () => void;
  const childWait = new Promise<void>((resolve) => {
    releaseChild = resolve;
  });

  const port = createExploreSubagentPort({
    outputRootDir,
    runtimeTaskRegistry: registry,
    createAgentId: () => "agent_promoted",
    emitParentEvent: async () => undefined,
    enqueueParentTaskNotification: (notification) => {
      notifications.push(notification);
      return undefined;
    },
    backgroundStall: {
      firstAfterMs: 30_000,
      now: () => now,
      setTimer: (cb) => {
        let settled = false;
        const wrapped = () => {
          if (settled) return;
          settled = true;
          activeTimers -= 1;
          if (scheduledCb === wrapped) scheduledCb = null;
          cb();
        };
        scheduledCb = wrapped;
        activeTimers += 1;
        return () => {
          if (settled) return;
          settled = true;
          activeTimers -= 1;
          if (scheduledCb === wrapped) scheduledCb = null;
        };
      },
    },
    runExploreAgent: async (request, runOptions) => {
      await request.onSessionReady?.();
      await Promise.race([
        childWait,
        new Promise<void>((resolve) => {
          runOptions?.signal?.addEventListener("abort", () => resolve(), { once: true });
        }),
      ]);
      return { response: "done", traceId: trace.traceId, events: [] };
    },
  });

  try {
    const runPromise = port.run({
      sessionId: "sess_parent" as SessionId,
      parentToolCallId: "call_fg",
      agentType: "general-purpose",
      description: "Promoted background worker",
      prompt: "Work",
      workingDirectory: outputRootDir,
      workspaceRoot: outputRootDir,
      trace,
    });

    // Wait until registered as foreground task -> stall timer is NOT armed while foreground.
    const regDeadline = Date.now() + 5_000;
    while (!registry.get("agent_promoted") && Date.now() < regDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(activeTimers, 0, "foreground subagents must not arm BackgroundSubagentStallClock");

    // Promote to background -> stall timer arms and fires after 30_000 ms.
    await port.backgroundTask!("agent_promoted");
    const out = await runPromise;
    assert.equal(out.status, "async_launched");
    assert.equal(activeTimers, 1, "promoting foreground subagent to background must arm stall clock");

    now += 30_000;
    scheduledCb?.();
    assert.equal(notifications.length, 1);
    assert.ok(notifications[0]!.text.includes("<background-agent-stall>"));

    // Stopping the background task clears the stall timer cleanly.
    await port.stopTask!("agent_promoted");
    assert.equal(activeTimers, 0, "stopTask must clear active stall timer");
  } finally {
    releaseChild();
    await rm(outputRootDir, { recursive: true, force: true });
  }
});
