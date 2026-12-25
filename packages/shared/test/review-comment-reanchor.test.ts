import assert from "node:assert/strict";
import test from "node:test";
import { resolveReviewAnchor } from "../src/review-comment-reanchor.js";

const anchor = { kind: "code", path: "a.ts", startLine: 2, endLine: 3, code: "beta();\ngamma();" } as const;

test("unchanged text stays anchored", () => {
  assert.deepEqual(resolveReviewAnchor(anchor, "alpha();\nbeta();\ngamma();\n"), { state: "anchored", startLine: 2, endLine: 3 });
});

test("text that appears once elsewhere is moved to its new lines", () => {
  assert.deepEqual(resolveReviewAnchor(anchor, "new1;\nnew2;\nalpha();\nbeta();\ngamma();"), { state: "moved", startLine: 4, endLine: 5 });
});

test("removed text is outdated", () => {
  assert.deepEqual(resolveReviewAnchor(anchor, "alpha();\ndelta();"), { state: "outdated" });
});

test("ambiguous text away from its lines is outdated", () => {
  const content = "beta();\ngamma();\nx;\nbeta();\ngamma();";
  assert.deepEqual(resolveReviewAnchor(anchor, content), { state: "outdated" });
});

test("deleted-side diff and artifact anchors do not move", () => {
  const removed = { kind: "diff", path: "a.ts", startLine: 1, endLine: 1, side: "deletions", code: "gone" } as const;
  assert.equal(resolveReviewAnchor(removed, "other").state, "anchored");
  assert.equal(resolveReviewAnchor({ kind: "plan", toolCallId: "t", quote: "q" }, "x").state, "anchored");
});

test("resolution never touches status or sent state", () => {
  const comment = { anchor, status: "resolved", sentAt: 5 };
  resolveReviewAnchor(comment.anchor, "zzz");
  assert.equal(comment.status, "resolved");
  assert.equal(comment.sentAt, 5);
});
