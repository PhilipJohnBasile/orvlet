// Run with: pnpm exec tsx --test packages/services/test/taskSessionFilePath.test.ts
// Copy task path (specs/sidebar-organization.md, "Task menu"): an Orvlet Agent task has no file of
// its own, so the adapter reports no path instead of a made-up one.
import assert from "node:assert/strict";
import test from "node:test";
import { createOrvletTaskServiceAdapter } from "../src/orvlet-agent/orvletTaskServiceAdapter.js";

type Options = Parameters<typeof createOrvletTaskServiceAdapter>[0];

test("an Orvlet Agent task reports no task file path", async () => {
  // No runtime or index is involved: every dependency is a no-op stub.
  const disposable = () => ({ dispose() {} });
  const adapter = createOrvletTaskServiceAdapter({
    orvletAgentService: { disposeAll() {} },
    taskIndexSyncer: new Proxy({}, { get: () => disposable }),
  } as unknown as Options);
  for (const params of [
    { workspacePath: "/example/project", taskId: "task-1" },
    { workspacePath: "/example/project", taskId: "task-1", workspaceIdentity: "remote:ssh:host:/example/project" },
  ]) {
    assert.deepEqual(await adapter.getTaskSessionFilePath(params), { path: null, exists: false });
  }
  adapter.disposeAll();
});
