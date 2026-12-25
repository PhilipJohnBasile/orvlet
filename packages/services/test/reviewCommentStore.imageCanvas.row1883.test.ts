// Run with: pnpm exec tsx --test packages/services/test/reviewCommentStore.imageCanvas.row1883.test.ts
// specs/image-canvas.md: comments and picks persist in the task's review comment store.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createReviewCommentStore } from "../src/reviewComments/reviewCommentStore.js";

test("image comments and picks survive a new store instance and reject invalid points", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-image-canvas-"));
  try {
    const first = createReviewCommentStore({ rootDir: root });
    await first.add({ taskId: "t1", anchor: { kind: "image", path: "out/a.png", point: { x: 0.25, y: 0.5 } }, body: "Make the door red" });
    await first.add({ taskId: "t1", anchor: { kind: "image", path: "out/b.png", keep: true }, body: "Keep this version" });
    await assert.rejects(first.add({ taskId: "t1", anchor: { kind: "image", path: "out/a.png", point: { x: 1.5, y: 0 } }, body: "x" }));
    const reopened = await createReviewCommentStore({ rootDir: root }).list({ taskId: "t1" });
    assert.equal(reopened.length, 2);
    assert.deepEqual(reopened[0]?.anchor, { kind: "image", path: "out/a.png", point: { x: 0.25, y: 0.5 } });
    assert.equal(reopened[1]?.anchor.kind === "image" && reopened[1].anchor.keep, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
