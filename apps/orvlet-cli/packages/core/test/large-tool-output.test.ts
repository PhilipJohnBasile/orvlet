// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/large-tool-output.test.ts
// Large tool output (specs/local-model-agent-aids.md): model-scaled threshold, head/tail excerpt
// with a paged read hint, and reading the saved file back in pages with Read.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import {
  resolveModelToolResultLimitBytes,
  resolvePersistedPreviewChars,
  serializeOutput,
} from "../src/tool/executor/result-serialization.ts";
import {
  formatGenericPersistedOutputContent,
  persistedOutputPageLines,
  headTailExcerpt,
} from "../src/tool/result-persistence-format.ts";
import { readToolEntry } from "../src/tool/handlers/read.ts";
import type { ToolEntry, ToolExecutionContext } from "../src/tool/types.ts";
import type { ToolExecutorDeps } from "../src/tool/executor/types.ts";

function lines(count: number): string {
  return Array.from({ length: count }, (_, index) => `line ${index + 1} ${"x".repeat(40)}`).join("\n");
}

function modelWithWindow(contextWindow: number) {
  return { properties: { contextWindow } } as never;
}

test("the tool result threshold scales with the context window and keeps large-window budgets", () => {
  assert.equal(resolveModelToolResultLimitBytes(undefined), undefined);
  assert.equal(resolveModelToolResultLimitBytes(0), undefined);
  assert.equal(resolveModelToolResultLimitBytes(2_048), 4_000);
  assert.equal(resolveModelToolResultLimitBytes(8_192), 4_096);
  assert.equal(resolveModelToolResultLimitBytes(32_768), 16_384);
  assert.equal(resolveModelToolResultLimitBytes(131_072), 65_536);
  assert.equal(resolveModelToolResultLimitBytes(200_000), 100_000);
  assert.equal(resolvePersistedPreviewChars(undefined), 2_000);
  assert.equal(resolvePersistedPreviewChars(4_096), 682);
  assert.equal(resolvePersistedPreviewChars(100_000), 2_000);
});

test("the excerpt keeps the first and last lines within the budget", () => {
  const excerpt = headTailExcerpt(lines(1_000), 600);
  assert.match(excerpt.head, /^line 1 /);
  assert.match(excerpt.tail, /line 1000 x+$/);
  assert.ok(excerpt.head.length + excerpt.tail.length <= 600);
  assert.ok(excerpt.omittedLines > 900);
  const small = headTailExcerpt("short\n", 600);
  assert.deepEqual(small, { head: "short", tail: "", omittedLines: 0 });
  const oneLongLine = headTailExcerpt("y".repeat(5_000), 600);
  assert.equal(oneLongLine.head.length, 301);
  assert.equal(oneLongLine.omittedLines, 0);
});

test("the envelope names the file, the line count and how to read it in pages", () => {
  const text = formatGenericPersistedOutputContent({
    content: lines(500),
    originalBytes: 25_000,
    persistedPath: "/tmp/session/out.txt",
    previewChars: 400,
  });
  assert.match(text, /^<persisted-output>\nOutput too large \(25 KB\)\. Full output saved to: \/tmp\/session\/out\.txt\n\nPreview \(first and last lines of 500\):\nline 1 /);
  assert.match(text, /\[\.\.\. \d+ lines omitted \.\.\.\]\n(?:.*\n)*line 500 x+\n/);
  assert.match(
    text,
    /Read \(file_path: "\/tmp\/session\/out\.txt", offset: <line>, limit: \d+\) or search it with Grep \(path: "\/tmp\/session\/out\.txt"\)\.\n<\/persisted-output>$/,
  );
});

test("the paged read hint fits the model-scaled budget of a small window", () => {
  const content = lines(500);
  // A large window (unscaled preview) keeps 200-line pages.
  assert.equal(persistedOutputPageLines(content, 2_000), 200);
  // An 8K window: preview 682 characters, result budget about 4 KB.
  const small = persistedOutputPageLines(content, resolvePersistedPreviewChars(4_096));
  assert.ok(small >= 10 && small < 200, String(small));
  const averageLine = Buffer.byteLength(content, "utf8") / 500 + 8;
  assert.ok(small * averageLine <= 682 * 6, `${small} lines exceed the budget`);
  const text = formatGenericPersistedOutputContent({
    content,
    originalBytes: 25_000,
    persistedPath: "/tmp/session/out.txt",
    previewChars: resolvePersistedPreviewChars(4_096),
  });
  assert.match(text, new RegExp(`limit: ${small}\\)`));
  // Very long lines never suggest fewer than 10 lines.
  assert.equal(persistedOutputPageLines("x".repeat(10_000) + "\n" + "y".repeat(10_000), 400), 10);
});

function spillEntry(strategy: "artifact" | "truncate"): ToolEntry {
  return {
    metadata: { name: "Bashlike" },
    resultBudget: {
      maxInlineBytes: 30_000,
      maxModelBytes: 30_000,
      strategy,
      preview: { direction: "head" },
      ...(strategy === "artifact" ? { artifact: { enabled: true, retention: "session" } } : {}),
    },
  } as unknown as ToolEntry;
}

function depsWithStore(dir: string) {
  const writes: string[] = [];
  const deps = {
    sessionId: "session_1",
    artifactStore: {
      async writeToolResultArtifact(request: { content: string; toolCallId: string }) {
        const path = join(dir, `${request.toolCallId}.txt`);
        await writeFile(path, request.content, "utf8");
        writes.push(path);
        return { id: "a", uri: "orvlet-artifact://a", path, bytes: request.content.length, contentType: "text/plain", createdAt: new Date() };
      },
    },
  } as unknown as ToolExecutorDeps;
  return { deps, writes };
}

test("output above the model-scaled threshold spills to a file; a large window keeps it inline", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-spill-"));
  try {
    const output = lines(300); // about 14 KB
    const small = depsWithStore(dir);
    const spilled = await serializeOutput(
      small.deps,
      output,
      spillEntry("artifact"),
      { traceId: "t" } as never,
      "call_small",
      new AbortController().signal,
      modelWithWindow(8_192),
    );
    assert.equal(spilled.truncated, true);
    assert.equal(small.writes.length, 1);
    assert.equal(await readFile(small.writes[0]!, "utf8"), output);
    assert.ok(spilled.returnedBytes < 4_096);
    assert.match(spilled.content, /Full output saved to: .*call_small\.txt/);
    assert.match(spilled.content, /line 300 x+/);

    const large = depsWithStore(dir);
    const inline = await serializeOutput(
      large.deps,
      output,
      spillEntry("artifact"),
      { traceId: "t" } as never,
      "call_large",
      new AbortController().signal,
      modelWithWindow(200_000),
    );
    assert.equal(inline.truncated, false);
    assert.equal(large.writes.length, 0);
    assert.equal(inline.content, output);

    const unknown = depsWithStore(dir);
    const noModel = await serializeOutput(
      unknown.deps,
      output,
      spillEntry("artifact"),
      { traceId: "t" } as never,
      "call_none",
      new AbortController().signal,
    );
    assert.equal(noModel.truncated, false);

    const truncating = depsWithStore(dir);
    const truncated = await serializeOutput(
      truncating.deps,
      output,
      spillEntry("truncate"),
      { traceId: "t" } as never,
      "call_truncate",
      new AbortController().signal,
      modelWithWindow(8_192),
    );
    assert.equal(truncated.truncated, true);
    assert.equal(truncating.writes.length, 0);
    assert.ok(truncated.returnedBytes <= 4_096);
    assert.match(truncated.content, /Tool output truncated by resultBudget/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the saved file reads back in pages with Read offset and limit", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-spill-read-"));
  try {
    const path = join(dir, "spilled.txt");
    await writeFile(path, lines(1_000), "utf8");
    const context = {
      toolCallId: "call_read",
      traceId: "trace",
      abortSignal: new AbortController().signal,
      workingDirectory: dir,
      workspaceRoot: dir,
      sessionId: "session_1",
      fileSystemPort: new NodeFileSystemAdapter({ textSearchEngine: "javascript" }),
    } as unknown as ToolExecutionContext;
    const output = await readToolEntry.handler({ file_path: path, offset: 401, limit: 200 }, context);
    const content = readToolEntry.formatModelContent!(output);
    const text = typeof content === "string" ? content : JSON.stringify(content);
    assert.match(text, /401\s*\S*line 401 /);
    assert.match(text, /600\s*\S*line 600 /);
    assert.doesNotMatch(text, /line 400 /);
    assert.doesNotMatch(text, /line 601 /);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a screenshot stays with a result whose text is shortened for a small window", async () => {
  const { createComputerUseToolEntries } = await import("../src/tool/handlers/computer-use.ts");
  const entry = createComputerUseToolEntries({ allowedApps: [] } as never).find(
    (candidate) => candidate.metadata.name === "computer_use_get_app_state",
  )!;
  const text = Array.from({ length: 400 }, (_, index) => `  AXButton "Item ${index}" actions=Press,ShowMenu @${index},${index} 80x20`).join("\n");
  const output = { text, screenshot: { mimeType: "image/png", data: "iVBORw0KGgo=" } };
  for (const contextWindow of [8_192, 32_768]) {
    const serialized = await serializeOutput(
      { sessionId: "s" } as never,
      output,
      entry,
      { traceId: "t" } as never,
      "call_cu",
      new AbortController().signal,
      modelWithWindow(contextWindow),
    );
    assert.equal(serialized.truncated, true, `window ${contextWindow}`);
    const content = serialized.modelContent;
    assert.ok(Array.isArray(content), `window ${contextWindow}: ${typeof content}`);
    assert.ok(content.some((block) => block.type === "image"), `window ${contextWindow} lost the screenshot`);
  }
});
