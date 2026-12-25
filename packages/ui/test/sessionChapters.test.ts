// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/sessionChapters.test.ts
// specs/session-chapters.md: chapters from MarkChapter rows and Host pins.
import assert from "node:assert/strict";
import test from "node:test";
import type { ConversationRow } from "@orvlet/shared/orvlet-protocol-v4";
import {
  buildSessionChapters,
  chapterRowKey,
  pinnedChapterTitle,
  readAgentChapter,
  resolveActiveChapterIndex,
} from "../src/v4/sessionChapters.js";

const base = { turnId: "t1", createdAt: "2026-09-25T00:00:00.000Z", createdAtSeq: 1 };

function toolRow(rowId: number, input: unknown, status = "success", toolName = "MarkChapter") {
  return {
    ...base,
    rowId,
    kind: "toolCall",
    toolCallId: `call_${rowId}`,
    toolName,
    status,
    inputText: typeof input === "string" ? input : JSON.stringify(input),
    ...(typeof input === "string" ? {} : { input }),
  } as unknown as ConversationRow;
}

function textRow(rowId: number, kind: "userInput" | "assistantText", text: string, entityId?: string) {
  return {
    ...base,
    rowId,
    kind,
    text,
    ...(entityId ? { entityId } : {}),
    ...(kind === "userInput" ? { origin: "realUser" } : { state: "complete" }),
  } as unknown as ConversationRow;
}

test("row keys prefer the canonical entity id and fall back to the row id", () => {
  assert.equal(chapterRowKey({ rowId: 4, entityId: "ent_x" }), "ent_x");
  assert.equal(chapterRowKey({ rowId: 4 }), "row:4");
  assert.equal(chapterRowKey({ rowId: 4, entityId: "  " }), "row:4");
});

test("MarkChapter rows are chapters unless unnamed, failed or cancelled", () => {
  assert.deepEqual(readAgentChapter(toolRow(1, { title: " Fixes ", summary: "Green suite" })), {
    title: "Fixes",
    summary: "Green suite",
  });
  // The input may only be present as streamed text.
  assert.deepEqual(readAgentChapter(toolRow(2, '{"title":"Verify"}')), { title: "Verify" });
  assert.equal(readAgentChapter(toolRow(3, '{"title":"Ver')), null);
  assert.equal(readAgentChapter(toolRow(4, { title: "X" }, "error")), null);
  assert.equal(readAgentChapter(toolRow(5, { title: "X" }, "cancelled")), null);
  assert.equal(readAgentChapter(toolRow(6, { title: "" })), null);
  assert.equal(readAgentChapter(toolRow(7, { title: "X" }, "success", "TodoWrite")), null);
});

test("chapters merge agent marks and pins in conversation order", () => {
  const rows = [
    textRow(1, "userInput", "Fix the parser", "ent_q1"),
    toolRow(2, { title: "Exploration" }),
    textRow(3, "assistantText", "Found it", "ent_a1"),
    toolRow(4, { title: "Fix" }),
    textRow(5, "userInput", "Now test it"),
  ];
  const pins = [
    { taskId: "sess", rowKey: "row:5", title: "Testing", createdAt: 2 },
    { taskId: "sess", rowKey: "ent_q1", title: "Start", createdAt: 1 },
    { taskId: "sess", rowKey: "ent_gone", title: "Earlier", createdAt: 0 },
  ];
  const { chapters, unresolvedPinCount } = buildSessionChapters(rows, pins);
  assert.deepEqual(
    chapters.map((chapter) => [chapter.source, chapter.title, chapter.rowId]),
    [
      ["pinned", "Start", 1],
      ["agent", "Exploration", 2],
      ["agent", "Fix", 4],
      ["pinned", "Testing", 5],
    ],
  );
  assert.equal(unresolvedPinCount, 1);
  assert.equal(resolveActiveChapterIndex(chapters, undefined), -1);
  assert.equal(resolveActiveChapterIndex(chapters, 3), 1);
  assert.equal(resolveActiveChapterIndex(chapters, 9), 3);
});

test("a pinned message is titled by its first line", () => {
  assert.equal(pinnedChapterTitle("\n## Release notes\nmore"), "Release notes");
  assert.equal(pinnedChapterTitle("   "), "Pinned message");
  const long = pinnedChapterTitle("x".repeat(200));
  assert.equal(long.length, 80);
  assert.ok(long.endsWith("…"));
});
