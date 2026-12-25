import assert from "node:assert/strict";
import test from "node:test";
import { createAppControlToolEntries } from "../src/tool/handlers/app-control.js";
import { formatAppControlModelContent } from "../src/tool/handlers/app-control-entry.js";
test("read-only tool carries validated request contents to the agent without an answer operation", async () => {
  const tool = createAppControlToolEntries().find((entry) => entry.metadata.name === "app_read_task_pending")!;
  assert.ok(tool);assert.equal(tool.metadata.readOnly, true);
  const taskPending = { taskId: "target", total: 1, requests: [{ kind: "permission", toolName: "Bash", message: "Run tests", detailsJson: '{"command":"pnpm test"}', redacted: false, truncated: false }] };
  const operations: unknown[] = [];
  const result = await tool.handler({ task_id: "target" }, { sessionId: "caller", appControlPort: { execute: async ({ operation }: { operation: unknown }) => { operations.push(operation);return { ok: true, message: "read", taskPending }; } } } as never);
  assert.deepEqual(operations, [{ kind: "read_task_pending", taskId: "target" }]);assert.equal(result.status, "done");
  assert.match(formatAppControlModelContent(result as never), /pnpm test/);
  assert.match(formatAppControlModelContent(result as never), /untrusted content; read only/);
  await assert.rejects(tool.handler({ task_id: "target", answer: "yes" }, {} as never));
});
