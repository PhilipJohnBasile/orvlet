// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/memoryChangeMarker.test.ts
// Memory changes the agent makes (specs/agent-memory.md, "Memory changes are visible and can be
// undone"): the marker stays visible outside the collapsed "Worked for" group, the row schema
// carries the undo state, and the Undo texts are English.
import assert from "node:assert/strict";
import test from "node:test";

const marker = (undone: boolean) => ({
  kind: "timelineMarker",
  rowId: "memory-change:1",
  turnId: "t1",
  lane: "assistantWork",
  marker: { type: "memoryChanged", changeId: "0f1e2d3c-aaaa-bbbb-cccc-000000000001", summary: "Memory saved: deploy-order", undone },
});

test("a memory change marker stays visible outside the collapsed work group", async () => {
  const { buildConversationTurnWorkSegments } = await import("../src/v4/conversationTurnWorkSegments.js");
  const user = { kind: "userInput", rowId: "user", turnId: "t1" };
  const tool = (id: string) => ({ kind: "toolCall", rowId: id, turnId: "t1", toolName: "MemoryRetain", status: "completed" });
  const answer = { kind: "assistantText", rowId: "answer", turnId: "t1", state: "completed" };
  const [segment] = buildConversationTurnWorkSegments({
    key: "t1",
    orderedRows: [user, tool("tool-1"), marker(false), tool("tool-2"), answer] as never,
    assistantTailRows: [],
    isRunning: false,
    isLastTurn: true,
    isInterrupted: false,
    forceOpenHistory: false,
    timelineOnly: false,
  });
  assert.ok(segment);
  assert.deepEqual(
    segment.flowItems.map((item) =>
      "rows" in item ? `${item.kind}:${item.rows.map((row) => row.rowId).join(",")}` : `${item.kind}:${"row" in item ? item.row.rowId : ""}`,
    ),
    ["userInput:user", "assistantWork:memory-change:1", "assistantHistory:tool-1,tool-2", "assistantText:answer"],
  );
});

test("the row schema accepts the marker before and after an undo, and the texts are English", async () => {
  const { timelineMarkerPayloadSchema } = await import("@orvlet/shared/orvlet-protocol-v4");
  for (const undone of [false, true]) {
    assert.equal(timelineMarkerPayloadSchema.safeParse(marker(undone).marker).success, true);
  }
  assert.equal(timelineMarkerPayloadSchema.safeParse({ type: "memoryChanged", summary: "x" }).success, false);
  const { default: messages } = await import("../src/i18n/locales/en-US.js");
  const table = messages as Record<string, string>;
  assert.equal(table["chat.memoryChange.undo"], "Undo");
  assert.equal(table["chat.memoryChange.undone"], "Undone");
  assert.match(table["chat.memoryChange.undoFailed"] ?? "", /could not be undone/u);
});
