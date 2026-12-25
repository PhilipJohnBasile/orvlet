// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/suggestedTasks.test.ts
// specs/suggested-tasks.md: chips per turn and the Start task request.
import assert from "node:assert/strict";
import test from "node:test";
import type { SuggestedTaskRecord } from "@orvlet/shared";
import type { ConversationRow } from "@orvlet/shared/orvlet-protocol-v4";
import { mapSuggestTaskCallsToTurns, selectTurnSuggestions } from "../src/v4/suggestedTasks.js";

const suggestion = (id: string, toolCallId: string, status: SuggestedTaskRecord["status"]) =>
  ({
    suggestionId: id,
    taskId: "sess_a",
    toolCallId,
    title: id,
    prompt: "p",
    reason: "r",
    status,
    createdAt: 1,
    updatedAt: 1,
  }) satisfies SuggestedTaskRecord;

test("chips stay under the turn of their SuggestTask call and dismissed ones are hidden", () => {
  const rows = [
    { rowId: 1, turnId: "t1", kind: "toolCall", toolName: "SuggestTask", toolCallId: "c1" },
    { rowId: 2, turnId: "t1", kind: "toolCall", toolName: "Read", toolCallId: "c2" },
    { rowId: 3, turnId: "t2", kind: "toolCall", toolName: "SuggestTask", toolCallId: "c3" },
    { rowId: 4, turnId: "t2", kind: "toolCall", toolName: "SuggestTask", toolCallId: "c4" },
  ] as unknown as ConversationRow[];
  const map = mapSuggestTaskCallsToTurns(rows);
  assert.deepEqual([...map.entries()], [
    ["c1", "t1"],
    ["c3", "t2"],
    ["c4", "t2"],
  ]);
  const suggestions = [
    suggestion("s1", "c1", "open"),
    suggestion("s3", "c3", "started"),
    suggestion("s4", "c4", "dismissed"),
    suggestion("s9", "c9", "open"),
  ];
  assert.deepEqual(selectTurnSuggestions("t1", map, suggestions).map((entry) => entry.suggestionId), ["s1"]);
  assert.deepEqual(selectTurnSuggestions("t2", map, suggestions).map((entry) => entry.suggestionId), ["s3"]);
  assert.deepEqual(selectTurnSuggestions("t3", map, suggestions), []);
});
