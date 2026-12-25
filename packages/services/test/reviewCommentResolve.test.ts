// Run with: pnpm exec tsx --tsconfig packages/services/tsconfig.json --test packages/services/test/reviewCommentResolve.test.ts
// Row 2056 (specs/review-feedback.md, "Review conversations"): the Host resolves only comments delivered to the asking chat.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createReviewCommentStore } from "../src/reviewComments/reviewCommentStore.js";

test("only comments delivered to the asking chat are resolved; the rest are refused with a reason", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-review-resolve-"));
  try {
    const store = createReviewCommentStore({ rootDir: root });
    const anchor = (path: string) => ({ kind: "code" as const, path, startLine: 1, endLine: 1, code: "x" });
    const a = await store.add({ taskId: "task-1", anchor: anchor("a.ts"), body: "fix a" });
    const b = await store.add({ taskId: "task-1", anchor: anchor("b.ts"), body: "fix b" });
    const c = await store.add({ taskId: "task-1", anchor: anchor("c.ts"), body: "never sent" });
    await store.markSent({ taskId: "task-1", ids: [a.id], deliveredTo: "chat-a" });
    await store.markSent({ taskId: "task-1", ids: [b.id], deliveredTo: "chat-b" });
    const outcome = await store.resolveDelivered({ taskId: "task-1", requesterSessionId: "chat-a", ids: [a.id, b.id, c.id, "missing"] });
    assert.deepEqual(outcome.resolved, [a.id]);
    assert.deepEqual(outcome.refused.map((entry) => [entry.id, entry.reason]), [
      [b.id, "This comment was not delivered to this chat."],
      [c.id, "This comment was not delivered to this chat."],
      ["missing", "The comment no longer exists."],
    ]);
    const after = Object.fromEntries((await store.list({ taskId: "task-1" })).map((entry) => [entry.id, entry.status]));
    assert.deepEqual(after, { [a.id]: "resolved", [b.id]: "open", [c.id]: "open" });
    // Resolving again is harmless and still reported resolved.
    assert.deepEqual((await store.resolveDelivered({ taskId: "task-1", requesterSessionId: "chat-a", ids: [a.id] })).resolved, [a.id]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a reply is stored only for a comment delivered to the asking chat, does not resolve it, and is cleared by a new send", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-review-reply-"));
  try {
    const store = createReviewCommentStore({ rootDir: root });
    const anchor = { kind: "code" as const, path: "a.ts", startLine: 1, endLine: 1, code: "x" };
    const a = await store.add({ taskId: "task-1", anchor, body: "fix a" });
    const b = await store.add({ taskId: "task-1", anchor, body: "fix b" });
    await store.markSent({ taskId: "task-1", ids: [a.id], deliveredTo: "chat-a" });
    await store.markSent({ taskId: "task-1", ids: [b.id], deliveredTo: "chat-b" });
    const outcome = await store.replyDelivered({
      taskId: "task-1",
      requesterSessionId: "chat-a",
      replies: [
        { id: a.id, text: "Which green?", askedQuestion: true },
        { id: b.id, text: "nope", askedQuestion: true },
        { id: "missing", text: "x", askedQuestion: false },
      ],
    });
    assert.deepEqual(outcome.replied, [a.id]);
    assert.deepEqual(outcome.refused.map((entry) => entry.id), [b.id, "missing"]);
    const list = await store.list({ taskId: "task-1" });
    const first = list.find((entry) => entry.id === a.id);
    assert.equal(first?.status, "open");
    assert.equal(first?.agentReply?.text, "Which green?");
    assert.equal(first?.agentReply?.askedQuestion, true);
    assert.equal(list.find((entry) => entry.id === b.id)?.agentReply, undefined);
    const empty = await store.replyDelivered({ taskId: "task-1", requesterSessionId: "chat-a", replies: [{ id: a.id, text: "  ", askedQuestion: true }] });
    assert.deepEqual(empty.replied, []);
    await store.markSent({ taskId: "task-1", ids: [a.id], deliveredTo: "chat-a" });
    assert.equal((await store.list({ taskId: "task-1" })).find((entry) => entry.id === a.id)?.agentReply, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
