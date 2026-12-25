import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FileSystemPort } from "@orvlet/contracts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import {
  nestedRunCodeFileMutations,
  rollbackRunCodeFileMutations,
  type RunCodeFileMutation,
} from "../src/tool/executor/run-code-auto-rollback-row-1165.ts";
import type { NestedToolCallResult } from "../src/tool/types.ts";
import { createStructuredPatch } from "../src/tool/diff.ts";


function mutation(filePath: string, originalFile: string | null, content: string | null): RunCodeFileMutation {
  return {
    filePath,
    originalFile,
    content,
    structuredPatch: createStructuredPatch({
      filePath,
      oldContent: originalFile ?? "",
      newContent: content ?? "",
    }),
  };
}

function call(sequence: number, ...fileMutations: RunCodeFileMutation[]): NestedToolCallResult {
  return {
    ok: true,
    toolName: "Write",
    text: "written",
    durationMs: 1,
    sequence,
    fileMutations,
  } as NestedToolCallResult;
}

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-row-1165-"));
  const fileSystemPort = new NodeFileSystemAdapter();
  return {
    directory,
    fileSystemPort,
    async cleanup() {
      await rm(directory, { recursive: true, force: true });
    },
  };
}

test("captures only checkpoint-shaped nested file mutation results", () => {
  assert.deepEqual(nestedRunCodeFileMutations({
    filePath: "src/a.ts",
    originalFile: "before\n",
    content: "after\n",
    structuredPatch: mutation("src/a.ts", "before\n", "after\n").structuredPatch,
  }), [mutation("src/a.ts", "before\n", "after\n")]);
  assert.deepEqual(nestedRunCodeFileMutations({
    checkpointFiles: [
      { filePath: "src/a.ts", originalFile: "before\n", content: "after\n", structuredPatch: [] },
      { filePath: "src/new.ts", originalFile: null, content: "created\n", structuredPatch: [] },
    ],
  }).map(({ filePath, originalFile, content }) => ({ filePath, originalFile, content })), [
    { filePath: "src/a.ts", originalFile: "before\n", content: "after\n" },
    { filePath: "src/new.ts", originalFile: null, content: "created\n" },
  ]);
  assert.deepEqual(nestedRunCodeFileMutations({ checkpointFiles: [{ filePath: "../outside", originalFile: null }] }), []);
  assert.deepEqual(nestedRunCodeFileMutations({ filePath: "x", originalFile: null, content: "no patch" }), []);
});

test("rolls back repeated nested edits to the pre-RunCode contents and records both sides", async () => {
  const f = await fixture();
  try {
    const path = join(f.directory, "a.txt");
    await writeFile(path, "before\n");
    await f.fileSystemPort.writeTextFile({ path, content: "middle\n", atomic: true });
    await f.fileSystemPort.writeTextFile({ path, content: "after\n", atomic: true });

    const result = await rollbackRunCodeFileMutations({
      calls: [
        call(2, mutation("a.txt", "middle\n", "after\n")),
        call(1, mutation("a.txt", "before\n", "middle\n")),
      ],
      fileSystemPort: f.fileSystemPort,
      workingDirectory: f.directory,
      workspaceRoot: f.directory,
    });

    assert.equal(await readFile(path, "utf8"), "before\n");
    assert.equal(result.restoredFileCount, 1);
    assert.equal(result.skippedFileCount, 0);
    assert.deepEqual(result.checkpointHistory.map((entry) => entry.reason), ["nested_tool_mutations", "automatic_rollback"]);
    assert.deepEqual(result.checkpointHistory[0]?.checkpointFiles.map(({ originalFile, content }) => [originalFile, content]), [["before\n", "after\n"]]);
    assert.deepEqual(result.checkpointHistory[1]?.checkpointFiles.map(({ originalFile, content }) => [originalFile, content]), [["after\n", "before\n"]]);
  } finally {
    await f.cleanup();
  }
});

test("preserves an external edit made after the nested write", async () => {
  const f = await fixture();
  try {
    const path = join(f.directory, "a.txt");
    await writeFile(path, "external\n");
    const result = await rollbackRunCodeFileMutations({
      calls: [call(1, mutation("a.txt", "before\n", "after\n"))],
      fileSystemPort: f.fileSystemPort,
      workingDirectory: f.directory,
      workspaceRoot: f.directory,
    });

    assert.equal(await readFile(path, "utf8"), "external\n");
    assert.equal(result.restoredFileCount, 0);
    assert.equal(result.skippedFileCount, 1);
    assert.deepEqual(result.checkpointHistory.map((entry) => entry.reason), ["nested_tool_mutations"]);
  } finally {
    await f.cleanup();
  }
});

test("removes files created by a failed RunCode call", async () => {
  const f = await fixture();
  try {
    const path = join(f.directory, "created.txt");
    await writeFile(path, "created\n");
    const result = await rollbackRunCodeFileMutations({
      calls: [call(1, mutation("created.txt", null, "created\n"))],
      fileSystemPort: f.fileSystemPort,
      workingDirectory: f.directory,
      workspaceRoot: f.directory,
    });

    if (f.fileSystemPort.supportsConditionalRemove === true) {
      await assert.rejects(readFile(path, "utf8"));
      assert.equal(result.restoredFileCount, 1);
      assert.deepEqual(result.checkpointHistory.map((entry) => entry.reason), ["nested_tool_mutations", "automatic_rollback"]);
    } else {
      assert.equal(await readFile(path, "utf8"), "created\n");
      assert.equal(result.restoredFileCount, 0);
      assert.equal(result.skippedFileCount, 1);
      assert.match(result.summary, /preserved because conditional deletion is unavailable/);
      assert.deepEqual(result.checkpointHistory.map((entry) => entry.reason), ["nested_tool_mutations"]);
    }
  } finally {
    await f.cleanup();
  }
});

test("restores a nested deletion with exclusive creation", async () => {
  const f = await fixture();
  try {
    const path = join(f.directory, "deleted.txt");
    const result = await rollbackRunCodeFileMutations({
      calls: [call(1, mutation("deleted.txt", "before\n", null))],
      fileSystemPort: f.fileSystemPort,
      workingDirectory: f.directory,
      workspaceRoot: f.directory,
    });

    if (f.fileSystemPort.supportsConditionalRemove === true) {
      assert.equal(await readFile(path, "utf8"), "before\n");
      assert.equal(result.restoredFileCount, 1);
      assert.deepEqual(result.checkpointHistory.map((entry) => entry.reason), ["nested_tool_mutations", "automatic_rollback"]);
    } else {
      await assert.rejects(readFile(path, "utf8"));
      assert.equal(result.restoredFileCount, 0);
      assert.equal(result.skippedFileCount, 1);
      assert.match(result.summary, /preserved because conditional deletion is unavailable/);
      assert.deepEqual(result.checkpointHistory.map((entry) => entry.reason), ["nested_tool_mutations"]);
    }
  } finally {
    await f.cleanup();
  }
});

test("fails closed when a filesystem cannot conditionally delete during rollback", async () => {
  const f = await fixture();
  try {
    const createdPath = join(f.directory, "created.txt");
    const deletedPath = join(f.directory, "deleted.txt");
    await writeFile(createdPath, "created by nested tool\n");
    const noConditionalRemovePort = new Proxy(f.fileSystemPort, {
      get(target, property, receiver) {
        if (property === "supportsConditionalRemove") return false;
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as FileSystemPort;
    const result = await rollbackRunCodeFileMutations({
      calls: [
        call(
          1,
          mutation("created.txt", null, "created by nested tool\n"),
          mutation("deleted.txt", "before deletion\n", null),
        ),
      ],
      fileSystemPort: noConditionalRemovePort,
      workingDirectory: f.directory,
      workspaceRoot: f.directory,
    });

    assert.equal(await readFile(createdPath, "utf8"), "created by nested tool\n");
    await assert.rejects(readFile(deletedPath, "utf8"));
    assert.equal(result.restoredFileCount, 0);
    assert.equal(result.skippedFileCount, 2);
    assert.match(result.summary, /2 files were preserved because conditional deletion is unavailable/);
    assert.deepEqual(result.checkpointHistory.map((entry) => entry.reason), ["nested_tool_mutations"]);
  } finally {
    await f.cleanup();
  }
});

test("does not collapse a path whose nested file change chain is inconsistent", async () => {
  const f = await fixture();
  try {
    const path = join(f.directory, "a.txt");
    await writeFile(path, "after\n");
    const result = await rollbackRunCodeFileMutations({
      calls: [
        call(1, mutation("a.txt", "before\n", "middle\n")),
        call(2, mutation("a.txt", "external\n", "after\n")),
      ],
      fileSystemPort: f.fileSystemPort,
      workingDirectory: f.directory,
      workspaceRoot: f.directory,
    });

    assert.equal(await readFile(path, "utf8"), "after\n");
    assert.equal(result.restoredFileCount, 0);
    assert.equal(result.skippedFileCount, 1);
    assert.equal(result.checkpointHistory.length, 0);
  } finally {
    await f.cleanup();
  }
});

test("compensates a rollback write failure and retains the failed-state checkpoint", async () => {
  const f = await fixture();
  try {
    const firstPath = join(f.directory, "a.txt");
    const secondPath = join(f.directory, "b.txt");
    await writeFile(firstPath, "after-a\n");
    await writeFile(secondPath, "after-b\n");
    let failed = false;
    const failingPort = new Proxy(f.fileSystemPort, {
      get(target, property, receiver) {
        if (property === "writeTextFile") {
          return async (...args: Parameters<FileSystemPort["writeTextFile"]>) => {
            if (!failed && args[0].content === "before-b\n") {
              failed = true;
              throw new Error("disk full");
            }
            return target.writeTextFile(...args);
          };
        }
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as FileSystemPort;
    const result = await rollbackRunCodeFileMutations({
      calls: [call(1, mutation("a.txt", "before-a\n", "after-a\n"), mutation("b.txt", "before-b\n", "after-b\n"))],
      fileSystemPort: failingPort,
      workingDirectory: f.directory,
      workspaceRoot: f.directory,
    });

    assert.equal(await readFile(firstPath, "utf8"), "after-a\n");
    assert.equal(await readFile(secondPath, "utf8"), "after-b\n");
    assert.equal(result.restoredFileCount, 0);
    assert.equal(result.failedFileCount, 1);
    assert.deepEqual(result.checkpointHistory.map((entry) => entry.reason), ["nested_tool_mutations"]);
  } finally {
    await f.cleanup();
  }
});
