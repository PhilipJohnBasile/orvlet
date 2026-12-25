import assert from "node:assert/strict";
import test from "node:test";
import { describeTask } from "../src/mcp-serve/task-view.js";
test("MCP get_task retains actual pending contents and no answering capability", () => {
  const contents = { taskId: "target", total: 1, requests: [{ kind: "userInput", message: "Which release?", detailsJson: '{"options":["stable"]}', redacted: false, truncated: false }] };
  const result = describeTask({ taskId: "target", title: "Target", status: "needs_input", pending: { kind: "question", prompt: "Which release?" }, items: [], pendingContents: contents } as never);
  assert.deepEqual(result.pending_requests, contents);
  assert.match(JSON.stringify(result.pending), /The user answers this in Orvlet/);
  assert.equal("respond" in result, false);
});
