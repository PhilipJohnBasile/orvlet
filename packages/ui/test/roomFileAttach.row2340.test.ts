// Run with: pnpm exec tsx --test packages/ui/test/roomFileAttach.row2340.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { attachedFileBlock, readRoomFileText, ROOM_DOCUMENT_CONTENT_MAX } from "../src/work-chat/roomFileAttach.ts";

const file = (name: string, content: string) => ({ name, size: content.length, text: async () => content });

test("a text file is read; binary and over-long files are refused with a reason", async () => {
  assert.deepEqual(await readRoomFileText(file("rules.md", "Missing qty means 1."), 100), { ok: true, name: "rules.md", text: "Missing qty means 1." });
  const binary = await readRoomFileText(file("a.bin", "ab\u0000cd"), 100);
  assert.equal(binary.ok, false);
  const long = await readRoomFileText(file("big.txt", "x".repeat(ROOM_DOCUMENT_CONTENT_MAX + 1)), ROOM_DOCUMENT_CONTENT_MAX);
  assert.equal(long.ok, false);
  assert.match((long as { reason: string }).reason, /limit is 20,000/u);
});

test("an attached file block names the file on both ends", () => {
  assert.equal(attachedFileBlock("rules.md", "x"), "[Attached file: rules.md]\nx\n[End of rules.md]");
});
