import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { createRunCodeToolEntry } from "../src/tool/handlers/run-code.ts";
import type { RunProgramOptions } from "../src/tool/run-code/program-runner.ts";
import type { NestedToolCallResult, ToolExecutionContext } from "../src/tool/types.ts";

async function withRunCode(
  status: "completed" | "failed" | "cancelled" | "timed_out",
  runOptions: {
    throws?: boolean;
    unawaited?: boolean;
    delayBeforeWriteMs?: number;
    signal?: AbortSignal;
  } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-row-1165-handler-"));
  const fileSystemPort = new NodeFileSystemAdapter();
  const path = join(directory, "created.txt");
  const mutation = {
    filePath: "created.txt",
    originalFile: null,
    content: "created\n",
    structuredPatch: [],
  };
  const port = {
    tools: [],
    async call(): Promise<NestedToolCallResult> {
      if (runOptions.delayBeforeWriteMs) {
        await new Promise((resolve) => setTimeout(resolve, runOptions.delayBeforeWriteMs));
      }
      await fileSystemPort.writeTextFile({ path, content: "created\n", atomic: true });
      return {
        ok: true,
        toolName: "Write",
        text: "created",
        durationMs: 1,
        sequence: 1,
        fileMutations: [mutation],
      } as NestedToolCallResult;
    },
  };
  const entry = createRunCodeToolEntry({
    run: async (options: RunProgramOptions) => {
      if (runOptions.unawaited) {
        void options.callTool("Write", { file_path: "created.txt" }, options.signal);
        return { status, output: [], droppedChars: 0, calls: [] };
      }
      const nested = await options.callTool("Write", { file_path: "created.txt" }, options.signal);
      if (runOptions.throws) throw new Error("sandbox process exited unexpectedly");
      return {
        status,
        output: [],
        droppedChars: 0,
        ...(status === "failed" || status === "timed_out"
          ? { error: { name: "SandboxError", message: "unhandled exception" } }
          : {}),
        calls: [nested],
      };
    },
  });
  const context = {
    nestedToolCalls: port,
    fileSystemPort,
    workingDirectory: directory,
    workspaceRoot: directory,
    sessionId: "row-1165-test",
    abortSignal: runOptions.signal ?? new AbortController().signal,
  } as unknown as ToolExecutionContext;

  return {
    directory,
    path,
    conditionalRemoveSupported: fileSystemPort.supportsConditionalRemove === true,
    async execute() {
      return entry.handler({ code: "print('run')" }, context);
    },
    async cleanup() {
      await rm(directory, { recursive: true, force: true });
    },
  };
}

function checkpointReasons(result: unknown): string[] {
  if (typeof result !== "object" || result === null) return [];
  const history = (result as { checkpointHistory?: Array<{ reason: string }> }).checkpointHistory;
  return history?.map((entry) => entry.reason) ?? [];
}

test("failed RunCode rolls back nested writes and keeps both checkpoint directions internal", async () => {
  const fixture = await withRunCode("failed");
  try {
    const result = await fixture.execute();
    if (fixture.conditionalRemoveSupported) {
      await assert.rejects(readFile(fixture.path, "utf8"));
      assert.deepEqual(checkpointReasons(result), ["nested_tool_mutations", "automatic_rollback"]);
      assert.match((result as { message: string }).message, /Automatic rollback restored 1 of 1 changed file/u);
    } else {
      assert.equal(await readFile(fixture.path, "utf8"), "created\n");
      assert.deepEqual(checkpointReasons(result), ["nested_tool_mutations"]);
      assert.match((result as { message: string }).message, /preserved because conditional deletion is unavailable/u);
    }
    assert.equal(Object.keys(result as object).includes("checkpointHistory"), false);
  } finally {
    await fixture.cleanup();
  }
});

test("completed RunCode preserves nested writes and records them without rollback", async () => {
  const fixture = await withRunCode("completed");
  try {
    const result = await fixture.execute();
    assert.equal(await readFile(fixture.path, "utf8"), "created\n");
    assert.deepEqual(checkpointReasons(result), ["nested_tool_mutations"]);
  } finally {
    await fixture.cleanup();
  }
});

test("Stop preserves completed nested writes and never starts rollback", async () => {
  const fixture = await withRunCode("cancelled");
  try {
    const result = await fixture.execute();
    assert.equal(await readFile(fixture.path, "utf8"), "created\n");
    assert.deepEqual(checkpointReasons(result), ["nested_tool_mutations"]);
  } finally {
    await fixture.cleanup();
  }
});

test("a sandbox runner exception after nested writes rolls back before returning failure", async () => {
  const fixture = await withRunCode("failed", { throws: true });
  try {
    const result = await fixture.execute();
    if (fixture.conditionalRemoveSupported) {
      await assert.rejects(readFile(fixture.path, "utf8"));
      assert.deepEqual(checkpointReasons(result), ["nested_tool_mutations", "automatic_rollback"]);
    } else {
      assert.equal(await readFile(fixture.path, "utf8"), "created\n");
      assert.deepEqual(checkpointReasons(result), ["nested_tool_mutations"]);
      assert.match((result as { message: string }).message, /preserved because conditional deletion is unavailable/u);
    }
    assert.match((result as { message: string }).message, /sandbox process exited unexpectedly/u);
  } finally {
    await fixture.cleanup();
  }
});

test("timeout drains an already-started nested write before rollback", async () => {
  const fixture = await withRunCode("timed_out", { unawaited: true, delayBeforeWriteMs: 10 });
  try {
    const result = await fixture.execute();
    if (fixture.conditionalRemoveSupported) {
      await assert.rejects(readFile(fixture.path, "utf8"));
      assert.deepEqual(checkpointReasons(result), ["nested_tool_mutations", "automatic_rollback"]);
    } else {
      assert.equal(await readFile(fixture.path, "utf8"), "created\n");
      assert.deepEqual(checkpointReasons(result), ["nested_tool_mutations"]);
      assert.match((result as { message: string }).message, /preserved because conditional deletion is unavailable/u);
    }
  } finally {
    await fixture.cleanup();
  }
});

test("completion drains an already-started nested write before checkpointing", async () => {
  const fixture = await withRunCode("completed", { unawaited: true, delayBeforeWriteMs: 10 });
  try {
    const result = await fixture.execute();
    assert.equal(await readFile(fixture.path, "utf8"), "created\n");
    assert.deepEqual(checkpointReasons(result), ["nested_tool_mutations"]);
  } finally {
    await fixture.cleanup();
  }
});
