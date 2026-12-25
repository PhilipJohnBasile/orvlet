// specs/cli-task-commands.md: the selected workspace changes only after app reconstruction succeeds.
import assert from "node:assert/strict";
import test from "node:test";
import {
  createTuiWorkingDirectoryState,
  resumeTuiAppAt,
} from "../src/tui-prompt-handler-runtime.ts";
import type { RunDependencies } from "../src/cli-types.ts";

test("task app replacement applies the requested local directory before releasing the old app", async () => {
  const state = createTuiWorkingDirectoryState("/project", { cwd: () => "/project" } as RunDependencies);
  const order: string[] = [];
  const result = await resumeTuiAppAt({
    sessionId: "worktree-task",
    workingDirectory: "/project/.orvlet/worktrees/task",
    currentWorkingDirectory: state.current(),
    createApp: async (request, directory) => {
      order.push(`create:${request.resumeSessionId}:${directory}`);
      return "replacement-app";
    },
    replaceApp: async (factory) => {
      order.push("replace:start");
      const app = await factory();
      order.push("replace:release-old");
      return app;
    },
    setWorkingDirectory: state.set,
  });

  assert.equal(result, "replacement-app");
  assert.equal(state.current(), "/project/.orvlet/worktrees/task");
  assert.equal(state.dependencies.cwd(), "/project/.orvlet/worktrees/task");
  assert.deepEqual(order, [
    "replace:start",
    "create:worktree-task:/project/.orvlet/worktrees/task",
    "replace:release-old",
  ]);
});

test("a failed task app construction keeps the previous workspace binding", async () => {
  const state = createTuiWorkingDirectoryState("/project", { cwd: () => "/project" } as RunDependencies);

  await assert.rejects(resumeTuiAppAt({
    sessionId: "removed-worktree-task",
    workingDirectory: "/project/.orvlet/worktrees/removed",
    currentWorkingDirectory: state.current(),
    createApp: async () => { throw new Error("workspace unavailable"); },
    replaceApp: async (factory) => await factory(),
    setWorkingDirectory: state.set,
  }), /workspace unavailable/u);
  assert.equal(state.current(), "/project");
  assert.equal(state.dependencies.cwd(), "/project");
});
