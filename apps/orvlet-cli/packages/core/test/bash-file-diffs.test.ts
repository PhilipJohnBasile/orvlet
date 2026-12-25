import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, realpath, readFile, writeFile, rm, symlink, link } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BashOutputSchema, type ExecutionPort } from "@orvlet/contracts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.js";
import { bashToolEntry } from "../src/tool/handlers/bash.js";
import { readToolEntry } from "../src/tool/handlers/read.js";
import { beginBashFileObservations } from "../src/tool/handlers/bash-file-diffs.js";
import { createBashResultDisplay } from "../src/tool/executor/bash-result-display.js";
import { createNestedToolCallPort } from "../src/tool/executor/nested-tool-calls.js";
import { isProgramCallableTool } from "../src/tool/run-code/program-tools.js";
import { bashOutputDisplaySchema } from "@orvlet/shared";
import type { ToolExecutionContext } from "../src/tool/types.js";
const exec = promisify(execFile);
async function fixture(run: (root: string, context: ToolExecutionContext, reads: string[]) => Promise<void>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-shell-diffs-"))), reads: string[] = [];
  const port: ExecutionPort = { run: async (request) => {
    assert.equal(request.command.mode, "shell"); const startedAt = new Date();
    const command = request.command.mode === "shell" ? request.command.command : "";
    let stdout = "", stderr = "", exitCode = 0;
    try { ({ stdout, stderr } = await exec("/bin/sh", ["-c", command], { cwd: root })); }
    catch (error) { const value = error as { stdout: string; stderr: string; code: number }; stdout = value.stdout; stderr = value.stderr; exitCode = value.code; }
    return { status: exitCode === 0 ? "completed" : "failed", exitCode, stdout: { text: stdout, bytes: Buffer.byteLength(stdout), truncated: false }, stderr: { text: stderr, bytes: Buffer.byteLength(stderr), truncated: false }, startedAt, completedAt: new Date(), durationMs: Date.now() - startedAt.getTime(), timedOut: false, cancelled: false };
  } };
  const context = { toolCallId: "shell-fixture", traceId: "trace-fixture", sessionId: "session-fixture", workingDirectory: root, workspaceRoot: root, fileSystemPort: new NodeFileSystemAdapter(), executionPort: port, readFileState: new Map(), abortSignal: new AbortController().signal } as unknown as ToolExecutionContext;
  context.nestedToolCalls = { tools: [{ name: "Read", inputSchema: {} }], call: async (name, input) => {
    assert.equal(name, "Read"); reads.push((input as { file_path: string }).file_path);
    await readToolEntry.handler(input, context); return { ok: true, toolName: name, text: "Read fixture", durationMs: 0 };
  } };
  try { await run(root, context, reads); } finally { await rm(root, { recursive: true, force: true }); }
}
test("real Bash uses the actual dirty before-state and only selected fresh approved Read snapshots", async () => fixture(async (root, context, reads) => {
  await writeFile(join(root, "selected.txt"), "dirty user version\n"); await writeFile(join(root, "unselected.txt"), "private unrelated content\n");
  const output = BashOutputSchema.parse(await bashToolEntry.handler({ command: "printf 'shell replacement\\n' > selected.txt; printf 'other edit\\n' > unselected.txt", diff_paths: ["selected.txt"] }, context));
  assert.equal(output.fileObservations?.files[0]?.status, "changed");
  assert.match(output.fileObservations!.files[0]!.patch!, /-dirty user version/); assert.match(output.fileObservations!.files[0]!.patch!, /\+shell replacement/);
  assert.deepEqual(reads, [join(root, "selected.txt"), join(root, "selected.txt")]);
  assert.equal(output.fileObservations!.attribution, "observed_interval");
  const display = bashOutputDisplaySchema.parse(createBashResultDisplay(output)); assert.deepEqual(display.fileObservations, output.fileObservations);
  const again = BashOutputSchema.parse(await bashToolEntry.handler({ command: "printf 'second replacement\\n' > selected.txt", diff_paths: ["selected.txt"] }, context));
  assert.match(again.fileObservations!.files[0]!.patch!, /-shell replacement/); assert.equal(reads.length, 4);
}));
test("unavailable and denied Read never read snapshot bytes and do not prevent the approved shell", async () => fixture(async (root, context, reads) => {
  await writeFile(join(root, "selected.txt"), "before\n"); context.nestedToolCalls = undefined;
  const missing = BashOutputSchema.parse(await bashToolEntry.handler({ command: "printf 'after\\n' > selected.txt", diff_paths: ["selected.txt"] }, context));
  assert.equal(missing.fileObservations!.files[0]!.status, "unavailable"); assert.deepEqual(reads, []);
  context.nestedToolCalls = { tools: [{ name: "Read", inputSchema: {} }], call: async () => ({ ok: false, toolName: "Read", text: "denied", durationMs: 0 }) };
  const denied = BashOutputSchema.parse(await bashToolEntry.handler({ command: "printf 'allowed shell\\n' > selected.txt", diff_paths: ["selected.txt"] }, context));
  assert.equal(denied.fileObservations!.files[0]!.status, "unavailable"); assert.equal(context.readFileState!.size, 0); assert.equal(await readFile(join(root, "selected.txt"), "utf8"), "allowed shell\n");
}));
test("outside, secret, symlink, hardlink, oversized and incomplete files are never captured", async () => fixture(async (root, context, reads) => {
  await writeFile(join(root, "real"), "data"); await symlink(join(root, "real"), join(root, "symbolic")); await link(join(root, "real"), join(root, "hard"));
  await writeFile(join(root, ".env"), "SECRET=never-read"); await writeFile(join(root, "large"), "x".repeat(32769));
  const output = BashOutputSchema.parse(await bashToolEntry.handler({ command: "true", diff_paths: ["../outside", ".env", "symbolic", "hard", "large"] }, context));
  assert.ok(output.fileObservations!.files.every((file) => file.status === "unavailable")); assert.deepEqual(reads, []);
}));
test("failed, interrupted and overlapping shell intervals do not claim diffs", async () => fixture(async (root, context) => {
  await writeFile(join(root, "selected"), "before");
  const failed = BashOutputSchema.parse(await bashToolEntry.handler({ command: "printf after > selected; exit 1", diff_paths: ["selected"] }, context));
  assert.equal(failed.fileObservations!.files[0]!.status, "unavailable");
  const first = await beginBashFileObservations({ command: "true", diff_paths: ["selected"] }, context);
  const other = await beginBashFileObservations({ command: "true" }, context);
  other.close(); assert.equal((await first.finish(true))!.files[0]!.status, "unavailable");
  const cancelled = await beginBashFileObservations({ command: "true", diff_paths: ["selected"] }, context);
  assert.equal((await cancelled.finish(false))!.files[0]!.status, "unavailable");
}));
test("RunCode still offers Bash; Bash nesting exposes only already-offered Read and preserves executor denial", async () => {
  assert.equal(isProgramCallableTool(bashToolEntry), true);
  for (const offered of [new Set(["Bash"]), new Set(["Bash", "Read", "Write"])]) {
    const executed: string[] = [];
    const port = createNestedToolCallPort({ selection: "read", offeredToolNames: offered,
      deps: { registry: { get: (name: string) => name === "Read" ? readToolEntry : name === "Bash" ? bashToolEntry : undefined } },
      parentToolCallId: "parent", deadline: { pause() {}, resume() {} }, parentSignal: new AbortController().signal,
      execute: async (call: { name: string }, options: { offeredToolNames: Set<string> }) => { executed.push(call.name); assert.deepEqual([...options.offeredToolNames], ["Read"]); return { success: false, toolName: call.name, error: { message: "Read denied by executor" } }; },
    } as unknown as Parameters<typeof createNestedToolCallPort>[0]);
    assert.deepEqual(port.tools.map((tool) => tool.name), offered.has("Read") ? ["Read"] : []);
    if (offered.has("Read")) { assert.equal((await port.call("Read", { file_path: "file" })).ok, false); assert.deepEqual(executed, ["Read"]); }
  }
});
test("binary, partial, deleted and replaced files report unavailable instead of fabricated diffs", async () => fixture(async (root, context) => {
  await writeFile(join(root, "binary.txt"), "a\0b");
  const binary = BashOutputSchema.parse(await bashToolEntry.handler({ command: "true", diff_paths: ["binary.txt"] }, context));
  assert.equal(binary.fileObservations!.files[0]!.status, "unavailable");
  await writeFile(join(root, "selected"), "before");
  const originalCall = context.nestedToolCalls!.call;
  context.nestedToolCalls!.call = async (...args) => { const result = await originalCall(...args); for (const entry of context.readFileState!.values()) entry.isPartialView = true; return result; };
  const partial = BashOutputSchema.parse(await bashToolEntry.handler({ command: "true", diff_paths: ["selected"] }, context));
  assert.equal(partial.fileObservations!.files[0]!.status, "unavailable"); context.nestedToolCalls!.call = originalCall;
  const replaced = BashOutputSchema.parse(await bashToolEntry.handler({ command: "printf replacement > temporary; mv temporary selected", diff_paths: ["selected"] }, context));
  assert.equal(replaced.fileObservations!.files[0]!.status, "unavailable");
  const deleted = BashOutputSchema.parse(await bashToolEntry.handler({ command: "rm selected", diff_paths: ["selected"] }, context));
  assert.equal(deleted.fileObservations!.files[0]!.status, "unavailable");
}));
test("closed observers cannot clear a later activity; explicit background observations do not read files", async () => fixture(async (root, context, reads) => {
  await writeFile(join(root, "selected"), "before");
  const closed = await beginBashFileObservations({ command: "true" }, context); await closed.finish(true);
  const later = await beginBashFileObservations({ command: "true", diff_paths: ["selected"] }, context); closed.close();
  const overlap = await beginBashFileObservations({ command: "true" }, context); overlap.close();
  assert.equal((await later.finish(true))!.files[0]!.status, "unavailable");
  const count = reads.length;
  const background = await beginBashFileObservations({ command: "true", run_in_background: true, diff_paths: ["selected"] }, context);
  assert.equal((await background.finish(false))!.files[0]!.status, "unavailable"); assert.equal(reads.length, count);
}));
