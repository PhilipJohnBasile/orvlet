import assert from "node:assert/strict";
import test from "node:test";
import { buildAssistantWorkRenderItems } from "../src/v4/conversationAssistantWorkItems.js";

// specs/approval-reviewer.md: a call the shell policy blocked is shown as denied with its reason,
// so it must not be folded into an "Explore" group of successful reads.
function bashRow(id: string, command: string, status: "success" | "error") {
  return {
    kind: "toolCall",
    rowId: `row-${id}`,
    turnId: "turn-1",
    toolCallId: id,
    toolName: "Bash",
    status,
    inputText: JSON.stringify({ command }),
    input: { command, description: "Show the file" },
    ...(status === "error" ? { error: { code: "denied", message: "Blocked by your shell policy: Rule 1 forbids reading the forbidden marker." } } : { output: { text: "public notes" } }),
  };
}

test("a denied read stays its own row instead of joining the Explore group", () => {
  const rows = [bashRow("a", "cat marker-forbidden.txt", "error"), bashRow("b", "cat marker-ok.txt", "success"), bashRow("c", "cat other.txt", "success")];
  const items = buildAssistantWorkRenderItems(rows as never, {} as never) as Array<{ kind: string; [key: string]: unknown }>;
  const serialized = JSON.stringify(items);
  const group = items.find((item) => item.kind === "exploreGroup");
  assert.ok(group, "the two successful reads still group");
  assert.ok(!JSON.stringify(group).includes("marker-forbidden"), "the denied call is not inside the group");
  assert.ok(serialized.includes("marker-forbidden"), "the denied call is still rendered");
});
