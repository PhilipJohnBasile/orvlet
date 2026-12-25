// Run with: pnpm exec tsx --test packages/services/test/reviewCommentStore.test.ts
// Review comment store (specs/review-feedback.md, "Ownership and persistence").
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { REVIEW_COMMENTS_MAX_PER_TASK } from "@orvlet/shared";
import { createReviewCommentStore } from "../src/reviewComments/reviewCommentStore.js";

async function withRoot(body: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-review-comments-"));
  try {
    await body(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const CODE_ANCHOR = { kind: "code" as const, path: "src/a.ts", startLine: 3, endLine: 3, code: "const a = 1;" };

test("add, list, resolve, reopen, edit, mark sent and delete", async () => {
  await withRoot(async (root) => {
    let time = 1_000;
    const store = createReviewCommentStore({ rootDir: root, now: () => time });
    const first = await store.add({ taskId: "task_1", anchor: CODE_ANCHOR, body: "  Rename this  " });
    assert.equal(first.body, "Rename this");
    assert.equal(first.status, "open");
    time += 1;
    const second = await store.add({
      taskId: "task_1",
      anchor: { kind: "artifact", path: "docs/report.md", quote: "Q3 numbers" },
      body: "Use a table",
    });
    assert.deepEqual((await store.list({ taskId: "task_1" })).map((c) => c.id), [first.id, second.id]);
    const resolved = await store.update({ taskId: "task_1", id: first.id, status: "resolved" });
    assert.equal(resolved.status, "resolved");
    assert.equal((await store.update({ taskId: "task_1", id: first.id, status: "open" })).status, "open");
    assert.equal((await store.update({ taskId: "task_1", id: first.id, body: "Rename to count" })).body, "Rename to count");
    const sent = await store.markSent({ taskId: "task_1", ids: [second.id] });
    assert.equal(sent[0]?.sentAt, time);
    await store.remove({ taskId: "task_1", id: first.id });
    assert.deepEqual((await store.list({ taskId: "task_1" })).map((c) => c.id), [second.id]);
    await assert.rejects(store.update({ taskId: "task_1", id: first.id, status: "resolved" }), /no longer exists/);
    assert.deepEqual(await store.list({ taskId: "other" }), [], "tasks are separate");
  });
});

test("comments persist across store instances, with a private file", async () => {
  await withRoot(async (root) => {
    const store = createReviewCommentStore({ rootDir: root });
    await store.add({ taskId: "task_2", anchor: CODE_ANCHOR, body: "Keep" });
    const again = createReviewCommentStore({ rootDir: root });
    assert.equal((await again.list({ taskId: "task_2" }))[0]?.body, "Keep");
    const mode = (await stat(join(root, "task_2.json"))).mode & 0o777;
    assert.equal(mode, 0o600);
  });
});

test("invalid input is refused and nothing is stored", async () => {
  await withRoot(async (root) => {
    const store = createReviewCommentStore({ rootDir: root });
    await assert.rejects(store.add({ taskId: "t", anchor: CODE_ANCHOR, body: "   " }));
    await assert.rejects(store.add({ taskId: "t", anchor: { kind: "code", path: "", startLine: 1, endLine: 1, code: "" }, body: "x" }));
    await assert.rejects(store.add({ taskId: "t", anchor: { kind: "unknown" } as never, body: "x" }));
    assert.deepEqual(await store.list({ taskId: "t" }), []);
  });
});

test("the per-task limit refuses the next comment", async () => {
  await withRoot(async (root) => {
    const comments = Array.from({ length: REVIEW_COMMENTS_MAX_PER_TASK }, (_, index) => ({
      id: `c${index}`,
      anchor: CODE_ANCHOR,
      body: "x",
      status: "resolved",
      createdAt: 1,
      updatedAt: 1,
    }));
    await writeFile(join(root, "full.json"), JSON.stringify({ version: 1, comments }));
    const store = createReviewCommentStore({ rootDir: root });
    await assert.rejects(store.add({ taskId: "full", anchor: CODE_ANCHOR, body: "one more" }), /500 comments/);
  });
});

test("an unreadable file is set aside, never overwritten silently", async () => {
  await withRoot(async (root) => {
    await writeFile(join(root, "task_3.json"), "{not json");
    const warnings: string[] = [];
    const store = createReviewCommentStore({ rootDir: root, now: () => 42, onWarning: (message) => warnings.push(message) });
    assert.deepEqual(await store.list({ taskId: "task_3" }), []);
    const files = await readdir(root);
    assert.ok(files.includes("task_3.json.corrupt-42"), files.join(","));
    assert.equal(await readFile(join(root, "task_3.json.corrupt-42"), "utf8"), "{not json");
    assert.equal(warnings.length, 1);
  });
});

test("task ids that are not safe file names are hashed", async () => {
  await withRoot(async (root) => {
    const store = createReviewCommentStore({ rootDir: root });
    await store.add({ taskId: "../escape/task", anchor: CODE_ANCHOR, body: "x" });
    const files = await readdir(root);
    assert.equal(files.length, 1);
    assert.match(files[0]!, /^h[0-9a-f]{48}\.json$/);
  });
});

test("concurrent adds to one task are all kept", async () => {
  await withRoot(async (root) => {
    const store = createReviewCommentStore({ rootDir: root });
    await Promise.all(Array.from({ length: 10 }, (_, index) => store.add({ taskId: "busy", anchor: CODE_ANCHOR, body: `c${index}` })));
    assert.equal((await store.list({ taskId: "busy" })).length, 10);
  });
});
