// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/media-budget.row3454.test.ts
// Row 3454 stage 2: the live media-spill equivalent of `shedContextBeforeCompaction` is the
// request-time byte budget in `projectMessagesForMediaBudget` (runtime/helpers/media-budget.ts).
// These tests pin its newest-first retention, latest-user protection, and hard-error behavior.
import assert from "node:assert/strict";
import test from "node:test";
import { MEDIA_BUDGET_CURRENT_ATTACHMENT_TOO_LARGE_ERROR_CODE, type ModelInputMessage } from "@orvlet/contracts";
import { projectMessagesForMediaBudget } from "../src/runtime/helpers/media-budget.ts";

function imageMessage(id: string, dataUrl: string): ModelInputMessage {
  return {
    role: "user",
    content: [{ type: "image", mediaType: "image/png", dataUrl, source: { id, kind: "inline" } }],
  };
}

function textMessage(text: string): ModelInputMessage {
  return { role: "user", content: text };
}

test("under the byte budget, messages pass through unchanged", () => {
  const messages = [imageMessage("old", "data:image/png;base64,AAAA"), textMessage("hello")];
  const result = projectMessagesForMediaBudget(messages, { maxMediaBytes: 1024 });
  assert.equal(result.omittedMediaCount, 0);
  assert.equal(result.retainedMediaCount, 1);
  assert.equal(result.totalMediaBytes, Buffer.byteLength("data:image/png;base64,AAAA", "utf8"));
  assert.equal(result.projectedMediaBytes, result.totalMediaBytes);
  assert.deepEqual(result.messages, messages);
});

test("over the byte budget, oldest media is omitted and newest retained", () => {
  const oldUrl = `data:image/png;base64,${"A".repeat(100)}`;
  const newUrl = `data:image/png;base64,${"B".repeat(100)}`;
  const messages = [imageMessage("old", oldUrl), textMessage("middle"), imageMessage("new", newUrl)];
  const result = projectMessagesForMediaBudget(messages, {
    maxMediaBytes: Buffer.byteLength(newUrl, "utf8"),
  });
  assert.equal(result.omittedMediaCount, 1);
  assert.equal(result.retainedMediaCount, 1);
  assert.equal(result.projectedMediaBytes, Buffer.byteLength(newUrl, "utf8"));
  const first = result.messages[0]?.content;
  assert.ok(Array.isArray(first));
  assert.equal(first[0]?.type, "text");
  assert.match(String((first[0] as { text: string }).text), /Media omitted from provider request/);
  assert.deepEqual(result.messages[2]?.content, [
    { type: "image", mediaType: "image/png", dataUrl: newUrl, source: { id: "new", kind: "inline" } },
  ]);
  // Non-mutating: stored history keeps both media blocks.
  assert.deepEqual(messages[0]?.content, [
    { type: "image", mediaType: "image/png", dataUrl: oldUrl, source: { id: "old", kind: "inline" } },
  ]);
});

test("latest real user media is protected even when it is the oldest", () => {
  const oldUrl = `data:image/png;base64,${"A".repeat(100)}`;
  const newUrl = `data:image/png;base64,${"B".repeat(100)}`;
  const messages = [imageMessage("old", oldUrl), imageMessage("new", newUrl)];
  const result = projectMessagesForMediaBudget(messages, {
    maxMediaBytes: Buffer.byteLength(oldUrl, "utf8"),
    latestRealUserMessageIndex: 0,
  });
  assert.equal(result.omittedMediaCount, 1);
  assert.equal(result.retainedMediaCount, 1);
  assert.deepEqual(result.messages[0]?.content, [
    { type: "image", mediaType: "image/png", dataUrl: oldUrl, source: { id: "old", kind: "inline" } },
  ]);
});

test("protected media alone over budget throws the attachment-too-large code", () => {
  const bigUrl = `data:image/png;base64,${"A".repeat(100)}`;
  const messages = [imageMessage("big", bigUrl)];
  assert.throws(
    () => projectMessagesForMediaBudget(messages, { maxMediaBytes: 10 }),
    (error: unknown) =>
      error instanceof Error &&
      (error as { code?: string }).code === MEDIA_BUDGET_CURRENT_ATTACHMENT_TOO_LARGE_ERROR_CODE,
  );
});

test("file blocks with inline text are not counted against the byte budget", () => {
  const messages: ModelInputMessage[] = [
    {
      role: "user",
      content: [{ type: "file", mediaType: "text/plain", name: "notes.txt", text: "hello" }],
    },
    imageMessage("img", "data:image/png;base64,AAAA"),
  ];
  const result = projectMessagesForMediaBudget(messages, { maxMediaBytes: 1024 });
  assert.equal(result.omittedMediaCount, 0);
  assert.equal(result.retainedMediaCount, 1);
  assert.equal(result.totalMediaBytes, Buffer.byteLength("data:image/png;base64,AAAA", "utf8"));
});

test("invalid maxMediaBytes throws a configuration error", () => {
  assert.throws(() => projectMessagesForMediaBudget([], { maxMediaBytes: Number.NaN }));
  assert.throws(() => projectMessagesForMediaBudget([], { maxMediaBytes: -1 }));
});
