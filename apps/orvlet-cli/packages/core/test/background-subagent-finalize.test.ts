// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/background-subagent-finalize.test.ts
// A background agent that finishes after its parent can no longer record events (for example the
// parent task was closed) must not leave an unhandled rejection, which the agent process treats as
// fatal, and must not stay "running" forever.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { SessionEvent, SessionId, TraceContext } from "@orvlet/contracts";
import { createExploreSubagentPort } from "../src/subagent/runner.ts";

const trace = { traceId: "trace_bg", spanId: "span_bg" } as unknown as TraceContext;

async function withUnhandledCapture(run: () => Promise<void>): Promise<unknown[]> {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    await run();
    await new Promise((resolve) => setTimeout(resolve, 50));
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
  return unhandled;
}

for (const outcome of ["completes", "fails"] as const) {
  test(`a background agent that ${outcome} after the parent stopped taking events settles quietly`, async () => {
    const outputRootDir = await mkdtemp(join(tmpdir(), "orvlet-bg-agent-"));
    let parentClosed = false;
    const emitted: SessionEvent[] = [];
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const port = createExploreSubagentPort({
      outputRootDir,
      createAgentId: () => "agent_bg",
      emitParentEvent: async (event) => {
        if (parentClosed) throw new Error("session store is closed");
        emitted.push(event);
      },
      enqueueParentTaskNotification: () => undefined,
      runExploreAgent: async (request) => {
        await request.onSessionReady?.();
        await finished;
        if (outcome === "fails") throw new Error("model failed");
        return { response: "done", traceId: trace.traceId, events: [] };
      },
    });
    try {
      const unhandled = await withUnhandledCapture(async () => {
        await port.start!({
          sessionId: "sess_parent" as SessionId,
          parentToolCallId: "call_parent",
          agentType: "general-purpose",
          description: "Background work",
          prompt: "Do the work",
          workingDirectory: outputRootDir,
          workspaceRoot: outputRootDir,
          trace,
        });
        parentClosed = true;
        finish();
        // Settling writes the output and emits to the closed parent; under a loaded test run that can
        // take longer than the capture's 50 ms, so wait (bounded) for the terminal state inside it.
        const deadline = Date.now() + 5_000;
        while ((await port.getTask!("agent_bg"))?.status === "running" && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      });
      assert.deepEqual(unhandled, []);
      const task = await port.getTask!("agent_bg");
      assert.ok(task, "the task is still known");
      assert.notEqual(task.status, "running", "the task reaches a terminal state");
    } finally {
      await rm(outputRootDir, { recursive: true, force: true });
    }
  });
}

// specs/agent-teams.md, "One owner for running versus ended": a background launch appends its
// BackgroundTaskStarted lifecycle event before start returns (and again on resume), and the
// registry task is already terminal when BackgroundTaskCompleted is appended, so a directory
// reading this lifecycle never shows Ended while the registry still finalizes.
test("a background agent's lifecycle events bracket its registry running state, including on resume", async () => {
  const outputRootDir = await mkdtemp(join(tmpdir(), "orvlet-bg-lifecycle-"));
  const seen: Array<{ type: string; registryStatus: string | undefined; payload: Record<string, unknown> }> = [];
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let runs = 0;
  const port = createExploreSubagentPort({
    outputRootDir,
    createAgentId: () => "agent_bg",
    emitParentEvent: async (event) => {
      seen.push({
        type: event.type,
        registryStatus: (await port.getTask!("agent_bg"))?.status,
        payload: event.payload as Record<string, unknown>,
      });
    },
    enqueueParentTaskNotification: () => undefined,
    runExploreAgent: async (request) => {
      runs += 1;
      await request.onSessionReady?.();
      if (runs === 1) await held;
      return { response: "done", traceId: trace.traceId, events: [] };
    },
  });
  const request = {
    sessionId: "sess_parent" as SessionId,
    parentToolCallId: "call_parent",
    agentType: "general-purpose",
    description: "Background work",
    prompt: "Do the work",
    workingDirectory: outputRootDir,
    workspaceRoot: outputRootDir,
    trace,
  };
  const settled = async (status: string) => {
    const deadline = Date.now() + 10_000;
    while ((await port.getTask!("agent_bg"))?.status !== status && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return port.getTask!("agent_bg");
  };
  try {
    await port.start!(request);
    const started = seen.filter((entry) => entry.type === "background_task_started");
    assert.equal(started.length, 1, "the Started lifecycle event is appended before start returns");
    assert.equal(started[0]!.registryStatus, "running");
    assert.equal(started[0]!.payload.taskKind, "subagent");
    assert.equal(started[0]!.payload.taskId, "agent_bg");
    assert.equal(started[0]!.payload.status, "running");
    assert.ok(started[0]!.payload.childSessionId, "the Started event carries the child session id the directory matches on");
    assert.equal(seen.some((entry) => entry.type === "background_task_completed"), false);

    release();
    assert.equal((await settled("completed"))?.status, "completed");
    const firstDeadline = Date.now() + 10_000;
    while (
      seen.filter((entry) => entry.type === "background_task_completed").length < 1 &&
      Date.now() < firstDeadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const completed = seen.filter((entry) => entry.type === "background_task_completed");
    assert.equal(completed.length, 1);
    assert.equal(completed[0]!.registryStatus, "completed", "the registry is terminal before Completed is appended");
    assert.ok(
      seen.indexOf(started[0]!) < seen.indexOf(completed[0]!),
      "Started is appended before Completed",
    );

    const sent = await port.sendMessage!({
      ...request,
      to: "agent_bg",
      message: "Continue.",
      summary: "Continue",
    } as never);
    assert.equal((sent as { delivery?: string }).delivery, "resumed_background");
    assert.equal((await settled("completed"))?.status, "completed");
    const lifecycleDeadline = Date.now() + 10_000;
    while (
      seen.filter((entry) => entry.type === "background_task_completed").length < 2 &&
      Date.now() < lifecycleDeadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(
      seen.filter((entry) => entry.type === "background_task_started").length,
      2,
      "a resume appends its own Started lifecycle event",
    );
    assert.equal(seen.filter((entry) => entry.type === "background_task_completed").length, 2);
  } finally {
    release();
    await rm(outputRootDir, { recursive: true, force: true });
  }
});

test("a background agent whose output files cannot be written still completes and notifies", async () => {
  const outputRootDir = await mkdtemp(join(tmpdir(), "orvlet-bg-agent-"));
  const notifications: string[] = [];
  const port = createExploreSubagentPort({
    outputRootDir,
    createAgentId: () => "agent_bg",
    emitParentEvent: async () => undefined,
    enqueueParentTaskNotification: (notification) => {
      notifications.push(notification.text);
      return undefined;
    },
    runExploreAgent: async (request) => {
      await request.onSessionReady?.();
      // The agent's output folder turns into a file: every output write now fails.
      const agentDir = join(outputRootDir, "sess_parent", "agent_bg");
      await rm(agentDir, { recursive: true, force: true });
      await writeFile(agentDir, "not a folder");
      return { response: "the result", traceId: trace.traceId, events: [] };
    },
  });
  try {
    const unhandled = await withUnhandledCapture(async () => {
      await port.start!({
        sessionId: "sess_parent" as SessionId,
        parentToolCallId: "call_parent",
        agentType: "general-purpose",
        description: "Background work",
        prompt: "Do the work",
        workingDirectory: outputRootDir,
        workspaceRoot: outputRootDir,
        trace,
      });
    });
    assert.deepEqual(unhandled, []);
    const task = await port.getTask!("agent_bg");
    assert.equal(task?.status, "completed");
    assert.equal(notifications.length, 1);
    assert.match(notifications[0] ?? "", /the result/u);
  } finally {
    await rm(outputRootDir, { recursive: true, force: true });
  }
});
