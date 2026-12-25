// Run with: pnpm exec tsx --test packages/services/test/walkthroughService.test.ts
// specs/task-walkthrough.md: the Host service reads the snapshot of the owning workspace and builds
// the walkthrough; invalid requests and missing tasks are refused with plain messages.
import assert from "node:assert/strict";
import test from "node:test";
import type { OrvletTaskSnapshot } from "@orvlet/shared";
import { createWalkthroughService } from "../src/walkthrough/walkthroughService.js";

function snapshot(activeTurnKind?: "regular"): OrvletTaskSnapshot {
  return {
    meta: { taskId: "t1" } as OrvletTaskSnapshot["meta"],
    messages: [
      { role: "user", content: "Fix it", timestamp: 1 },
      {
        role: "assistant",
        content: "Tests pass.",
        timestamp: 2,
        tools: [{ toolName: "Bash", status: "completed", input: { command: "npm test" }, output: "ok" }],
      },
    ],
    ...(activeTurnKind ? { runtime: { activeTurnKind } } : {}),
  };
}

test("builds from the owning workspace's snapshot", async () => {
  const calls: unknown[] = [];
  const service = createWalkthroughService({
    now: () => 42,
    tasks: {
      getTaskSnapshot: async (params) => {
        calls.push(params);
        return snapshot();
      },
    },
  });
  const result = await service.getWalkthrough({ workspacePath: "/w", workspaceIdentity: " remote:h:/w ", taskId: "t1", scope: "last-turn" });
  assert.deepEqual(calls, [{ taskId: "t1", workspacePath: "/w", workspaceIdentity: "remote:h:/w", clientMode: "desktop-continuous" }]);
  assert.equal(result.generatedAt, 42);
  assert.equal(result.inProgress, false);
  assert.deepEqual(result.claims.map((claim) => claim.verdict), ["verified"]);
});

test("marks a running turn and drops claims until it ends", async () => {
  const service = createWalkthroughService({ tasks: { getTaskSnapshot: async () => snapshot("regular") } });
  const result = await service.getWalkthrough({ workspacePath: "/w", taskId: "t1", scope: "task" });
  assert.equal(result.inProgress, true);
  assert.equal(result.claims.length, 0);
});

test("refuses invalid requests and unknown tasks", async () => {
  const service = createWalkthroughService({ tasks: { getTaskSnapshot: async () => null } });
  await assert.rejects(service.getWalkthrough({ workspacePath: "", taskId: "t", scope: "task" }), /project folder/u);
  await assert.rejects(service.getWalkthrough({ workspacePath: "/w", taskId: "../x", scope: "task" }), /task id/u);
  await assert.rejects(service.getWalkthrough({ workspacePath: "/w", taskId: "t", scope: "all" as never }), /scope/u);
  await assert.rejects(service.getWalkthrough({ workspacePath: "/w", taskId: "t", scope: "task" }), /no recorded history/u);
});
