import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { readToolEntry } from "../src/tool/handlers/read.ts";
import { writeToolEntry } from "../src/tool/handlers/write.ts";
import type { ToolExecutionContext } from "../src/tool/types.ts";

test("Write results distinguish an existing empty file from a missing path", async () => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-write-empty-row-1165-"));
  const fileSystemPort = new NodeFileSystemAdapter();
  const context = {
    fileSystemPort,
    workingDirectory: directory,
    workspaceRoot: directory,
    sessionId: "row-1165-test",
    abortSignal: new AbortController().signal,
    readFileState: new Map(),
  } as unknown as ToolExecutionContext;
  try {
    const existingPath = join(directory, "empty.txt");
    await fileSystemPort.writeTextFile({ path: existingPath, content: "", atomic: true });
    await readToolEntry.handler({ file_path: "empty.txt" }, context);
    const update = await writeToolEntry.handler({ file_path: "empty.txt", content: "filled\n" }, context);
    assert.equal((update as { originalFile: string | null }).originalFile, "");
    assert.equal((update as { type: string }).type, "update");

    const create = await writeToolEntry.handler({ file_path: "new.txt", content: "created\n" }, context);
    assert.equal((create as { originalFile: string | null }).originalFile, null);
    assert.equal((create as { type: string }).type, "create");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
