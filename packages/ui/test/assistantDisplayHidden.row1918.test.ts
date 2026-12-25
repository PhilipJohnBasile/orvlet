// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/assistantDisplayHidden.row1918.test.ts
// specs/hooks.md, "Display hooks" (row 1918): the desktop draws a rewritten message with its new
// text (the row's text) and does not draw a message an AssistantDisplay hook hid.
import assert from "node:assert/strict";
import test from "node:test";
import type { ConversationRow } from "@orvlet/shared/orvlet-protocol-v4";
import { assistantTextRowSchema } from "@orvlet/shared/orvlet-protocol-v4";
import { buildConversationTurnRenderUnits } from "../src/v4/conversationTurnRenderUnits.js";
import { createConversationTurnRenderUnitsBuilder } from "../src/v4/conversationTurnRenderUnitsCache.js";
import { buildLongTranscriptRows } from "./fixtures/longTranscriptRows.js";

const NOW = Date.UTC(2027, 0, 1);

function withAnswer(patch: Record<string, unknown>): ConversationRow[] {
  return buildLongTranscriptRows(1).map((row) =>
    row.kind === "assistantText" && row.turnId === "turn-0" ? ({ ...row, ...patch } as ConversationRow) : row,
  );
}

const answers = (rows: ConversationRow[], builder: "plain" | "cached") =>
  (builder === "plain"
    ? buildConversationTurnRenderUnits(rows, { nowMs: NOW, sessionPhase: "completedSuccess" })
    : createConversationTurnRenderUnitsBuilder()(rows, { nowMs: NOW, sessionPhase: "completedSuccess" })
  ).flatMap((unit) => (unit.latestAssistantTextRow ? [unit.latestAssistantTextRow] : []));

test("the row schema carries the display fields", () => {
  const row = withAnswer({ text: "shown", displayRewritten: true }).find((candidate) => candidate.kind === "assistantText")!;
  assert.equal(assistantTextRowSchema.safeParse(row).success, true);
  assert.equal(assistantTextRowSchema.safeParse({ ...row, hidden: true }).success, true);
});

for (const builder of ["plain", "cached"] as const) {
  test(`${builder} builder: a rewritten message keeps its row with the new text; a hidden message is not drawn`, () => {
    const rewritten = answers(withAnswer({ text: "Your key is [key hidden].", displayRewritten: true }), builder);
    assert.deepEqual(rewritten.map((row) => row.text), ["Your key is [key hidden]."]);
    const hidden = answers(withAnswer({ text: "", hidden: true, displayRewritten: true }), builder);
    assert.deepEqual(hidden, [], "no assistant text is drawn for the hidden message");
    const plain = answers(withAnswer({}), builder);
    assert.deepEqual(plain.map((row) => row.text), ["Answer 0"]);
  });
}
