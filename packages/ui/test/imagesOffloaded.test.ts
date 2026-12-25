// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/imagesOffloaded.test.ts
// Images a model rejects (specs/provider-neutral-models.md): the notice row stays visible outside
// the collapsed "Worked for" group, like the model fallback notice, and its text is English with a
// correct plural.
import assert from "node:assert/strict";
import test from "node:test";

test("the images-offloaded notice stays visible outside the collapsed work group", async () => {
  const { buildConversationTurnWorkSegments } = await import("../src/v4/conversationTurnWorkSegments.js");
  const user = { kind: "userInput", rowId: "user", turnId: "t1" };
  const tool = (id: string) => ({ kind: "toolCall", rowId: id, turnId: "t1", toolName: "Read", status: "completed" });
  const notice = {
    kind: "timelineMarker",
    rowId: "images-offloaded:1",
    turnId: "t1",
    lane: "assistantWork",
    marker: { type: "imagesOffloaded", provider: "local", model: "text-only", count: 2 },
  };
  const answer = { kind: "assistantText", rowId: "answer", turnId: "t1", state: "completed" };
  const [segment] = buildConversationTurnWorkSegments({
    key: "t1",
    orderedRows: [user, tool("tool-1"), notice, tool("tool-2"), answer] as never,
    assistantTailRows: [],
    isRunning: false,
    isLastTurn: true,
    isInterrupted: false,
    forceOpenHistory: false,
    timelineOnly: false,
  });
  assert.ok(segment);
  assert.deepEqual(
    segment.assistantHistoryRows.map((row) => row.rowId),
    ["tool-1", "tool-2"],
  );
  assert.deepEqual(
    segment.flowItems.map((item) =>
      "rows" in item ? `${item.kind}:${item.rows.map((row) => row.rowId).join(",")}` : `${item.kind}:${"row" in item ? item.row.rowId : ""}`,
    ),
    ["userInput:user", "assistantWork:images-offloaded:1", "assistantHistory:tool-1,tool-2", "assistantText:answer"],
  );
});

test("the notice text names the model and counts the images", async () => {
  const { default: messages } = await import("../src/i18n/locales/en-US.js");
  const table = messages as Record<string, string>;
  // The same substitution the app's formatMessage performs (IntlProvider.tsx).
  const fill = (id: string, values: Record<string, string | number>) =>
    Object.entries(values).reduce((text, [key, value]) => text.replaceAll(`{${key}}`, String(value)), table[id] ?? id);
  const format = (count: number) =>
    fill("chat.imagesOffloaded.notice", {
      model: "Local · llava",
      images: fill(count === 1 ? "chat.imagesOffloaded.one" : "chat.imagesOffloaded.other", { count }),
    });
  assert.match(format(1), /^Local · llava did not accept images, so Orvlet sent the request again without them \(1 image left out\)\./u);
  assert.match(format(3), /\(3 images left out\)/u);
  assert.doesNotMatch(format(3), /[{}]/u);
});
