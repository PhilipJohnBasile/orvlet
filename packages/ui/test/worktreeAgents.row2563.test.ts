// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/worktreeAgents.row2563.test.ts
// Row 2563: several agents may work in one worktree. The sidebar counts them and warns when two
// working agents changed the same file.
import assert from "node:assert/strict";
import test from "node:test";
import type { OrvletTaskMeta } from "@orvlet/shared";
import { attachTaskListRowActivity } from "../src/v4/taskListRowActivity.js";
import {
  isWorkingAgent,
  summarizeWorktreeAgents,
} from "../src/workspace-grouped-tasks/worktreeAgents.js";

const task = (
  taskId: string,
  phase: "running" | "prewarming" | "completedSuccess" | "draft",
  files: string[] = [],
  pending = 0,
): OrvletTaskMeta => {
  const base = {
    taskId,
    title: taskId,
    workspacePath: "/tmp/worktree",
    createdAt: 1,
    updatedAt: 2,
    status: "running",
    ...(files.length
      ? {
          changeSummary: {
            fileCount: files.length,
            added: 1,
            removed: 0,
            files: files.map((path) => ({
              path,
              added: 1,
              removed: 0,
              writeCount: 1,
              lastTurnIndex: 1,
            })),
          },
        }
      : {}),
  } as OrvletTaskMeta;
  return attachTaskListRowActivity(base, {
    phase,
    lastActivityAt: 2,
    hasBackgroundWork: false,
    ...(pending
      ? { pendingInteractions: { permissionCount: pending, userInputCount: 0 } }
      : {}),
  });
};

test("counts only working agents and finds a file two of them changed", () => {
  const summary = summarizeWorktreeAgents([
    task("a", "running", ["src/shared.ts", "src/a.ts"]),
    task("b", "running", ["src/shared.ts"]),
    task("c", "completedSuccess", ["src/shared.ts"]),
    task("d", "draft", ["src/shared.ts"]),
  ]);
  assert.equal(summary.runningAgentCount, 2);
  assert.deepEqual(summary.runningTaskIds, ["a", "b"]);
  assert.deepEqual(summary.overlaps, [{ path: "src/shared.ts", taskIds: ["a", "b"] }]);
});

test("an agent waiting for approval is still working, and its own repeated writes never overlap", () => {
  const summary = summarizeWorktreeAgents([
    task("a", "running", ["src/shared.ts"]),
    task("b", "completedSuccess", ["src/shared.ts"], 1),
    task("c", "running", ["src/c.ts"]),
  ]);
  assert.equal(summary.runningAgentCount, 3);
  assert.deepEqual(summary.overlaps, [{ path: "src/shared.ts", taskIds: ["a", "b"] }]);
});

test("no warning when the changed files differ or only one agent works", () => {
  assert.deepEqual(
    summarizeWorktreeAgents([
      task("a", "running", ["src/a.ts"]),
      task("b", "running", ["src/b.ts"]),
    ]).overlaps,
    [],
  );
  assert.equal(
    summarizeWorktreeAgents([task("a", "running", ["src/a.ts"]), task("b", "completedSuccess", ["src/a.ts"])])
      .runningAgentCount,
    1,
  );
});

test("recent activity-ledger edits count as overlap for two working agents", () => {
  const summary = summarizeWorktreeAgents([task("a", "running"), task("b", "running")], {
    recentFileEditsByTaskId: {
      a: ["src/shared.ts"],
      b: ["src/shared.ts", "src/b.ts"],
    },
  });
  assert.equal(summary.runningAgentCount, 2);
  assert.deepEqual(summary.overlaps, [{ path: "src/shared.ts", taskIds: ["a", "b"] }]);
});

test("duplicate task rows are counted once", () => {
  const a = task("a", "running", ["src/a.ts"]);
  const summary = summarizeWorktreeAgents([a, a]);
  assert.equal(summary.runningAgentCount, 1);
  assert.equal(summary.runningTaskIds.length, 1);
});

test("isWorkingAgent is false without live activity", () => {
  const plain = {
    taskId: "x",
    title: "x",
    workspacePath: "/tmp/worktree",
    createdAt: 1,
    updatedAt: 2,
    status: "completed",
  } as OrvletTaskMeta;
  assert.equal(isWorkingAgent(plain), false);
});
