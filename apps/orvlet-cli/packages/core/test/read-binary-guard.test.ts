// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/read-binary-guard.test.ts
// Binary guards (specs/document-reading.md "Other binary files"): a file no document reader
// recognizes and whose bytes are not text is refused plainly by Read (recoverable
// read_file_binary, nothing in the read-file state), Edit (BINARY_FILE failure) and Write
// (write_file_binary), each leaving the file unchanged. Runs against the real node adapter,
// so the content detection in the adapter is covered end to end.
import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { EditErrorCode } from "@orvlet/contracts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { readToolEntry } from "../src/tool/handlers/read.ts";
import { editToolEntry } from "../src/tool/handlers/edit.ts";
import { writeToolEntry } from "../src/tool/handlers/write.ts";
import type { ReadFileStateMap, ToolExecutionContext, ToolHandlerFailure } from "../src/tool/types.ts";

// PNG magic plus NUL-laden payload under a name no document reader claims.
const BINARY_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x01, 0x02, 0x03, 0xff, 0xfe, 0x00, 0x10,
]);

async function project(): Promise<{ root: string; blob: string; cleanup: () => Promise<void> }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-binary-guard-")));
  const blob = join(root, "blob.dat");
  await writeFile(blob, BINARY_BYTES);
  return { root, blob, cleanup: () => rm(root, { recursive: true, force: true }) };
}

function context(root: string, readFileState: ReadFileStateMap): ToolExecutionContext {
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

test("Read refuses a binary file plainly and keeps it out of the read-file state", async () => {
  const { root, blob, cleanup } = await project();
  try {
    const readFileState: ReadFileStateMap = new Map();
    const ctx = context(root, readFileState);
    await assert.rejects(
      Promise.resolve().then(() => readToolEntry.handler({ file_path: blob }, ctx)),
      (error: unknown) => {
        const failure = error as { message?: string; recoverable?: boolean; context?: { code?: string } };
        assert.equal(failure.context?.code, "read_file_binary");
        assert.equal(failure.recoverable, true);
        assert.match(failure.message ?? "", /binary file/u);
        return true;
      },
    );
    assert.equal(readFileState.size, 0);
  } finally {
    await cleanup();
  }
});

test("Edit refuses a binary file with BINARY_FILE and leaves it unchanged", async () => {
  const { root, blob, cleanup } = await project();
  try {
    const ctx = context(root, new Map());
    const refused = (await editToolEntry.handler(
      { file_path: blob, old_string: "IHDR", new_string: "XXXX" },
      ctx,
    )) as ToolHandlerFailure;
    assert.equal(refused.result, false);
    assert.equal(refused.errorCode, EditErrorCode.BINARY_FILE);
    assert.match(refused.message, /binary/iu);
    assert.deepEqual(await readFile(blob), BINARY_BYTES);
  } finally {
    await cleanup();
  }
});

test("Write refuses to replace a binary file with text and leaves it unchanged", async () => {
  const { root, blob, cleanup } = await project();
  try {
    const ctx = context(root, new Map());
    await assert.rejects(
      Promise.resolve().then(() => writeToolEntry.handler({ file_path: blob, content: "plain text\n" }, ctx)),
      (error: unknown) => {
        const failure = error as { message?: string; recoverable?: boolean; context?: { code?: string } };
        assert.equal(failure.context?.code, "write_file_binary");
        assert.equal(failure.recoverable, true);
        assert.match(failure.message ?? "", /binary file/u);
        return true;
      },
    );
    assert.deepEqual(await readFile(blob), BINARY_BYTES);
  } finally {
    await cleanup();
  }
});
