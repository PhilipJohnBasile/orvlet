// No app/provider/model launches. Child processes execute only the disposable owner fixture.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { TaskFanOutMode, TaskFanOutRequest } from "@orvlet/shared";
const exec = promisify(execFile);
const worker = fileURLToPath(new URL("./fixtures/row3141RecoveryWorker.ts", import.meta.url));
async function fixture(mode: TaskFanOutMode = "turbo", remote = false, count = 3, remoteGit = false) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-row3141-recovery-")));
  const repo = join(root, "repo");
  await mkdir(repo);
  const git = (...args: string[]) => exec("git", ["-C", repo, ...args]);
  await git("init", "-q", "-b", "main");
  await git("config", "user.name", "Fixture"); await git("config", "user.email", "fixture@example.invalid");
  await git("config", "commit.gpgsign", "false");
  await writeFile(join(repo, "base.txt"), "base"); await git("add", "."); await git("commit", "-qm", "fixture");
  await git("branch", "chosen");
  const attachment = join(root, "attachment.txt"); await writeFile(attachment, "frozen attachment");
  const request: TaskFanOutRequest = { batchId: "batch-recovery-3141", workspacePath: repo,
    ...(remote ? { workspaceIdentity: "remote:ssh:fixture:project", remoteSessionId: "remote-attachment-a" } : {}),
    prompt: "  Preserve exact prompt\n", baseRef: "chosen", mode,
    permissionProfile: { id: "read-only" }, agentProfile: "custom:reviewer", toolDenylist: ["Bash", "Write"],
    attachments: [{ ref: attachment, fileName: "attachment.txt", mime: "text/plain", bytes: 17 }],
    entries: Array.from({ length: count }, (_, i) => ({ entryId: `entry-${i}`, modelSelection: {
      providerId: "fixture", modelId: `model-${i}`, options: { reasoningLevel: "default" } } })) };
  if (remoteGit) await writeFile(join(root, "git-project"), "fixture");
  await writeFile(join(root, "request.json"), JSON.stringify(request));
  return { root, repo, request, git };
}
async function run(root: string, fault: string, expected = 0) {
  try {
    await exec(process.execPath, ["--import", "tsx", worker, root, fault], { maxBuffer: 4 * 1024 * 1024 });
    assert.equal(expected, 0, "the requested failure point must have executed");
  } catch (error: any) {
    if (expected === 0) throw new Error(`${error.message}\n${error.stdout}\n${error.stderr}`, { cause: error });
    assert.equal(error.code, expected, `${error.stdout}\n${error.stderr}`);
  }
}
async function verify(root: string, request: TaskFanOutRequest, git: (...args: string[]) => Promise<any>, expectsWorktrees = !request.workspaceIdentity) {
  const { result } = JSON.parse(await readFile(join(root, "result.json"), "utf8"));
  assert.equal(result.status, "started");
  assert.equal(new Set(result.entries.map((entry: any) => entry.taskId)).size, request.entries.length);
  const db = new DatabaseSync(join(root, "runtime.sqlite"), { readOnly: true });
  try {
    assert.equal((db.prepare("select count(*) as n from session").get() as any).n, request.entries.length);
    assert.equal((db.prepare("select count(*) as n from session_input").get() as any).n, request.entries.length);
    assert.equal((db.prepare("select count(*) as n from session_entry where type = 'host/task-creation/v1'").get() as any).n, request.entries.length);
    assert.deepEqual(db.prepare("select status from session_input").all().map((row) => row.status), request.entries.map(() => "promoted"));
    assert.equal((db.prepare("select count(*) as n from message").get() as any).n, request.entries.length);
  } finally { db.close(); }
  for (const entry of result.entries) {
    const input = JSON.parse(await readFile(join(root, `${entry.taskId}-input.json`), "utf8"));
    assert.equal(input.agentProfile, request.agentProfile);
    assert.deepEqual(input.permissionProfile, request.permissionProfile);
    assert.equal(input.mode, request.mode);
    assert.equal(input.remoteSessionId, request.remoteSessionId);
    assert.deepEqual(input.model, request.entries.find((item) => item.entryId === entry.entryId)?.modelSelection);
  }
  const { stdout } = await git("worktree", "list", "--porcelain");
  assert.equal(stdout.split("\n").filter((line: string) => line.startsWith("worktree ")).length,
    expectsWorktrees ? request.entries.length + 1 : 1);
  if (expectsWorktrees) {
    assert.equal(new Set(result.entries.map((entry: any) => entry.worktreePath)).size, request.entries.length);
    for (const entry of result.entries) {
      assert.equal((await exec("git", ["-C", entry.worktreePath, "rev-parse", "HEAD"])).stdout,
        (await git("rev-parse", "chosen")).stdout);
    }
  }
}
for (const fault of ["worktree", "task", "prompt"]) {
  test(`process restart after ${fault} recovers one worktree/task per model and admits each prompt once`, { timeout: 120_000 }, async () => {
    const f = await fixture();
    try {
      await run(f.root, fault, 77);
      await run(f.root, "none");
      await verify(f.root, f.request, f.git);
      await run(f.root, "none");
      await verify(f.root, f.request, f.git);
      assert.equal(JSON.parse(await readFile(join(f.root, "result.json"), "utf8")).admissions, 0);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });
}
for (const mode of ["build", "edit", "plan", "yolo", "turbo"] as const) {
  test(`remote ${mode} creation recovery preserves exact identity, profiles and attachment admission`, { timeout: 120_000 }, async () => {
    const f = await fixture(mode, true, 2);
    try {
      await run(f.root, "task", 77); await run(f.root, "none"); await verify(f.root, f.request, f.git);
    } finally { await rm(f.root, { recursive: true, force: true }); }
  });
}
test("twelve models recover after lost prompt acknowledgement without duplicates", { timeout: 120_000 }, async () => {
  const f = await fixture("build", false, 12);
  try { await run(f.root, "prompt", 77); await run(f.root, "none"); await verify(f.root, f.request, f.git); }
  finally { await rm(f.root, { recursive: true, force: true }); }
});
test("workspace, remote-session and exact creation metadata mismatch remain uncertain without duplication", { timeout: 120_000 }, async () => {
  const f = await fixture("plan", true, 2);
  try {
    await run(f.root, "task", 77);
    for (const patch of [{ workspaceIdentity: "remote:ssh:other:project" }, { remoteSessionId: "remote-attachment-b" }]) {
      await writeFile(join(f.root, "request.json"), JSON.stringify({ ...f.request, ...patch }));
      await run(f.root, "none", 1);
    }
    await writeFile(join(f.root, "request.json"), JSON.stringify(f.request));
    const receiptRoot = join(f.root, ".orvlet", "task-creation", "v1");
    const files = await readdir(receiptRoot);
    const file = join(receiptRoot, files[0]!);
    const saved = await readFile(file, "utf8");
    const receipt = JSON.parse(saved); receipt.request += " ";
    await writeFile(file, JSON.stringify(receipt));
    await run(f.root, "none", 1);
    assert.equal(JSON.parse(await readFile(join(f.root, "result.json"), "utf8")).result.entries[0].creationPending, "task");
    await writeFile(file, saved); await run(f.root, "none"); await verify(f.root, f.request, f.git);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});
// Keep the worker discoverable without a launch or a test-only production path.
assert.ok(dirname(worker).endsWith("fixtures"));

test("missing task admission and a foreign immutable runtime trace cannot authorize another creation", { timeout: 120_000 }, async () => {
  const f = await fixture();
  try {
    await run(f.root, "task", 77);
    const receiptRoot = join(f.root, ".orvlet", "task-creation", "v1");
    const file = join(receiptRoot, (await readdir(receiptRoot))[0]!);
    const saved = await readFile(file, "utf8");
    const receipt = JSON.parse(saved);
    await rm(file);
    await run(f.root, "none", 1);
    await writeFile(file, saved);
    await writeFile(file, JSON.stringify({ ...receipt, traceId: "00000000-0000-4000-8000-000000000000" }));
    await run(f.root, "none", 1);
    const inspect = new DatabaseSync(join(f.root, "runtime.sqlite"), { readOnly: true });
    try { assert.equal((inspect.prepare("select count(*) as n from session").get() as any).n, f.request.entries.length); }
    finally { inspect.close(); }
    await writeFile(file, saved);
    await run(f.root, "none"); await verify(f.root, f.request, f.git);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});
test("a mismatched worktree owner receipt stays held without recreating or deleting its checkout", { timeout: 120_000 }, async () => {
  const f = await fixture();
  try {
    await run(f.root, "worktree", 77);
    const bucket = (await readdir(join(f.root, "worktrees")))[0]!;
    const metadataRoot = join(f.root, "worktrees", bucket, ".meta");
    const file = join(metadataRoot, (await readdir(metadataRoot))[0]!);
    const saved = await readFile(file, "utf8");
    const metadata = JSON.parse(saved); metadata.parentProjectIdentity = "remote:ssh:foreign:project";
    await writeFile(file, JSON.stringify(metadata));
    await run(f.root, "none", 1);
    const { result } = JSON.parse(await readFile(join(f.root, "result.json"), "utf8"));
    assert.equal(result.entries[0].creationPending, "worktree");
    assert.match(result.entries[0].error, /uncertain/);
    await writeFile(file, saved);
    await run(f.root, "none"); await verify(f.root, f.request, f.git);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});
test("attachment-free V4 task-facade prompts use durable inbox facts across lost acknowledgements", { timeout: 120_000 }, async () => {
  const f = await fixture("build", false, 2);
  try {
    delete f.request.attachments;
    await writeFile(join(f.root, "request.json"), JSON.stringify(f.request));
    await run(f.root, "prompt", 77); await run(f.root, "none"); await verify(f.root, f.request, f.git);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("an actual persisted task without runtime acceptance remains uncertain and is never recreated", { timeout: 120_000 }, async () => {
  const f = await fixture("build", false, 2);
  try {
    await run(f.root, "task-incomplete", 77);
    await run(f.root, "none", 1);
    await run(f.root, "none", 1);
    const db = new DatabaseSync(join(f.root, "runtime.sqlite"), { readOnly: true });
    try {
      assert.equal((db.prepare("select count(*) as n from session").get() as any).n, 2);
      assert.equal((db.prepare("select count(*) as n from session_input").get() as any).n, 1);
      assert.equal((db.prepare("select count(*) as n from session_entry where type = 'host/task-creation/v1'").get() as any).n, 1);
    } finally { db.close(); }
    const { result } = JSON.parse(await readFile(join(f.root, "result.json"), "utf8"));
    assert.equal(result.entries[0].creationPending, "task");
    assert.match(result.entries[0].error, /uncertain/);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("remote Git creation recovery keeps parent identity and the frozen remote attachment route", { timeout: 120_000 }, async () => {
  const f = await fixture("plan", true, 3, true);
  try {
    await run(f.root, "worktree", 77); await run(f.root, "none"); await verify(f.root, f.request, f.git, true);
    const bucket = (await readdir(join(f.root, "worktrees")))[0]!;
    const metadataRoot = join(f.root, "worktrees", bucket, ".meta");
    for (const file of await readdir(metadataRoot)) {
      const metadata = JSON.parse(await readFile(join(metadataRoot, file), "utf8"));
      assert.equal(metadata.parentProjectIdentity, f.request.workspaceIdentity);
      assert.equal(metadata.creationOperation.id, metadata.taskId);
    }
  } finally { await rm(f.root, { recursive: true, force: true }); }
});
