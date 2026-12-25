// Run with: pnpm exec tsx --tsconfig packages/services/tsconfig.json --test packages/services/test/gitBranchForkPoint.test.ts
// The branch scope lists what the workspace changed since it diverged (specs/review-and-diff.md,
// "Branch diff from the fork point"), on a real repository with a fetched base.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createGitCliRepo } from "../src/git/repo/gitCliRepo.js";

const execFileAsync = promisify(execFile);
const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "T",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "T",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
};
const git = async (cwd: string, ...args: string[]) => (await execFileAsync("git", args, { cwd, env: ENV })).stdout;

test("fetching new commits on the base adds no phantom changed files", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-forkpoint-")));
  try {
    const origin = join(root, "origin.git");
    const work = join(root, "work");
    const other = join(root, "other");
    await git(root, "init", "--bare", "-b", "main", origin);
    await git(root, "clone", origin, work);
    await writeFile(join(work, "a.txt"), "one\n");
    await git(work, "add", ".");
    await git(work, "commit", "-m", "base");
    await git(work, "push", "origin", "main");
    await git(work, "checkout", "-b", "feature");
    await git(work, "branch", "--set-upstream-to=origin/main");
    await writeFile(join(work, "mine.txt"), "mine\n");
    await git(work, "add", ".");
    await git(work, "commit", "-m", "mine");

    // Someone else lands two files on main, then the workspace fetches.
    await git(root, "clone", origin, other);
    await writeFile(join(other, "theirs1.txt"), "x\n");
    await writeFile(join(other, "a.txt"), "changed upstream\n");
    await git(other, "add", ".");
    await git(other, "commit", "-m", "theirs");
    await git(other, "push", "origin", "main");
    await git(work, "fetch", "origin");

    const comparison = await createGitCliRepo().getBranchComparison(work);
    assert.deepEqual(comparison.changes.map((change) => change.path).sort(), ["mine.txt"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
