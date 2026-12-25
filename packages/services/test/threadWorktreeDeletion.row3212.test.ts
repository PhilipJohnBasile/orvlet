// Run with: pnpm exec tsx --test packages/services/test/threadWorktreeDeletion.row3212.test.ts
// Row 3212 (specs/worktrees.md, "Delete with the thread"): deleting a thread removes its
// policy-safe worktree through the exact call the shipped delete flow makes
// (gitService.cleanupWorktrees → worktreeService.cleanup with the thread's worktree path), and
// the re-checked policy protects everything else: another thread's worktree and an unsafe
// worktree are never touched. Real temporary repositories; no network.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createGitWorktreeService } from "../src/git/worktreeService.js";

const execFileAsync = promisify(execFile);
const git = async (cwd: string, ...args: string[]) =>
  (
    await execFileAsync("git", args, {
      cwd,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "T",
        GIT_AUTHOR_EMAIL: "t@example.invalid",
        GIT_COMMITTER_NAME: "T",
        GIT_COMMITTER_EMAIL: "t@example.invalid",
        GIT_TERMINAL_PROMPT: "0",
      },
    })
  ).stdout;
const exists = (path: string) => stat(path).then(() => true, () => false);

async function setup() {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-delete-worktree-")));
  const repo = join(base, "repo");
  await mkdir(repo, { recursive: true });
  await git(repo, "init", "-q", "-b", "main");
  await git(repo, "config", "commit.gpgsign", "false");
  await writeFile(join(repo, "file.txt"), "one\n");
  await git(repo, "add", ".");
  await git(repo, "commit", "-q", "-m", "initial");
  const service = createGitWorktreeService({
    managedRoot: () => join(base, "data", "worktrees"),
    preferences: async () => ({}),
    now: () => new Date("2026-02-01T00:00:00Z"),
  });
  return {
    base,
    repo,
    service,
    cleanup: (worktreePaths: string[]) =>
      service.cleanup({ workspacePath: repo, worktreePaths, olderThanDays: 1, ignoreAge: true }),
    cleanupRuns: async () =>
      (await git(repo, "worktree", "list", "--porcelain")).split("\n").some((line) => line.startsWith("worktree ")),
    remove: () => rm(base, { recursive: true, force: true }),
  };
}
const make = (ctx: Awaited<ReturnType<typeof setup>>, id: string) =>
  ctx.service.create({ workspacePath: ctx.repo, title: id, taskId: id });

test("deleting the thread removes its policy-safe worktree and no other", async () => {
  const ctx = await setup();
  try {
    const deleted = await make(ctx, "task-deleted");
    const kept = await make(ctx, "task-kept");
    assert.equal(await exists(deleted.worktreePath), true);
    assert.equal(await exists(kept.worktreePath), true);

    // The shipped "delete with the thread" path: removal of exactly this thread's worktree path
    // through the same cleanup entry point, which re-evaluates the policy right before removal.
    const result = await ctx.cleanup([deleted.worktreePath]);
    assert.deepEqual(result.removed, [deleted.worktreePath]);
    assert.deepEqual(result.failed, []);
    assert.equal(await exists(deleted.worktreePath), false, "the thread's worktree folder is gone");
    assert.equal(await exists(kept.worktreePath), true, "another thread's worktree is untouched");
    const listed = await git(ctx.repo, "worktree", "list", "--porcelain");
    assert.ok(!listed.includes(deleted.worktreePath), "git no longer registers the removed worktree");
    assert.ok(listed.includes(kept.worktreePath));
  } finally {
    await ctx.remove();
  }
});

test("the re-checked policy keeps an unsafe worktree even when the thread asks to remove it", async () => {
  const ctx = await setup();
  try {
    const dirty = await make(ctx, "task-dirty");
    await writeFile(join(dirty.worktreePath, "uncommitted.txt"), "work in progress\n");
    const result = await ctx.cleanup([dirty.worktreePath]);
    assert.deepEqual(result.removed, []);
    assert.equal(result.skipped.length, 1);
    assert.match(result.skipped[0].reason, /uncommitted/i);
    assert.equal(await exists(dirty.worktreePath), true, "local work is never deleted under the policy");
  } finally {
    await ctx.remove();
  }
});

test("a worktree with commits that exist nowhere else is never removed", async () => {
  const ctx = await setup();
  try {
    const unmerged = await make(ctx, "task-unmerged");
    await writeFile(join(unmerged.worktreePath, "new.txt"), "new work\n");
    await git(unmerged.worktreePath, "add", "new.txt");
    await git(unmerged.worktreePath, "commit", "-q", "-m", "unmerged work");
    const result = await ctx.cleanup([unmerged.worktreePath]);
    assert.deepEqual(result.removed, []);
    assert.equal(result.skipped.length, 1);
    assert.match(result.skipped[0].reason, /not on any other branch/i);
    assert.equal(await exists(unmerged.worktreePath), true);
  } finally {
    await ctx.remove();
  }
});
