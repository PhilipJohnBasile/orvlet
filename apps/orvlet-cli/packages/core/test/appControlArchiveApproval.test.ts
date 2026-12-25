import assert from "node:assert/strict";
import test from "node:test";
import { APP_CONTROL_TOOL_NAMES } from "@orvlet/shared";
import { createAppControlToolEntries } from "../src/tool/handlers/app-control.js";

const archiveTool = createAppControlToolEntries().find(
  (tool) => tool.metadata.name === APP_CONTROL_TOOL_NAMES.archiveWorker,
)!;

test("worker archive remains always-ask and tells the model it is a manual action", () => {
  assert.match(archiveTool.metadata.description ?? "", /separate manual action/u);
  assert.match(
    archiveTool.metadata.description ?? "",
    /Completion and workflow gates are not required/u,
  );
  assert.equal(archiveTool.permission?.alwaysAsk, true);
  assert.deepEqual(archiveTool.permission?.askOptions, { allowAlways: false });
  assert.deepEqual(
    archiveTool.resolvePermissionRulePolicy?.({ task_id: "worker-17" })?.suggestedPermissionUpdates,
    [],
  );
});

test("worker archive handler passes the named task to the Host", async () => {
  const calls: unknown[] = [];
  const result = await archiveTool.handler({ task_id: "worker-17" }, {
    sessionId: "lead-4",
    abortSignal: new AbortController().signal,
    appControlPort: {
      async execute(input: unknown) {
        calls.push(input);
        return { ok: true, message: "Manually archived direct worker worker-17." };
      },
    },
  } as never);
  assert.ok(result && typeof result === "object" && "status" in result);
  assert.equal(result.status, "done");
  assert.equal(calls.length, 1);
  const call = calls[0] as { sessionId: string; operation: unknown; abortSignal: unknown };
  assert.equal(call.sessionId, "lead-4");
  assert.deepEqual(call.operation, { kind: "archive_worker", taskId: "worker-17" });
  assert.ok(call.abortSignal instanceof AbortSignal);
});
