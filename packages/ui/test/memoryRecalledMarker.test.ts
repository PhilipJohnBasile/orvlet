// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/memoryRecalledMarker.test.ts
// Automatic memory recall (specs/memory-auto-recall.md): the "Recalled from memory" marker stays
// visible outside the collapsed "Worked for" group, the row schema accepts it (and refuses a marker
// without names or reasons), the marker says why each memory was chosen (not the ranking mode), and
// the Settings and marker texts are English, including the engine and remote-workspace notes.
import assert from "node:assert/strict";
import test from "node:test";

type Reason = "keywords" | "meaning" | "keywordsAndMeaning";
const marker = (matchedBy: Reason[] = ["meaning", "meaning"]) => ({
  kind: "timelineMarker",
  rowId: "memory-recall:1",
  turnId: "t1",
  lane: "assistantWork",
  marker: { type: "memoryRecalled", names: ["deploy-order", "release-days"], matchedBy, summary: "Recalled from memory: deploy-order, release-days" },
});

test("a memory recall marker stays visible outside the collapsed work group", async () => {
  const { buildConversationTurnWorkSegments } = await import("../src/v4/conversationTurnWorkSegments.js");
  const { isPinnedOutsideWorkHistory } = await import("../src/v4/conversationTurnFlowItems.js");
  assert.equal(isPinnedOutsideWorkHistory(marker() as never), true);
  const user = { kind: "userInput", rowId: "user", turnId: "t1" };
  const tool = (id: string) => ({ kind: "toolCall", rowId: id, turnId: "t1", toolName: "Read", status: "completed" });
  const answer = { kind: "assistantText", rowId: "answer", turnId: "t1", state: "completed" };
  const [segment] = buildConversationTurnWorkSegments({
    key: "t1",
    orderedRows: [user, marker(), tool("tool-1"), tool("tool-2"), answer] as never,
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
    ["userInput:user", "assistantWork:memory-recall:1", "assistantHistory:tool-1,tool-2", "assistantText:answer"],
  );
});

test("the row schema accepts the marker, and the texts are English", async () => {
  const { timelineMarkerPayloadSchema } = await import("@orvlet/shared/orvlet-protocol-v4");
  for (const reasons of [["meaning", "meaning"], ["keywords", "keywordsAndMeaning"]] as Reason[][]) {
    assert.equal(timelineMarkerPayloadSchema.safeParse(marker(reasons).marker).success, true);
  }
  assert.equal(timelineMarkerPayloadSchema.safeParse({ type: "memoryRecalled", summary: "x", matchedBy: ["meaning"] }).success, false, "names are required");
  assert.equal(timelineMarkerPayloadSchema.safeParse({ type: "memoryRecalled", names: ["a"], summary: "x" }).success, false, "reasons are required");
  assert.equal(timelineMarkerPayloadSchema.safeParse({ type: "memoryRecalled", names: ["a"], matchedBy: ["mode"], summary: "x" }).success, false);
  const { default: messages } = await import("../src/i18n/locales/en-US.js");
  const table = messages as Record<string, string>;
  assert.equal(table["settings.memory.autoRecall"], "Recall relevant memories automatically");
  const description = table["settings.memory.autoRecallDescription"] ?? "";
  assert.match(description, /by meaning when your knowledge encoder runs on this Mac/u);
  assert.match(description, /which memories were recalled and why/u);
  assert.match(description, /With an Orvlet Engine encoder, a message can start the engine and load the encoder\./u, "the resource cost is disclosed");
  assert.match(description, /In remote workspaces, memories are not saved automatically and are recalled by keywords only\./u, "the remote limits are disclosed");
  assert.equal(table["chat.memoryRecall.byKeywordsAndMeaning"], "by keywords and meaning");
  assert.equal(table["chat.memoryRecall.byMeaning"], "by meaning");
  assert.equal(table["chat.memoryRecall.byKeywords"], "by keywords");
});

test("the marker reports why the memories were chosen, not the ranking mode", async () => {
  const { memoryRecallReasonMessageId } = await import("../src/v4/memoryRecallMarker.js");
  // One memory chosen only by two shared words while vectors ranked the turn: "by keywords".
  assert.equal(memoryRecallReasonMessageId(["keywords"]), "chat.memoryRecall.byKeywords");
  assert.equal(memoryRecallReasonMessageId(["meaning", "meaning"]), "chat.memoryRecall.byMeaning");
  assert.equal(memoryRecallReasonMessageId(["keywordsAndMeaning"]), "chat.memoryRecall.byKeywordsAndMeaning");
  // Mixed reasons: the runtime's summary names each memory's reason, so no suffix is added.
  assert.equal(memoryRecallReasonMessageId(["keywords", "meaning"]), undefined);
  assert.equal(memoryRecallReasonMessageId([]), undefined);
});

test("the runtime preference is optional and an older Host's answer means off", async () => {
  const { orvletSessionRuntimePreferencesResultSchema } = await import("@orvlet/shared");
  const older = orvletSessionRuntimePreferencesResultSchema.parse({ nativeSearchEnhancementsEnabled: true, memoryEnabled: true });
  assert.equal(older.memoryAutoRecallEnabled, undefined);
  const current = orvletSessionRuntimePreferencesResultSchema.parse({ nativeSearchEnhancementsEnabled: true, memoryEnabled: true, memoryAutoRecallEnabled: true });
  assert.equal(current.memoryAutoRecallEnabled, true);
  assert.equal(
    orvletSessionRuntimePreferencesResultSchema.safeParse({ nativeSearchEnhancementsEnabled: true, memoryAutoRecallEnabled: "yes" }).success,
    false,
  );
});
