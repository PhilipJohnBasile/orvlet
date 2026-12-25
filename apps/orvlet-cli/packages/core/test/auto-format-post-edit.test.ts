// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/auto-format-post-edit.test.ts
import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type {
  ExecutionPort,
  ExecutionRequest,
  ExecutionResult,
  FormatterCommand,
  FormatterPort,
} from "@orvlet/contracts";
import type { CommandSandboxState } from "@orvlet/shared/command-sandbox";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { withAutoFormatAfterEdit } from "../src/tool/handlers/auto-format-post-edit.ts";
import { editToolEntry } from "../src/tool/handlers/edit.ts";
import { readToolEntry } from "../src/tool/handlers/read.ts";
import type { ReadFileStateMap, ToolExecutionContext } from "../src/tool/types.ts";

function result(overrides: Partial<ExecutionResult> = {}): ExecutionResult {
  const now = new Date();
  return {
    status: "completed",
    exitCode: 0,
    stdout: { text: "", bytes: 0, truncated: false },
    stderr: { text: "", bytes: 0, truncated: false },
    durationMs: 1,
    timedOut: false,
    cancelled: false,
    startedAt: now,
    completedAt: now,
    ...overrides,
  };
}

interface Harness {
  root: string;
  file: string;
  requests: ExecutionRequest[];
  context: ToolExecutionContext;
  cleanup(): Promise<void>;
}

async function harness(options: {
  run: (request: ExecutionRequest) => Promise<ExecutionResult>;
  sandbox?: CommandSandboxState;
}): Promise<Harness> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-autoformat-")));
  const file = join(root, "a.ts");
  await writeFile(file, "const a=1\n");
  const requests: ExecutionRequest[] = [];
  const executionPort: ExecutionPort = {
    run: async (request) => {
      requests.push(request);
      return options.run(request);
    },
    ...(options.sandbox ? { resolveCommandSandbox: async () => options.sandbox! } : {}),
  };
  const readFileState: ReadFileStateMap = new Map();
  const context: ToolExecutionContext = {
    toolCallId: "call",
    traceId: "trace" as never,
    abortSignal: new AbortController().signal,
    executionPort,
    fileSystemPort: new NodeFileSystemAdapter(),
    readFileState,
    workingDirectory: root,
    workspaceRoot: root,
    sessionId: "session" as never,
  };
  return { root, file, requests, context, cleanup: () => rm(root, { recursive: true, force: true }) };
}

function port(enabled: boolean, command?: FormatterCommand): FormatterPort {
  return {
    autoFormatEnabled: async () => enabled,
    resolveFormatter: async () => command,
  };
}

const PRETTIER = (file: string, root: string): FormatterCommand => ({
  formatter: "Prettier",
  file: "/fake/prettier",
  args: ["--write", file],
  cwd: root,
});

function modelText(entry: typeof editToolEntry, output: unknown): string {
  const content = entry.formatModelContent!(output);
  return typeof content === "string" ? content : JSON.stringify(content);
}

test("formats after Edit, updates the read-file state, and a following Edit is not stale", async () => {
  const h = await harness({
    run: async (request) => {
      const target = request.command.mode === "argv" ? request.command.args!.at(-1)! : "";
      const text = await readFile(target, "utf8");
      await writeFile(target, text.replaceAll("=", " = ").replaceAll("  ", " "));
      return result();
    },
  });
  try {
    const edit = withAutoFormatAfterEdit(editToolEntry, port(true, PRETTIER(h.file, h.root)));
    await readToolEntry.handler({ file_path: h.file }, h.context);
    const output = await edit.handler({ file_path: h.file, old_string: "a=1", new_string: "b=2" }, h.context);
    assert.equal(await readFile(h.file, "utf8"), "const b = 2\n");
    assert.match(modelText(edit, output), /Formatted with Prettier\. The file changed; read it before editing/u);
    assert.equal(h.requests[0]!.command.mode, "argv");
    assert.equal(h.requests[0]!.timeoutMs, 10_000);
    // No Read in between: the formatted content is the known state, so this edit is accepted.
    const second = (await edit.handler(
      { file_path: h.file, old_string: "b = 2", new_string: "c = 3" },
      h.context,
    )) as Record<string, unknown>;
    assert.notEqual(second.result, false, JSON.stringify(second));
    assert.equal(await readFile(h.file, "utf8"), "const c = 3\n");
  } finally {
    await h.cleanup();
  }
});

test("reports nothing to change, failures and timeouts; nothing when off or undetected", async () => {
  const unchanged = await harness({ run: async () => result() });
  try {
    await readToolEntry.handler({ file_path: unchanged.file }, unchanged.context);
    const edit = withAutoFormatAfterEdit(editToolEntry, port(true, PRETTIER(unchanged.file, unchanged.root)));
    const output = await edit.handler({ file_path: unchanged.file, old_string: "a=1", new_string: "a=2" }, unchanged.context);
    assert.match(modelText(edit, output), /Prettier found nothing to change\.$/u);
  } finally {
    await unchanged.cleanup();
  }

  const failing = await harness({
    run: async () => result({ status: "failed", exitCode: 2, stderr: { text: "SyntaxError: Unexpected token (1:7)\nmore", bytes: 10, truncated: false } }),
  });
  try {
    await readToolEntry.handler({ file_path: failing.file }, failing.context);
    const edit = withAutoFormatAfterEdit(editToolEntry, port(true, PRETTIER(failing.file, failing.root)));
    const output = await edit.handler({ file_path: failing.file, old_string: "a=1", new_string: "a=(" }, failing.context);
    assert.match(
      modelText(edit, output),
      /Prettier did not format the file \(SyntaxError: Unexpected token \(1:7\)\)\. The edit itself was saved\./u,
    );
  } finally {
    await failing.cleanup();
  }

  const slow = await harness({ run: async () => result({ status: "timed_out", timedOut: true }) });
  try {
    await readToolEntry.handler({ file_path: slow.file }, slow.context);
    const edit = withAutoFormatAfterEdit(editToolEntry, port(true, PRETTIER(slow.file, slow.root)));
    const output = await edit.handler({ file_path: slow.file, old_string: "a=1", new_string: "a=2" }, slow.context);
    assert.match(modelText(edit, output), /timed out after 10 seconds/u);
  } finally {
    await slow.cleanup();
  }

  for (const formatter of [port(false, { formatter: "Prettier", file: "/x", args: [], cwd: "/" }), port(true)]) {
    const h = await harness({ run: async () => result() });
    try {
      await readToolEntry.handler({ file_path: h.file }, h.context);
      const edit = withAutoFormatAfterEdit(editToolEntry, formatter);
      const output = await edit.handler({ file_path: h.file, old_string: "a=1", new_string: "a=2" }, h.context);
      assert.equal(h.requests.length, 0);
      assert.doesNotMatch(modelText(edit, output), /Prettier/u);
    } finally {
      await h.cleanup();
    }
  }
});

test("the formatter runs inside the enforced command sandbox", async () => {
  const h = await harness({
    run: async () => result(),
    sandbox: {
      policy: { mode: "workspace-write", network: "off", autoApprove: false },
      source: "project",
      enforcement: "seatbelt",
      enforced: true,
    } as CommandSandboxState,
  });
  try {
    await readToolEntry.handler({ file_path: h.file }, h.context);
    const edit = withAutoFormatAfterEdit(editToolEntry, port(true, PRETTIER(h.file, h.root)));
    await edit.handler({ file_path: h.file, old_string: "a=1", new_string: "a=2" }, h.context);
    assert.deepEqual(h.requests[0]!.sandbox?.enforcement, {
      mode: "workspace-write",
      network: "off",
      workspaceRoot: h.root,
    });
  } finally {
    await h.cleanup();
  }
});
