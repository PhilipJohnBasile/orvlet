import assert from "node:assert/strict";
import test from "node:test";
import { toolCallRowToLegacyNode } from "../src/v4/toolCallRowAdapter.js";
import { readExecuteOutput } from "../src/ToolCallBlocks/renderers/executeCommandText.js";
import { getToolCallErrorText, isPermissionDeniedToolCall } from "../src/lib/toolError.js";

// specs/approval-reviewer.md: a command the shell policy blocked shows as denied with the reason.
function bashRow(error: { code: string; message: string }) {
  return {
    kind: "toolCall",
    rowId: "row-a",
    turnId: "turn-1",
    toolCallId: "a",
    toolName: "Bash",
    status: "error",
    inputText: JSON.stringify({ command: "cat marker-forbidden.txt" }),
    input: { command: "cat marker-forbidden.txt" },
    error,
  };
}

test("a denied Bash row is labeled denied and exposes its reason to the execute renderer", () => {
  const node = toolCallRowToLegacyNode(
    bashRow({ code: "permission_denied", message: "Blocked by your shell policy: Rule 1 forbids reading the forbidden marker." }) as never,
  );
  assert.equal(isPermissionDeniedToolCall(node.toolCall), true);
  const errorText = getToolCallErrorText(node.toolCall);
  const output = readExecuteOutput(node.toolCall, false, errorText);
  assert.match(output.failureVisibleText ?? "", /Blocked by your shell policy: Rule 1 forbids/u);
});

test("an ordinary failure is not labeled denied", () => {
  const node = toolCallRowToLegacyNode(bashRow({ code: "tool_execution_failed", message: "exit 1" }) as never);
  assert.equal(isPermissionDeniedToolCall(node.toolCall), false);
});
