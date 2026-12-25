import assert from "node:assert/strict";
import test from "node:test";
import { createAppControlHost, type AppControlTaskService } from "../src/session/appControlHost.js";
test("read routes through exact workspace owner and returns real question/action contents", async () => {
  const scope = { workspacePath: "/work" };let writes = 0;
  const service = { listTasks: async () => [{ ...scope, taskId: "target", title: "Target" }], listPinnedTasks: async () => [], listArchivedTasks: async () => [], sendPrompt: () => { writes++;throw new Error("must not answer"); } } as unknown as AppControlTaskService;
  const pending = { taskId: "target", total: 1, requests: [{ kind: "userInput", message: "Which release?", detailsJson: '{"options":["stable","preview"]}', redacted: false, truncated: false }] };
  let events = 0;
  const host = createAppControlHost({ tasks: () => service, emit: (event) => { events++; assert.equal(event.command.kind, "read_task_pending");host.completeCommand({ ...scope, commandId: event.commandId, ok: true, message: "read", taskPending: pending }); } });
  const result = await host.handle({ workspace: { ...scope, workspaceKey: "/work" }, sessionId: "caller", operation: { kind: "read_task_pending", taskId: "target" } });
  assert.ok(result.ok);assert.deepEqual(result.taskPending, pending);assert.equal(writes, 0);
  const remote = await host.handle({ workspace: { ...scope, workspaceKey: "remote:one", workspaceIdentity: "remote:one" }, sessionId: "caller", operation: { kind: "read_task_pending", taskId: "target" } });
  assert.equal(remote.ok, false);assert.equal(events, 1);
});
