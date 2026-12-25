// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/review-feedback-memory.row1714.test.ts
// Row 1714 (specs/review-feedback-memory.md): resolved review comments saved through the Settings
// revision path become project memories bound to their commit and symbol; MemoryRecall, automatic
// recall (reminder and marker) and the MEMORY.md index show them with the comment, commit and match
// while the symbol is unchanged (also after it moves), and leave them out once it changes; Settings
// review keeps listing them.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { reviewSymbolText, type ReviewFeedbackBinding } from "@orvlet/shared/review-feedback-memory";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { MessageHistoryImpl } from "../src/agent/message-history.ts";
import { reviewProjectMemoryFolder, reviseProjectMemoryFolder } from "../src/memory/review-facade.ts";
import { injectRelevantMemoryReminder, type AutoRecallTurnInput } from "../src/runtime/helpers/project-memory-auto-recall.ts";
import { loadProjectMemoryIndexContent } from "../src/runtime/methods/context.ts";
import { memoryTools, reviewFixture, type ReviewFixture } from "./memory-review-harness.ts";

const SOURCE = [
  'import { formatValue } from "./format.js";',
  "",
  "export class Store {",
  "  private readonly values = new Map<string, string>();",
  "",
  "  set(key: string, value: string): void {",
  "    if (!key) throw new Error(\"An empty key is not allowed.\");",
  "    this.values.set(key, formatValue(value));",
  "  }",
  "}",
  "",
].join("\n");

const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

function binding(root: string): ReviewFeedbackBinding {
  const lines = SOURCE.split("\n");
  return {
    version: 1,
    repository: "owner/store-lib",
    host: "github.com",
    pullRequest: 42,
    commentId: "1000001",
    url: "https://github.com/owner/store-lib/pull/42#discussion_r1000001",
    author: "reviewer-ana",
    resolvedBy: "author-bo",
    body: "Reject empty keys in Store.set before writing; the cache treats an empty key as a wildcard.",
    commit: "b".repeat(40),
    commentedCommit: "a".repeat(40),
    root,
    path: "src/store.ts",
    line: 7,
    symbol: { name: "Store.set", kind: "method", signature: "set(key: string, value: string): void {", startLine: 6, endLine: 9, sha256: sha256(reviewSymbolText(lines, 6, 9)) },
  };
}

async function project(fx: ReviewFixture, text: string): Promise<void> {
  await mkdir(join(fx.workspace, "src"), { recursive: true });
  await writeFile(join(fx.workspace, "src", "store.ts"), text);
}

function folderId(fx: ReviewFixture): string {
  return basename(dirname(fx.memoryRoot));
}

function turn(message: string): AutoRecallTurnInput {
  return { message, external: false, modelOnly: false, privateShell: false, shellOnly: false, traceContext: { traceId: "trace" } as AutoRecallTurnInput["traceContext"] };
}

test("a saved review comment is recalled with its comment, commit and match only while its symbol is unchanged", async () => {
  const fx = await reviewFixture();
  try {
    await project(fx, SOURCE);
    const saved = await reviseProjectMemoryFolder({ fileSystem: fx.fileSystem, cliStorageRoot: fx.cliRoot, folderId: folderId(fx), revision: { action: "retainReviewFeedback", bindings: [binding(fx.workspace)] } });
    assert.match(saved.message, /Saved 1 review comment as project memories: review-store-lib-42-1000001/u);
    const tools = memoryTools(fx);
    const recalled = JSON.stringify(await tools.call("MemoryRecall", { query: "empty keys in Store.set" }));
    assert.match(recalled, /review_comment=\\"https:\/\/github.com\/owner\/store-lib\/pull\/42#discussion_r1000001\\"/u);
    assert.match(recalled, /commit=\\"b{40}\\"/u);
    assert.match(recalled, /From review comment https:\/\/github.com\/owner\/store-lib\/pull\/42#discussion_r1000001 by reviewer-ana on owner\/store-lib#42; bound to Store.set in src\/store.ts at commit bbbbbbbbbbbb; match: the symbol is unchanged since then \(sha256 [0-9a-f]{12}, now at line 6\)/u);

    // Automatic recall: the reminder carries the same block and the marker names the comment and match.
    const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const runtime = {
      config: { memory: { enabled: true, autoRecall: true } },
      memoryRoot: fx.memoryRoot,
      fileSystemPort: new NodeFileSystemAdapter(),
      memoryPinnedContent: undefined,
      messageHistory: new MessageHistoryImpl(),
      sessionId: "sess_review",
      logger: undefined,
      createEvent: (type: string, payload: Record<string, unknown>) => ({ type, payload }),
      appendEvent: async (event: { type: string; payload: Record<string, unknown> }) => {
        events.push(event);
      },
    };
    const auto = await injectRelevantMemoryReminder(runtime as never, turn("Should Store.set reject empty keys before writing to the cache?"));
    assert.deepEqual(auto?.names, ["review-store-lib-42-1000001"]);
    const marker = events.find((event) => event.type === "memory_recalled");
    assert.match(String(marker?.payload.summary), /review-store-lib-42-1000001: From review comment https:\/\/github.com\/owner\/store-lib\/pull\/42#discussion_r1000001 by reviewer-ana/u);
    assert.match(String(marker?.payload.summary), /match: the symbol is unchanged since then/u);
    assert.match(await loadProjectMemoryIndexContent({ fileSystemPort: fx.fileSystem, now: () => new Date(), readFileState: new Map() } as never, fx.memoryRoot) ?? "", /review-store-lib-42-1000001/u);

    // Moved but unchanged: still recalled, at its new line.
    await project(fx, `// A header comment.\n// Another line.\n${SOURCE}`);
    assert.match(JSON.stringify(await tools.call("MemoryRecall", { query: "empty keys in Store.set" })), /now at line 8/u);

    // Changed: suppressed from MemoryRecall, automatic recall and the index; Settings still lists it.
    await project(fx, SOURCE.replace('if (!key) throw new Error("An empty key is not allowed.");', "// keys are checked by the caller"));
    const after = JSON.stringify(await tools.call("MemoryRecall", { query: "empty keys in Store.set" }));
    assert.doesNotMatch(after, /review-store-lib-42-1000001/u);
    assert.equal(await injectRelevantMemoryReminder({ ...runtime, messageHistory: new MessageHistoryImpl() } as never, turn("Should Store.set reject empty keys before writing to the cache?")), undefined);
    assert.doesNotMatch(await loadProjectMemoryIndexContent({ fileSystemPort: fx.fileSystem, now: () => new Date(), readFileState: new Map() } as never, fx.memoryRoot) ?? "", /review-store-lib-42-1000001/u);
    const review = await reviewProjectMemoryFolder({ fileSystem: fx.fileSystem, cliStorageRoot: fx.cliRoot, folderId: folderId(fx) });
    assert.ok(review.memories.some((memory) => memory.name === "review-store-lib-42-1000001"), "Settings review keeps listing it");
  } finally {
    await fx.cleanup();
  }
});

test("a removed file or symbol suppresses the memory; saving creates the project's first memory folder", async () => {
  const fx = await reviewFixture();
  try {
    await project(fx, SOURCE);
    await reviseProjectMemoryFolder({ fileSystem: fx.fileSystem, cliStorageRoot: fx.cliRoot, folderId: folderId(fx), revision: { action: "retainReviewFeedback", bindings: [binding(fx.workspace)] } });
    await project(fx, SOURCE.replace("  set(key: string, value: string): void {", "  put(key: string, value: string): void {"));
    assert.doesNotMatch(JSON.stringify(await memoryTools(fx).call("MemoryRecall", { query: "empty keys in Store.set" })), /review-store-lib/u);
    const fresh = basename(dirname(fx.otherMemoryRoot)).replace(/-[a-f0-9]{16}$/u, "-0123456789abcdef");
    const created = await reviseProjectMemoryFolder({ fileSystem: fx.fileSystem, cliStorageRoot: fx.cliRoot, folderId: fresh, revision: { action: "retainReviewFeedback", bindings: [binding(fx.workspace)] } });
    assert.match(created.message, /Saved 1 review comment/u);
  } finally {
    await fx.cleanup();
  }
});
