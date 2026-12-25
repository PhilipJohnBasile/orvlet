// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/attachment-budget.test.ts
// Attached file budget (specs/model-context-compaction.md): slicing boundaries, equal shares per
// text attachment, non-text attachments untouched, and the omitted-range marker.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { applyAttachmentTokenBudget, sliceTextToTokenBudget } from "../src/runtime/helpers/attachment-budget.ts";
import { resolveTurnAttachments } from "../src/runtime/helpers/attachments.ts";
import type { ResolvedTurnAttachment } from "../src/runtime/types.ts";

const lines = (count: number, prefix = "line") =>
  Array.from({ length: count }, (_, index) => `${prefix} ${index + 1} ${"x".repeat(30)}`).join("\n");

test("text within the budget is unchanged; larger text keeps whole head and tail lines and names the gap", () => {
  const small = lines(5);
  assert.deepEqual(sliceTextToTokenBudget(small, 1_000, "a.txt"), { text: small, sliced: false });
  const big = lines(400);
  const { text, sliced } = sliceTextToTokenBudget(big, 500, "big.log");
  assert.equal(sliced, true);
  assert.ok(Math.ceil(text.length / 4) <= 500 + 60, "about the budget, plus the marker line");
  const out = text.split("\n");
  assert.equal(out[0], `line 1 ${"x".repeat(30)}`);
  assert.equal(out.at(-1), `line 400 ${"x".repeat(30)}`);
  const marker = out.find((line) => line.startsWith("[… lines "))!;
  const [, start, end] = /lines (\d+)–(\d+) of big\.log/u.exec(marker)!;
  assert.equal(out.indexOf(marker), Number(start) - 1, "the head ends right before the omitted range");
  assert.equal(out.length - out.indexOf(marker) - 1, 400 - Number(end), "the tail starts right after it");
  assert.match(marker, new RegExp(`offset ${start} and limit ${Number(end) - Number(start) + 1}`, "u"));
});

test("the budget is shared equally by text attachments; others are untouched", () => {
  const text = (name: string, content: string): ResolvedTurnAttachment => ({
    contentBlock: { type: "text", text: content },
    filename: name,
    metadata: { preview: { text: content, truncated: false }, recoverability: "provider_ready", storageKind: "inline" },
    mime: "text/plain",
    url: name,
  });
  const image: ResolvedTurnAttachment = {
    contentBlock: { type: "text", text: "Attached image/png: shot.png" },
    metadata: { recoverability: "metadata_only", storageKind: "local_ref" },
    mime: "image/png",
    url: "shot.png",
  };
  const result = applyAttachmentTokenBudget([text("a.txt", lines(300)), image, text("b.txt", lines(20))], 1_000);
  assert.match((result[0]!.contentBlock as { text: string }).text, /omitted to fit the attached-file budget \(500 tokens\)/u);
  assert.equal(result[0]!.metadata.preview?.truncated, true);
  assert.equal(result[0]!.metadata.recoverability, "preview_only");
  assert.equal(result[1], image, "a path reference is not budgeted");
  assert.equal((result[2]!.contentBlock as { text: string }).text, lines(20), "a small file keeps its full text");
  assert.deepEqual(applyAttachmentTokenBudget([text("a.txt", lines(300))], undefined)[0]!.contentBlock, text("a.txt", lines(300)).contentBlock);
});

test("a real attached file is sliced when the runtime resolves the message", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-attachment-budget-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "server.log"), lines(2_000, "log"));
  const [resolved] = await resolveTurnAttachments([{ type: "file", path: "server.log" }] as never, {
    fileSystemPort: new NodeFileSystemAdapter(),
    traceContext: { traceId: "t" } as never,
    workingDirectory: root,
    textTokenBudget: 800,
  });
  const text = (resolved!.contentBlock as { text: string }).text;
  assert.match(text, /lines \d+–\d+ of server\.log omitted/u);
  assert.ok(text.length / 4 < 1_000);
});
