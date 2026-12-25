// Run with: pnpm exec tsx --test packages/services/test/gitWorktreeMissingFolder.row2487.test.ts
// Row 2487: a worktree whose folder was deleted is reported clearly on a branch switch, and removing the record
// (git worktree prune, the toast action) lets the switch succeed. Real git, real repositories.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createGitCliRepo } from "../src/git/repo/gitCliRepo.js";

const run = promisify(execFile);
const ENV = { ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.invalid", GIT_CONFIG_GLOBAL: "/dev/null" };
const git = (cwd: string, ...args: string[]) => run("git", args, { cwd, env: ENV });

test("switching to a branch held by a deleted worktree names the folder; removing the record fixes it", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-wt-missing-")));
  try {
    const repoDir = join(base, "repo");
    await mkdir(repoDir);
    await git(repoDir, "init", "-q", "-b", "main");
    await writeFile(join(repoDir, "a.txt"), "a\n");
    await git(repoDir, "add", "a.txt");
    await git(repoDir, "commit", "-q", "-m", "init");
    const folder = join(base, "feature-tree");
    await git(repoDir, "worktree", "add", "-q", "-b", "feature", folder);
    await rm(folder, { recursive: true, force: true });

    const repo = createGitCliRepo();
    const failed = await repo.switchBranch(repoDir, "feature");
    assert.equal(failed.ok, false);
    const issue = failed.issues[0]!;
    assert.equal(issue.code, "worktree-folder-missing");
    assert.equal(issue.detail, folder);
    assert.match(issue.message, /was deleted/u);
    assert.doesNotMatch(issue.message, /fatal:/u);

    // A live worktree keeps the existing issue.
    const live = join(base, "live-tree");
    await git(repoDir, "worktree", "add", "-q", "-b", "other", live);
    const stillOther = await repo.switchBranch(repoDir, "other");
    assert.equal(stillOther.issues[0]!.code, "branch-in-other-worktree");

    // The toast action runs `git worktree prune`; the switch then works.
    await git(repoDir, "worktree", "prune");
    const switched = await repo.switchBranch(repoDir, "feature");
    assert.equal(switched.ok, true);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
