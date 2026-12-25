// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/bash-change-discovery.test.ts
// specs/shell-command-diffs.md, "Automatic changed-file discovery" and "Automatic content diffs":
// real /bin/sh and real Git in disposable repositories; no Read request, bounded display-only diffs.
import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, realpath, writeFile, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BashOutputSchema, type ExecutionPort } from "@orvlet/contracts";
import { bashOutputDisplaySchema } from "@orvlet/shared";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.js";
import { bashToolEntry } from "../src/tool/handlers/bash.js";
import { beginBashChangeDiscovery, compareDiscoverySnapshots, parsePorcelainZ } from "../src/tool/handlers/bash-change-discovery.js";
import { beginBashFileObservations } from "../src/tool/handlers/bash-file-diffs.js";
import { createBashResultDisplay } from "../src/tool/executor/bash-result-display.js";
import { formatBashModelContent } from "../src/tool/handlers/bash-model-content.js";
import type { ToolExecutionContext } from "../src/tool/types.js";

const exec = promisify(execFile);

async function repoFixture(run: (root: string, context: ToolExecutionContext, reads: string[]) => Promise<void>, options: { git?: boolean } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-change-discovery-")));
  const reads: string[] = [];
  const port: ExecutionPort = {
    run: async (request) => {
      const startedAt = new Date();
      let stdout = "", stderr = "", exitCode = 0;
      try {
        if (request.command.mode === "shell") ({ stdout, stderr } = await exec("/bin/sh", ["-c", request.command.command], { cwd: root }));
        else ({ stdout, stderr } = await exec(request.command.file, request.command.args, { cwd: request.cwd ?? root, env: { ...process.env, ...request.env }, maxBuffer: 8 * 1024 * 1024 }));
      } catch (error) {
        const value = error as { stdout?: string; stderr?: string; code?: number };
        stdout = value.stdout ?? ""; stderr = value.stderr ?? ""; exitCode = typeof value.code === "number" ? value.code : 1;
      }
      return { status: exitCode === 0 ? "completed" : "failed", exitCode, stdout: { text: stdout, bytes: Buffer.byteLength(stdout), truncated: false }, stderr: { text: stderr, bytes: Buffer.byteLength(stderr), truncated: false }, startedAt, completedAt: new Date(), durationMs: Date.now() - startedAt.getTime(), timedOut: false, cancelled: false };
    },
  };
  const context = { toolCallId: "discovery-fixture", traceId: "trace", sessionId: "session", workingDirectory: root, workspaceRoot: root, fileSystemPort: new NodeFileSystemAdapter(), executionPort: port, readFileState: new Map(), abortSignal: new AbortController().signal, isPeerToolDenied: async () => false } as unknown as ToolExecutionContext;
  context.nestedToolCalls = { tools: [{ name: "Read", inputSchema: {} }], call: async (_name, input) => { reads.push((input as { file_path: string }).file_path); return { ok: false, toolName: "Read", text: "not expected", durationMs: 0 }; } };
  if (options.git !== false) {
    const git = (...args: string[]) => exec("git", args, { cwd: root });
    await git("init", "-q", "-b", "main");
    await git("config", "user.email", "t@example.test");
    await git("config", "user.name", "T");
  }
  try { await run(root, context, reads); } finally { await rm(root, { recursive: true, force: true }); }
}

test("porcelain parsing and snapshot comparison classify every kind of change", () => {
  assert.deepEqual([...parsePorcelainZ(" M a.txt\0?? new.txt\0D  gone.txt\0")!.entries()], [["a.txt", " M"], ["new.txt", "??"], ["gone.txt", "D "]]);
  assert.equal(parsePorcelainZ("garbage"), null);
  const before = new Map([
    ["dirty.txt", { code: " M", size: 3, mtimeMs: 1, fileId: "1" }],
    ["untracked.txt", { code: "??", size: 1, mtimeMs: 1, fileId: "2" }],
    ["back.txt", { code: " M", size: 1, mtimeMs: 1, fileId: "3" }],
    ["swap.txt", { code: " M", size: 1, mtimeMs: 1, fileId: "4" }],
    ["same.txt", { code: " M", size: 1, mtimeMs: 1, fileId: "5" }],
  ]);
  const after = new Map([
    ["dirty.txt", { code: " M", size: 4, mtimeMs: 2, fileId: "1" }],
    ["swap.txt", { code: " M", size: 1, mtimeMs: 2, fileId: "9" }],
    ["same.txt", { code: " M", size: 1, mtimeMs: 1, fileId: "5" }],
    ["fresh.txt", { code: "??", size: 1, mtimeMs: 2, fileId: "6" }],
    ["tracked.txt", { code: " D" }],
  ]);
  assert.deepEqual(compareDiscoverySnapshots(before, after), [
    { path: "back.txt", change: "reverted" },
    { path: "dirty.txt", change: "modified" },
    { path: "fresh.txt", change: "added" },
    { path: "swap.txt", change: "replaced" },
    { path: "tracked.txt", change: "deleted" },
    { path: "untracked.txt", change: "deleted" },
  ]);
});

test("a real command's added, modified, deleted, replaced and reverted files are listed by name only", async () => repoFixture(async (root, context, reads) => {
  for (const name of ["tracked.txt", "dirty.txt", "swap.txt", "restore.txt", "remove.txt"]) await writeFile(join(root, name), `${name}\n`);
  await exec("git", ["add", "."], { cwd: root });
  await exec("git", ["commit", "-qm", "base"], { cwd: root });
  await writeFile(join(root, "dirty.txt"), "user edit before the command\n");
  await writeFile(join(root, "restore.txt"), "user edit that the command restores\n");
  await writeFile(join(root, "scratch.txt"), "untracked\n");
  // Identity is known only for paths dirty before the command (clean files are not stat-ed).
  await writeFile(join(root, "swap.txt"), "user edit before replacement\n");
  await mkdir(join(root, "nested"));
  const command = [
    "printf 'shell edit\\n' >> tracked.txt",
    "printf 'more\\n' >> dirty.txt",
    "printf 'new\\n' > nested/created.txt",
    "rm scratch.txt remove.txt",
    "printf 'replacement\\n' > swap.tmp && mv swap.tmp swap.txt",
    "git checkout -q -- restore.txt",
  ].join("; ");
  const output = BashOutputSchema.parse(await bashToolEntry.handler({ command }, context));
  const discovered = output.fileObservations?.discovered;
  assert.equal(discovered?.status, "ok");
  assert.deepEqual(discovered!.files.map(({ path, change }) => ({ path, change })), [
    { path: "dirty.txt", change: "modified" },
    { path: "nested/created.txt", change: "added" },
    { path: "remove.txt", change: "deleted" },
    { path: "restore.txt", change: "reverted" },
    { path: "scratch.txt", change: "deleted" },
    { path: "swap.txt", change: "replaced" },
    { path: "tracked.txt", change: "modified" },
  ]);
  // Every listed small text file carries its content diff (before: HEAD for clean paths, the disk
  // content read before the command for dirty ones; after: disk).
  const patchOf = (path: string) => discovered!.files.find((file) => file.path === path)?.patch ?? "";
  assert.ok(discovered!.files.every((file) => file.patch && !file.diffUnavailable), JSON.stringify(discovered!.files));
  assert.match(patchOf("dirty.txt"), / user edit before the command\n\+more/u, "dirty before: the uncommitted content is the baseline");
  assert.match(patchOf("tracked.txt"), / tracked\.txt\n\+shell edit/u, "clean before: the committed content is the baseline");
  assert.match(patchOf("nested/created.txt"), /\+new/u);
  assert.match(patchOf("remove.txt"), /-remove\.txt/u);
  assert.match(patchOf("restore.txt"), /-user edit that the command restores\n\+restore\.txt/u);
  assert.match(patchOf("scratch.txt"), /-untracked/u);
  assert.match(patchOf("swap.txt"), /-user edit before replacement\n\+replacement/u);
  assert.deepEqual(reads, [], "discovery never requests a Read");
  assert.deepEqual(output.fileObservations!.files, [], "no content diff without diff_paths");
  const display = bashOutputDisplaySchema.parse(createBashResultDisplay(output));
  assert.deepEqual(display.fileObservations?.discovered, discovered);
  const modelText = JSON.stringify(formatBashModelContent(output));
  assert.match(modelText, /Changed files during this command \(Git status, names only/u);
  assert.match(modelText, /replaced: swap\.txt/u);
  assert.doesNotMatch(modelText, /user edit before the command|replacement|shell edit/u, "no file content or diff reaches the model");
}));

test("automatic diffs skip secret, binary, large, linked and Read-denied files and stay bounded", async () => repoFixture(async (root, context, reads) => {
  for (const name of ["denied.txt", "ok.txt"]) await writeFile(join(root, name), `${name}\n`);
  await exec("git", ["add", "."], { cwd: root });
  await exec("git", ["commit", "-qm", "base"], { cwd: root });
  context.isPeerToolDenied = async (tool, input) => tool === "Read" && String(input.file_path).endsWith("denied.txt");
  const command = [
    "printf 'TOKEN=secret-value\\n' > .env",
    "printf 'a\\000b' > blob.bin",
    "head -c 40000 /dev/zero | tr '\\0' 'x' > big.txt",
    "ln -s ok.txt link.txt",
    "printf 'denied change\\n' >> denied.txt",
    "printf 'fine\\n' >> ok.txt",
  ].join("; ");
  const output = BashOutputSchema.parse(await bashToolEntry.handler({ command }, context));
  const files = output.fileObservations!.discovered!.files;
  const byPath = new Map(files.map((file) => [file.path, file]));
  assert.match(byPath.get(".env")!.diffUnavailable!, /secrets/u);
  assert.match(byPath.get("blob.bin")!.diffUnavailable!, /binary/u);
  assert.match(byPath.get("big.txt")!.diffUnavailable!, /32 KiB/u);
  assert.match(byPath.get("link.txt")!.diffUnavailable!, /symbolic link/u);
  assert.match(byPath.get("denied.txt")!.diffUnavailable!, /not allowed/u);
  assert.match(byPath.get("ok.txt")!.patch!, /\+fine/u);
  for (const path of [".env", "blob.bin", "big.txt", "link.txt", "denied.txt"]) assert.equal(byPath.get(path)!.patch, undefined, path);
  assert.doesNotMatch(JSON.stringify(output), /secret-value|denied change/u, "refused contents appear nowhere");
  assert.deepEqual(reads, [], "no Read request");
  // Without the deny check the reads fail closed.
  delete (context as { isPeerToolDenied?: unknown }).isPeerToolDenied;
  const closed = BashOutputSchema.parse(await bashToolEntry.handler({ command: "printf 'more\\n' >> ok.txt" }, context));
  assert.match(closed.fileObservations!.discovered!.files[0]!.diffUnavailable!, /not allowed/u);
}));

test("at most 20 diffs per command; later files list their names with a reason", async () => repoFixture(async (root, context) => {
  await writeFile(join(root, "seed.txt"), "seed\n");
  await exec("git", ["add", "."], { cwd: root });
  await exec("git", ["commit", "-qm", "base"], { cwd: root });
  const output = BashOutputSchema.parse(await bashToolEntry.handler({ command: "for i in $(seq 1 25); do printf \"$i\\n\" > f$i.txt; done" }, context));
  const files = output.fileObservations!.discovered!.files;
  assert.equal(files.length, 25);
  assert.equal(files.filter((file) => file.patch).length, 20);
  assert.equal(files.filter((file) => /More changed files/u.test(file.diffUnavailable ?? "")).length, 5);
}));

test("a command that exits with an error still lists what it changed", async () => repoFixture(async (root, context) => {
  await writeFile(join(root, "a.txt"), "a\n");
  await exec("git", ["add", "."], { cwd: root });
  await exec("git", ["commit", "-qm", "base"], { cwd: root });
  const output = BashOutputSchema.parse(await bashToolEntry.handler({ command: "printf 'x\\n' >> a.txt; exit 3" }, context));
  assert.equal(output.exitCode, 3);
  assert.deepEqual(output.fileObservations?.discovered?.files.map(({ path, change }) => ({ path, change })), [{ path: "a.txt", change: "modified" }]);
  assert.match(output.fileObservations!.discovered!.files[0]!.patch!, / a\n\+x/u);
}));

test("no changes gives an empty ok list; a non-Git folder gives no discovery", async () => {
  await repoFixture(async (root, context) => {
    await writeFile(join(root, "a.txt"), "a\n");
    await exec("git", ["add", "."], { cwd: root });
    await exec("git", ["commit", "-qm", "base"], { cwd: root });
    const output = BashOutputSchema.parse(await bashToolEntry.handler({ command: "true" }, context));
    assert.deepEqual(output.fileObservations?.discovered, { status: "ok", root, files: [] });
  });
  await repoFixture(async (_root, context) => {
    const output = BashOutputSchema.parse(await bashToolEntry.handler({ command: "printf x > a.txt" }, context));
    assert.equal(output.fileObservations, undefined);
  }, { git: false });
});

test("more than 2,000 changed or untracked paths are reported as unavailable, not guessed", async () => repoFixture(async (root, context) => {
  await mkdir(join(root, "many"));
  await Promise.all(Array.from({ length: 2_001 }, (_, index) => writeFile(join(root, "many", `f${index}.txt`), "x")));
  const output = BashOutputSchema.parse(await bashToolEntry.handler({ command: "printf y > many/f0.txt" }, context));
  assert.equal(output.fileObservations?.discovered?.status, "unavailable");
  assert.match(output.fileObservations!.discovered!.reason!, /More than 2000 paths/u);
  assert.deepEqual(output.fileObservations!.discovered!.files, []);
}));

test("background commands take no snapshot and report nothing", async () => repoFixture(async (root, context) => {
  await writeFile(join(root, "a.txt"), "a\n");
  let gitRuns = 0;
  const port = context.executionPort!;
  context.executionPort = { ...port, run: async (request, options) => {
    if (request.command.mode === "argv") gitRuns += 1;
    return port.run(request, options);
  } } as typeof port;
  const discovery = await beginBashChangeDiscovery({ command: "sleep 1", run_in_background: true }, context);
  assert.equal(gitRuns, 0, "no Git status before a background command");
  assert.equal(await discovery.finish(true, false), undefined);
  assert.equal(gitRuns, 0, "none after it either");
}));

test("an overlapping shell invocation, a cancel or a timeout make discovery unavailable", async () => repoFixture(async (root, context) => {
  await writeFile(join(root, "a.txt"), "a\n");
  await exec("git", ["add", "."], { cwd: root });
  await exec("git", ["commit", "-qm", "base"], { cwd: root });
  const first = await beginBashFileObservations({ command: "true" }, context);
  const second = await beginBashFileObservations({ command: "true" }, context);
  await writeFile(join(root, "a.txt"), "changed\n");
  const overlapped = await first.finish(true);
  second.close();
  assert.equal(overlapped?.discovered?.status, "unavailable");
  assert.match(overlapped!.discovered!.reason!, /overlapped/u);
  assert.deepEqual(overlapped!.discovered!.files, []);
  const cancelled = await beginBashChangeDiscovery({ command: "true" }, context);
  const result = await cancelled.finish(false, false);
  assert.equal(result?.status, "unavailable");
  assert.match(result!.reason!, /cancelled, timed out/u);
}));
