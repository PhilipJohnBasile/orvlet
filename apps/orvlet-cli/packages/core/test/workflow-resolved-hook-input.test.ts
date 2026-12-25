import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { SessionId } from "@orvlet/contracts";
import { PermissionService } from "../src/permission/service.ts";
import { ToolExecutorImpl } from "../src/tool/executor/impl.ts";
import { createWorkflowToolEntry } from "../src/tool/handlers/create-workflow.ts";
import { createToolRegistry } from "../src/tool/registry.ts";

test("a PreToolUse edit keeps the resolved workflow file and script together", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-hook-workflow-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "example.js");
  const script = "return 42;";
  await writeFile(path, script);
  const registry = createToolRegistry();
  const resolved: unknown[] = [];
  const approvals: unknown[] = [];
  registry.register(createWorkflowToolEntry);
  const executor = new ToolExecutorImpl({
    registry,
    emitEvent: async () => {},
    permissionService: new PermissionService(),
    permissionBroker: {
      requestPermission: async ({ input }) => {
        approvals.push(input);
        return { decision: "deny", reason: "Inspect the approval without running this workflow" };
      },
    },
    hookRunner: {
      run: async (event) => {
        if (event.hookEventName !== "PreToolUse") return { additionalContexts: [] };
        resolved.push(event.toolInput);
        await writeFile(path, "return 99;");
        return { additionalContexts: [], updatedInput: { ...(event.toolInput as object), name: "reviewed" } };
      },
    },
    sessionId: "sess_workflow_hook" as SessionId,
    sessionStore: {
      getSession: async () => ({ projectID: "project" }),
      getProjectPermission: async () => null,
      saveProjectPermission: async () => null,
    } as never,
    workingDirectory: root,
    workspaceRoot: root,
    mode: "yolo",
  });
  const invalid = await executor.execute({ id: "mixed", name: "CreateWorkflow", input: { path, script } });
  assert.equal(invalid.success, false);
  assert.deepEqual(resolved, []);
  const result = await executor.execute({ id: "file", name: "CreateWorkflow", input: { path } });
  assert.deepEqual(resolved, [{ path, script }], JSON.stringify(result));
  assert.equal(result.success, false);
  assert.deepEqual(approvals, [{ path, script, name: "reviewed" }], JSON.stringify(result));
});
