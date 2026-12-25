// Run with: pnpm exec tsx --test packages/ui/test/workspaceRemovalSafety.row3212.test.ts
// Row 3212 (specs/task-history-deletion.md, "Project removal counts only listed threads"): the
// remove-project gate counts the threads the list shows — rest/snoozed/unloaded ones included via
// the sessions index — and never a loaded runtime of a thread outside the list.
import assert from "node:assert/strict";
import test from "node:test";
import {
  hasRunningListedWorkspaceChat,
  hasRunningWorkspaceChat,
} from "../src/lib/workspaceRemovalSafety.ts";

const idleState = { draftRuntime: { status: "idle" }, taskRuntimeByTaskId: {} };
const stateWith = (runtimeByTaskId: Record<string, { status: string }>) => ({
  draftRuntime: { status: "idle" },
  taskRuntimeByTaskId: runtimeByTaskId,
});
const listed = (...taskIds: string[]) => taskIds.map((taskId) => ({ taskId }));
const liveSession = (sessionId: string, phase: string) =>
  ({ sessionId, phase, sessionEnded: phase.startsWith("completed") }) as never;

test("a listed thread with a running loaded runtime blocks project removal", () => {
  assert.equal(
    hasRunningListedWorkspaceChat({
      workspaceState: stateWith({ "task-a": { status: "streaming" } }) as never,
      taskItems: listed("task-a"),
    }),
    true,
  );
});

test("a loaded runtime of a thread outside the list is not counted", () => {
  assert.equal(
    hasRunningListedWorkspaceChat({
      workspaceState: stateWith({ "task-z": { status: "streaming" } }) as never,
      taskItems: listed("task-a"),
    }),
    false,
  );
});

test("a resting or unloaded listed thread that the sessions index says is live still counts", () => {
  assert.equal(
    hasRunningListedWorkspaceChat({
      workspaceState: idleState as never,
      taskItems: listed("task-a"),
      liveSessions: [liveSession("task-a", "running")],
    }),
    true,
  );
  assert.equal(
    hasRunningListedWorkspaceChat({
      workspaceState: idleState as never,
      taskItems: listed("task-a"),
      liveSessions: [liveSession("task-a", "completedSuccess")],
    }),
    false,
    "a settled listed thread does not block",
  );
});

test("a running draft always blocks, listed or not", () => {
  assert.equal(
    hasRunningListedWorkspaceChat({
      workspaceState: { draftRuntime: { status: "creating" }, taskRuntimeByTaskId: {} } as never,
      taskItems: [],
    }),
    true,
  );
});

test("the worktree guard keeps counting every loaded runtime of the window", () => {
  assert.equal(
    hasRunningWorkspaceChat({
      workspaceState: stateWith({ "task-a": { status: "streaming" } }) as never,
      taskItems: [],
    }),
    true,
  );
});
