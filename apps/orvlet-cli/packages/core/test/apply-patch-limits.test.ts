// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/apply-patch-limits.test.ts
// ApplyPatch limits (specs/patch-and-structural-edit-tools.md, "Limits"): the patch text, the number
// of files and hunks are capped with a clear error before anything is read, and matching a hunk
// against a large file is bounded instead of quadratic.
import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { applyHunks } from "../src/tool/apply-patch/apply.ts";
import { applyPatchToolEntry } from "../src/tool/handlers/apply-patch.ts";
import type { ReadFileStateMap, ToolExecutionContext, ToolHandlerFailure } from "../src/tool/types.ts";

const patch = (...lines: string[]) => ["*** Begin Patch", ...lines, "*** End Patch"].join("\n");

function context(root: string): ToolExecutionContext {
  const readFileState: ReadFileStateMap = new Map();
  return {
    toolCallId: "call",
    traceId: "trace" as never,
    abortSignal: new AbortController().signal,
    fileSystemPort: new NodeFileSystemAdapter(),
    readFileState,
    workingDirectory: root,
    workspaceRoot: root,
    sessionId: "session" as never,
  };
}

function isFailure(value: unknown): value is ToolHandlerFailure {
  return typeof value === "object" && value !== null && (value as { result?: unknown }).result === false;
}

async function withRoot(body: (root: string) => Promise<void>): Promise<void> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-apply-patch-limits-")));
  try {
    await body(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function validate(text: string) {
  return applyPatchToolEntry.validateInput?.({ patch_text: text }, {} as never);
}

test("a patch larger than 2 MiB is refused before anything is written", async () => {
  await withRoot(async (root) => {
    const big = patch("*** Add File: big.txt", ...Array.from({ length: 70_000 }, () => `+${"x".repeat(40)}`));
    assert.ok(Buffer.byteLength(big) > 2 * 1024 * 1024);
    const early = validate(big);
    assert.ok(early && isFailure(early), "validateInput refuses it before hooks and permissions");
    assert.match(early.message, /too large/u);
    assert.match(early.message, /2 MiB/u);
    const output = await applyPatchToolEntry.handler({ patch_text: big }, context(root));
    assert.ok(isFailure(output));
    assert.match(output.message, /too large/u);
    await assert.rejects(readFile(join(root, "big.txt")));
  });
});

test("too many files or hunks are refused with a clear error", async () => {
  await withRoot(async (root) => {
    const files = patch(...Array.from({ length: 201 }, (_, index) => [`*** Add File: f${index}.txt`, "+x"]).flat());
    const tooManyFiles = validate(files);
    assert.ok(tooManyFiles && isFailure(tooManyFiles));
    assert.match(tooManyFiles.message, /201 files/u);
    assert.match(tooManyFiles.message, /at most 200/u);
    const handled = await applyPatchToolEntry.handler({ patch_text: files }, context(root));
    assert.ok(isFailure(handled));
    await assert.rejects(readFile(join(root, "f0.txt")));

    const hunks = patch("*** Update File: a.txt", ...Array.from({ length: 2_001 }, (_, index) => [`@@`, `-l${index}`, `+m${index}`]).flat());
    const tooManyHunks = validate(hunks);
    assert.ok(tooManyHunks && isFailure(tooManyHunks));
    assert.match(tooManyHunks.message, /2001 hunks/u);

    // A normal patch passes the early check.
    assert.deepEqual(validate(patch("*** Add File: ok.txt", "+ok")), { result: true });
  });
});

test("matching a hunk against a large repetitive file is bounded and fails clearly", { timeout: 20_000 }, () => {
  const content = `${Array.from({ length: 200_000 }, () => "x").join("\n")}\n`;
  const hunk = {
    anchors: [],
    endOfFile: false,
    lines: [...Array.from({ length: 2_000 }, () => ({ kind: "context" as const, text: "x" })), { kind: "remove" as const, text: "y" }],
  };
  const started = Date.now();
  const result = applyHunks(content, [hunk], "big.txt");
  const elapsed = Date.now() - started;
  assert.equal(result.ok, false);
  assert.ok(elapsed < 5_000, `bounded: took ${elapsed} ms`);
  assert.match((result as { message: string }).message, /big\.txt/u);
});

test("an ordinary hunk in a large file still applies", async () => {
  await withRoot(async (root) => {
    const lines = Array.from({ length: 100_000 }, (_, index) => `line ${index}`);
    await writeFile(join(root, "large.txt"), `${lines.join("\n")}\n`);
    const output = await applyPatchToolEntry.handler(
      { patch_text: patch("*** Update File: large.txt", "@@", " line 99997", "-line 99998", "+changed", " line 99999") },
      context(root),
    );
    assert.equal(isFailure(output), false, JSON.stringify(output).slice(0, 400));
    assert.match(await readFile(join(root, "large.txt"), "utf8"), /line 99997\nchanged\nline 99999\n$/u);
  });
});
