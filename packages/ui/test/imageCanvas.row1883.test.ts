// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/imageCanvas.row1883.test.ts
// specs/image-canvas.md: anchors, picks and the composed edit prompts.
import assert from "node:assert/strict";
import test from "node:test";
import type { ReviewComment, ReviewCommentAnchor } from "@orvlet/shared";
import { reviewCommentSchema } from "@orvlet/shared";
import { composeImageEdits, imageAnchor, keptPaths, nudgePoint, pickAnchor, pickForImage } from "../src/image-canvas/imageCanvasModel.js";
import { taskCanvasImages } from "../src/image-canvas/TaskImageCanvas.js";
import { reviewAnchorLabel, selectCommentsToSend } from "../src/lib/reviewComments.js";

let n = 0;
const comment = (anchor: ReviewCommentAnchor, body: string, extra: Partial<ReviewComment> = {}): ReviewComment => ({
  id: `c${++n}`, anchor, body, status: "open", createdAt: n, updatedAt: n, ...extra,
});

test("anchors validate and clamp", () => {
  const point = imageAnchor("a.png", { x: 2, y: -1 });
  assert.deepEqual(point, { kind: "image", path: "a.png", point: { x: 1, y: 0 } });
  assert.equal(reviewCommentSchema.safeParse(comment(point, "x")).success, true);
  assert.equal(reviewCommentSchema.safeParse(comment({ kind: "image", path: "a.png", point: { x: 2, y: 0 } }, "x")).success, false);
  assert.deepEqual(nudgePoint({ x: 0.98, y: 0.5 }, 1, 0), { x: 1, y: 0.5 });
});

test("one prompt per image carries only that image's pending comments", () => {
  const list = [
    comment(imageAnchor("a.png", { x: 0.35, y: 0.6 }), "Make the door red"),
    comment(imageAnchor("a.png"), "Warmer light"),
    comment(imageAnchor("b.png"), "Already sent", { sentAt: 5 }),
    comment(imageAnchor("c.png"), "Resolved", { status: "resolved" }),
    comment(pickAnchor("c.png"), "Keep this version"),
    comment({ kind: "plan", toolCallId: "t", quote: "q" }, "not an image"),
  ];
  const edits = composeImageEdits(list, ["a.png", "b.png", "c.png"]);
  assert.equal(edits.length, 1);
  assert.equal(edits[0]!.path, "a.png");
  assert.equal(edits[0]!.commentIds.length, 2);
  assert.match(edits[0]!.prompt, /`a\.png`.*GenerateImage.*sourcePath/s);
  assert.match(edits[0]!.prompt, /1\. Point \(35% from the left, 60% from the top\): Make the door red/);
  assert.match(edits[0]!.prompt, /2\. Whole image: Warmer light/);
  assert.doesNotMatch(edits[0]!.prompt, /Already sent|Resolved|Keep this version|b\.png|c\.png/);
});

test("picks are tracked and never sent as comments", () => {
  const pick = comment(pickAnchor("c.png"), "Keep this version");
  const list = [pick, comment(imageAnchor("c.png"), "tweak")];
  assert.deepEqual(keptPaths(list), ["c.png"]);
  assert.equal(pickForImage(list, "c.png")?.id, pick.id);
  assert.equal(pickForImage(list, "a.png"), undefined);
  assert.deepEqual(selectCommentsToSend(list, "allOpen"), []);
  assert.equal(reviewAnchorLabel(pickAnchor("c.png")), "c.png · kept");
});

test("the canvas lists non-deleted image outputs, newest first, at most 12", () => {
  const outputs = Array.from({ length: 14 }, (_, i) => ({ id: `i${i}`, kind: "image" as const, title: `i${i}`, path: `i${i}.png`, source: "image" as const, toolCallId: "t", createdAt: i }));
  const listed = taskCanvasImages([...outputs, { id: "d", kind: "image", title: "d", path: "d.png", source: "image", toolCallId: "t", createdAt: 99, action: "deleted" }, { id: "f", kind: "file", title: "f", path: "f.txt", source: "write", toolCallId: "t", createdAt: 100 }]);
  assert.equal(listed.length, 12);
  assert.equal(listed[0]!.id, "i13");
});
