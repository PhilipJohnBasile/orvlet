// Run with: node --import tsx --test packages/ui/test/collapsedAnswerMode.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  hasIntermediateAssistantText,
  selectFlowItemsForAnswerMode,
  type ConversationTurnFlowItem,
} from "../src/v4/conversationTurnFlowItems.js";

const text = (id: string, latest: boolean) =>
  ({ kind: "assistantText", row: { rowId: id }, latest }) as unknown as ConversationTurnFlowItem;
const work = { kind: "assistantHistory", rows: [] } as unknown as ConversationTurnFlowItem;

test("final mode keeps only the latest assistant message", () => {
  const items = [text("a", false), work, text("b", false), text("c", true)];
  assert.deepEqual(selectFlowItemsForAnswerMode(items, "final"), [work, items[3]]);
});

test("all mode keeps everything and does not mutate", () => {
  const items = [text("a", false), text("b", true)];
  const out = selectFlowItemsForAnswerMode(items, "all");
  assert.deepEqual(out, items);
  assert.notEqual(out, items);
});

test("toggle is needed only with intermediate messages", () => {
  assert.equal(hasIntermediateAssistantText([work, text("c", true)]), false);
  assert.equal(hasIntermediateAssistantText([text("a", false), text("c", true)]), true);
});

test("assistant text folded into the work history is lifted out for 'Show all messages' (row 2441)", async () => {
  const { historyAssistantTextRows } = await import("../src/v4/conversationTurnFlowItems.js");
  const row = (id: string, kind: string, textValue = "") => ({ rowId: id, kind, text: textValue }) as never;
  const history = { kind: "assistantHistory", rows: [row("t1", "assistantText", "Checking."), row("tool", "toolCall"), row("t2", "assistantText", "  ")] } as unknown as ConversationTurnFlowItem;
  assert.deepEqual(historyAssistantTextRows([history, text("final", true)]).map((r) => (r as { rowId: string }).rowId), ["t1"]);
  assert.deepEqual(historyAssistantTextRows([text("a", false)]), []);
});
