import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { bashSanitizedReceiptPath } from "@orvlet/shared/bash-sanitized-output";
import { createRuntimeToolOutputLocator, toolOutputIndexFor } from "../src/runtime/helpers/tool-output-index.ts";
import { createReadToolOutputToolEntry } from "../src/tool/tool-output-retrieval.ts";
import { serializeOutput } from "../src/tool/executor/result-serialization.ts";
import { completedToolPartMetadata } from "../src/runtime/methods/tool-part-metadata.ts";
import type { ToolEntry, ToolExecutionContext, ToolExecutionResult } from "../src/tool/types.ts";

const generation = "1".repeat(32);
const context = { abortSignal: new AbortController().signal, model: { properties: { contextWindow: 200000 } } } as ToolExecutionContext;
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const content = "already masked output\n".repeat(1000);
const receipt = (path: string, writer = generation) => JSON.stringify({ version: 1, outputFile: path,
  generation: writer, sessionId: "session", toolCallId: "call", createdAt: "2026-11-08T00:00:00.000Z" });

for (const kind of ["live", "restored"] as const) {
  for (const mutation of ["removed", "changed generation"] as const) {
    test(`${kind} hash lookup rechecks a ${mutation} sanitized receipt after caching`, async (t) => {
      const root = await mkdtemp(join(tmpdir(), "orvlet-receipt-cache-"));
      t.after(() => rm(root, { recursive: true, force: true }));
      const directory = join(root, "bash-sanitized-v1", "session"); await mkdir(directory, { recursive: true });
      const path = join(directory, "call-stdout.log"); await writeFile(path, content);
      await writeFile(bashSanitizedReceiptPath(path), receipt(path));
      const runtime = { sessionId: "session", sessionStore: { messages: async () => [] as unknown[] } };
      const index = toolOutputIndexFor(runtime);
      const entry = { metadata: { name: "Bash" }, wholeOutputFile: () => ({ path, safeOutputGeneration: generation }),
        resultBudget: { maxInlineBytes: 1000, maxModelBytes: 1000, strategy: "artifact", artifact: { enabled: true, retention: "session" } },
      } as unknown as ToolEntry;
      const serialized = await serializeOutput({ sessionId: "session", toolOutputIndex: index } as never,
        { output: "saved output" }, entry, { traceId: "trace" } as never, "call", new AbortController().signal,
        { properties: { contextWindow: 8192 } } as never);
      assert.equal(serialized.outputSanitized, true);
      const metadata = completedToolPartMetadata({ toolName: "Bash", success: true, serialization: serialized } as unknown as ToolExecutionResult);
      const restored = { sessionId: "session", sessionStore: { messages: async () => [{ info: {}, parts: [{ type: "tool", state: { status: "completed", metadata } }] }] } };
      const locate = createRuntimeToolOutputLocator((kind === "live" ? runtime : restored) as never);
      assert.equal(await locate(sha(content)), path, "the initial valid receipt permits the exact saved output");
      if (mutation === "removed") await rm(bashSanitizedReceiptPath(path));
      else await writeFile(bashSanitizedReceiptPath(path), receipt(path, "2".repeat(32)));
      assert.equal(await readFile(path, "utf8"), content, "the byte hash remains unchanged");
      assert.equal(await locate(sha(content)), undefined, "a cached hash cannot stand in for the receipt");
      await assert.rejects(createReadToolOutputToolEntry(locate).handler({ sha256: sha(content) }, context), /No saved tool output/);
    });
  }
}

for (const kind of ["live", "restored"] as const) {
  test(`${kind} lookup checks the sanitized namespace even without an explicit marker`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "orvlet-receipt-namespace-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const directory = join(root, "bash-sanitized-v1"); await mkdir(directory);
    const path = join(directory, "output.log"); await writeFile(path, content);
    const metadata = { serialization: { truncated: true, originalBytes: Buffer.byteLength(content), returnedBytes: 100,
      budgetStrategy: "artifact", artifactPath: path, reduction: { kind: "text", sha256: sha(content), totalLines: 1000,
        keptLines: 10, criticalLines: 0, omittedCriticalLines: 0, originalTokens: 1000, reducedTokens: 10 } } };
    const runtime = { sessionId: "session", sessionStore: { messages: async () => [{ info: {}, parts: [{ type: "tool", state: { status: "completed", metadata } }] }] } };
    if (kind === "live") toolOutputIndexFor(runtime).register(sha(content), path);
    assert.equal(await createRuntimeToolOutputLocator(runtime as never)(sha(content)), undefined);
  });
}

test("unmarked historical output outside the sanitized namespace retains its existing lookup", async () => {
  const runtime = { sessionId: "session" };
  toolOutputIndexFor(runtime).register(sha(content), "/historical/output.log");
  assert.equal(await createRuntimeToolOutputLocator(runtime as never)(sha(content)), "/historical/output.log");
});
