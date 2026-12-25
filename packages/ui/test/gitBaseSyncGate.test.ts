// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/gitBaseSyncGate.test.ts
// Update from base is unavailable while a task of the same project has an active turn
// (specs/worktrees.md, "Update from base"); projects are matched by identity, never by path alone.
import assert from "node:assert/strict";
import test from "node:test";
import { isAnyProjectTaskRunning } from "../src/git-action-menu/useWorkspaceTaskRunning.js";

type Scope = Parameters<typeof isAnyProjectTaskRunning>[0][number];

function scope(workspacePath: string, phases: string[], workspaceIdentity?: string): Scope {
  return {
    workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    sessions: phases.map((phase, index) => ({ sessionId: `s${index}`, phase })) as unknown as Scope["sessions"],
  };
}

test("a running or starting task of the project blocks the action; finished tasks do not", () => {
  const project = { workspacePath: "/repo" };
  assert.equal(isAnyProjectTaskRunning([scope("/repo", ["completedSuccess", "idle"])], project), false);
  assert.equal(isAnyProjectTaskRunning([scope("/repo", ["completedSuccess", "running"])], project), true);
  assert.equal(isAnyProjectTaskRunning([scope("/repo", ["prewarming"])], project), true);
  assert.equal(isAnyProjectTaskRunning([scope("/other", ["running"])], project), false);
});

test("a remote project with the same path is a different project", () => {
  const local = { workspacePath: "/repo" };
  const remote = scope("/repo", ["running"], "ssh://host/repo");
  assert.equal(isAnyProjectTaskRunning([remote], local), false);
  assert.equal(isAnyProjectTaskRunning([remote], { workspacePath: "/repo", workspaceIdentity: "ssh://host/repo" }), true);
});
