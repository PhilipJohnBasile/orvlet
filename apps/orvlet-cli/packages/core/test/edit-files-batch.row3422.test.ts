import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { FileSystemPort } from "@orvlet/contracts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { protectedReviewerFileReason, PROTECTED_REVIEWER_FILE_REASON } from "../src/tool/executor/protected-reviewer-files.ts";
import { editFilesBatchEntry } from "../src/tool/handlers/edit-files-batch.ts";
import type { ToolExecutionContext } from "../src/tool/types.ts";

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "edit-files-batch-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const controller = new AbortController();
  const port = new NodeFileSystemAdapter();
  const context = { toolCallId: "edit", traceId: "trace", sessionId: "session",
    fileSystemPort: port, workingDirectory: root, workspaceRoot: root,
    readFileState: new Map(), abortSignal: controller.signal } as unknown as ToolExecutionContext;
  return { root, port, context, controller };
}
const change = (path: string, search: string, replace: string) => ({ path, search, replace });

test("batch syntax failure in any language precedes all writes", async t => {
  const { root, context, port } = await fixture(t);
  let writes = 0;
  const original = port.writeTextFile.bind(port);
  port.writeTextFile = (...args) => { writes++; return original(...args); };
  for (const [path, source, bad] of [
    ["test.js", "export const a = 1", "export const = 2"],
    ["test.ts", "const a: number = 1", "const a: = 2"],
    ["test.json", '{"a":1}', '{"a":}'],
    ["test.py", "def square(x):\n    return x*x\n", "def square(:\n    return\n"],
  ]) {
    await writeFile(join(root, path!), source!);
    await writeFile(join(root, "first.txt"), "original");
    const result = await editFilesBatchEntry.handler({ edits: [
      change("first.txt", "original", "changed"), change(path!, source!, bad!),
    ] }, context);
    assert.match(JSON.stringify(result), /invalid-syntax/);
    assert.equal(await readFile(join(root, "first.txt"), "utf8"), "original");
    assert.equal(await readFile(join(root, path!), "utf8"), source);
  }
  assert.equal(writes, 0);
});

test("a failed second write rolls back the first even when cancelled, without publishing stale read state", async t => {
  const { root, context, port, controller } = await fixture(t);
  for (const path of ["one.txt", "two.txt"]) await writeFile(join(root, path), "one\r\ntwo\r\n");
  const original = port.writeTextFile.bind(port);
  const written: string[] = [];
  port.writeTextFile = async (...args: Parameters<FileSystemPort["writeTextFile"]>) => {
    written.push(args[0].path);
    if (written.length === 2) { controller.abort(); throw new Error("Second write failed"); }
    return original(...args);
  };
  const result = await editFilesBatchEntry.handler({ edits: [
    change("one.txt", "one", "changed"), change("two.txt", "one", "changed"),
  ] }, context);
  assert.match(JSON.stringify(result), /were restored/);
  assert.deepEqual(written, ["one.txt", "two.txt", "one.txt"].map(file => join(root, file)));
  for (const path of ["one.txt", "two.txt"]) assert.equal(await readFile(join(root, path), "utf8"), "one\r\ntwo\r\n");
  assert.equal(context.readFileState!.size, 0);
});

test("warmed two-file workspace commits validate, write, and produce rewind receipts", async t => {
  const { root, context } = await fixture(t);
  await writeFile(join(root, "one.ts"), "const a: number = 1;\n");
  await writeFile(join(root, "two.py"), "a = 1\n");
  const cpu: number[] = [], elapsed: number[] = [];
  for (let i = 0; i < 36; i++) {
    const [from, to] = i % 2 ? ["2", "1"] : ["1", "2"];
    const start = performance.now(), usage = process.cpuUsage();
    const result = await editFilesBatchEntry.handler({ edits: ["one.ts", "two.py"].map(path => change(path, from!, to!)) }, context);
    const delta = process.cpuUsage(usage);
    if (i >= 4) { cpu.push((delta.user + delta.system) / 1000); elapsed.push(performance.now() - start); }
    assert.deepEqual((result as { changedPaths: string[] }).changedPaths, ["one.ts", "two.py"]);
    assert.equal((result as { checkpointFiles: unknown[] }).checkpointFiles.length, 2);
  }
  const percentile = (samples: number[], p: number) => samples.sort((a, b) => a - b)[Math.ceil(samples.length * p) - 1]!.toFixed(3);
  t.diagnostic(`32 warmed two-file commits: process CPU median ${percentile(cpu, 0.5)} ms, p95 ${percentile(cpu, 0.95)} ms, ${cpu.filter(ms => ms < 2).length}/32 below 2 ms; wall median ${percentile(elapsed, 0.5)} ms.`);
});

test("a late error after replacing the second file restores both revisions", async t => {
  const { root, context, port } = await fixture(t);
  for (const path of ["a.txt", "b.txt"]) await writeFile(join(root, path), "before");
  const original = port.writeTextFile.bind(port);
  let writes = 0;
  port.writeTextFile = async (...args: Parameters<FileSystemPort["writeTextFile"]>) => {
    const written = await original(...args);
    if (++writes === 2) throw new Error("Lost write acknowledgement");
    return written;
  };
  const result = await editFilesBatchEntry.handler({ edits: ["a.txt", "b.txt"].map(path => change(path, "before", "after")) }, context);
  assert.match(JSON.stringify(result), /2 file\(s\) already written were restored/);
  assert.equal(writes, 4);
  for (const path of ["a.txt", "b.txt"]) assert.equal(await readFile(join(root, path), "utf8"), "before");
});

test("mixed line endings survive a refused edit byte for byte", async t => {
  const { root, context } = await fixture(t);
  const source = Buffer.from("a\r\nb\nc\n");
  await writeFile(join(root, "mixed.txt"), source);
  const result = await editFilesBatchEntry.handler({ edits: [change("mixed.txt", "a", "z")] }, context);
  assert.match(JSON.stringify(result), /byte-identical/);
  assert.deepEqual(await readFile(join(root, "mixed.txt")), source);
});

test("a symbolic alias cannot redirect an approved batch path", async t => {
  const { root, context } = await fixture(t);
  await writeFile(join(root, "actual.txt"), "before");
  await symlink("actual.txt", join(root, "alias.txt"));
  const result = await editFilesBatchEntry.handler({ edits: [change("alias.txt", "before", "after")] }, context);
  assert.match(JSON.stringify(result), /symbolic alias/);
  assert.equal(await readFile(join(root, "actual.txt"), "utf8"), "before");
});

test("rollback preserves a concurrent byte change even when normalized text matches the proposed edit", async t => {
  const { root, context, port } = await fixture(t);
  for (const path of ["a.txt", "b.txt"]) await writeFile(join(root, path), "old\r\n");
  const original = port.writeTextFile.bind(port);
  port.writeTextFile = async (...args) => {
    if (args[0].path === join(root, "b.txt")) {
      await writeFile(args[0].path, "new\n");
      throw new Error("Concurrent update");
    }
    return original(...args);
  };
  const result = await editFilesBatchEntry.handler({ edits: ["a.txt", "b.txt"].map(path => change(path, "old", "new")) }, context);
  assert.match(JSON.stringify(result), /Could not safely restore: b.txt/);
  assert.equal(await readFile(join(root, "a.txt"), "utf8"), "old\r\n");
  assert.equal(await readFile(join(root, "b.txt"), "utf8"), "new\n");
});

test("permissions inspect the second file before a batch can qualify for approval", async t => {
  const { root, context } = await fixture(t);
  const edits = ["a.txt", "b.txt"].map(path => change(path, "a", "b"));
  const policy = editFilesBatchEntry.resolvePermissionRulePolicy!({ edits }, context)!;
  assert.equal(policy.evaluateRules("allow", [{ toolName: "Edit", ruleContent: "a.txt" }]), false);
  assert.equal(policy.evaluateRules("deny", [{ toolName: "Edit", ruleContent: "b.txt" }]), true);
  const reviewer = change(".orvlet/cli/reviewer-policy.md", "a", "b");
  assert.equal(await protectedReviewerFileReason("edit_files_batch", { edits: [...edits, reviewer] }, root, root),
    PROTECTED_REVIEWER_FILE_REASON);
});
