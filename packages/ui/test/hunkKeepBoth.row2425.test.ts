// Row 2425 (specs/review-and-diff.md, "Keep both"): original and proposed text both land in the result.
import assert from "node:assert/strict";
import test from "node:test";
import { keepBothLines } from "../src/GitPane/hunkKeepBoth.js";

const L = (kind: "context" | "add" | "remove", text: string) => ({ kind, text, noNewlineAtEnd: false });

test("row 2425: keep both puts the original before the proposed text and keeps context", () => {
  assert.deepEqual(keepBothLines({ lines: [L("context", "a"), L("remove", "old1"), L("remove", "old2"), L("add", "new1"), L("context", "z")] }), ["a", "old1", "old2", "new1", "z"]);
});

test("row 2425: interleaved remove/add runs and pure add/remove", () => {
  assert.deepEqual(keepBothLines({ lines: [L("remove", "o"), L("add", "n"), L("context", "c"), L("add", "only")] }), ["o", "n", "c", "only"]);
  assert.deepEqual(keepBothLines({ lines: [L("remove", "gone")] }), ["gone"]);
});
