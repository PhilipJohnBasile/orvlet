// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/bash-session-env.row1900.test.ts
// Row 1900 (specs/shell-environment-policy.md): shell commands the agent runs receive
// ORVLET_SESSION_ID with the current task's (session's) id. The real Bash handler runs real
// /bin/sh commands through a port that builds the child environment with the real
// buildExecutionEnv, so the value a script would see is what is asserted.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { BashOutputSchema, type ExecutionRequest } from "@orvlet/contracts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.js";
import { buildExecutionEnv } from "../../adapters/src/exec/execution-command.js";
import { bashToolEntry } from "../src/tool/handlers/bash.js";
import type { ToolExecutionContext } from "../src/tool/types.js";

const exec = promisify(execFile);
const SESSION_ID = "sess_row1900";

async function fixture(
  run: (context: ToolExecutionContext, requests: ExecutionRequest[]) => Promise<void>,
  options: { processEnv?: NodeJS.ProcessEnv } = {},
): Promise<void> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-row1900-")));
  const requests: ExecutionRequest[] = [];
  const port = {
    runBashWithBackgroundLifecycle: async (request: ExecutionRequest) => ({ kind: "foreground" as const, result: await port.run(request) }),
    run: async (request: ExecutionRequest) => {
      requests.push(request);
      const startedAt = new Date();
      let stdout = "", stderr = "", exitCode = 0;
      try {
        const env = buildExecutionEnv(request.env, { processEnv: options.processEnv ?? process.env });
        if (request.command.mode === "shell") ({ stdout, stderr } = await exec("/bin/sh", ["-c", request.command.command], { cwd: request.cwd ?? root, env }));
        else ({ stdout, stderr } = await exec(request.command.file, request.command.args, { cwd: request.cwd ?? root, env }));
      } catch (error) {
        const value = error as { stdout?: string; stderr?: string; code?: number };
        stdout = value.stdout ?? ""; stderr = value.stderr ?? ""; exitCode = typeof value.code === "number" ? value.code : 1;
      }
      return { status: exitCode === 0 ? "completed" : "failed", exitCode, stdout: { text: stdout, bytes: Buffer.byteLength(stdout), truncated: false }, stderr: { text: stderr, bytes: Buffer.byteLength(stderr), truncated: false }, startedAt, completedAt: new Date(), durationMs: Date.now() - startedAt.getTime(), timedOut: false, cancelled: false };
    },
  };
  const context = {
    toolCallId: "row1900-fixture",
    traceId: "trace",
    sessionId: SESSION_ID,
    workingDirectory: root,
    workspaceRoot: root,
    fileSystemPort: new NodeFileSystemAdapter(),
    executionPort: port,
    readFileState: new Map(),
    abortSignal: new AbortController().signal,
    isPeerToolDenied: async () => false,
  } as unknown as ToolExecutionContext;
  try {
    await run(context, requests);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function sessionEnvOf(requests: ExecutionRequest[]): (string | undefined)[] {
  return requests.map((request) => request.env?.set?.ORVLET_SESSION_ID);
}

test("a foreground command sees ORVLET_SESSION_ID with this task's id", async () => {
  await fixture(async (context, requests) => {
    const output = BashOutputSchema.parse(await bashToolEntry.handler({ command: 'printf %s "$ORVLET_SESSION_ID"' }, context));
    assert.equal(output.stdout, SESSION_ID);
    assert.ok(sessionEnvOf(requests).includes(SESSION_ID), JSON.stringify(sessionEnvOf(requests)));
  });
});

test("an inherited ORVLET_SESSION_ID cannot spoof another task's id", async () => {
  await fixture(
    async (context) => {
      const output = BashOutputSchema.parse(await bashToolEntry.handler({ command: 'printf %s "$ORVLET_SESSION_ID"' }, context));
      assert.equal(output.stdout, SESSION_ID);
    },
    { processEnv: { ...process.env, ORVLET_SESSION_ID: "sess_someone_else" } },
  );
});

test("a background command's request carries the session id too", async () => {
  await fixture(async (context, requests) => {
    await bashToolEntry.handler({ command: "printf done", run_in_background: true }, context);
    assert.ok(requests.length > 0);
    assert.ok(sessionEnvOf(requests).includes(SESSION_ID), JSON.stringify(sessionEnvOf(requests)));
  });
});
