// Run with: pnpm exec tsx --tsconfig packages/services/tsconfig.json --test packages/services/test/gitBranchComparisonDefaultBase.row2067.test.ts
// specs/location-strip.md "Base of a published branch" (row 2067): a published feature branch tracks its own
// remote ref, so the comparison also names the remote's default branch and the commits beyond it.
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

async function fixture(run: (work: string) => Promise<void>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-default-base-")));
  try {
    const origin = join(root, "origin.git");
    const work = join(root, "work");
    await git(root, "init", "--bare", "-b", "main", origin);
    await git(root, "clone", origin, work);
    await writeFile(join(work, "a.txt"), "one\n");
    await git(work, "add", ".");
    await git(work, "commit", "-m", "base");
    await git(work, "push", "-u", "origin", "main");
    await git(work, "remote", "set-head", "origin", "main");
    await run(work);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("a published feature branch reports the default branch and its commits beyond it", async () => {
  await fixture(async (work) => {
    await git(work, "checkout", "-b", "feature");
    await writeFile(join(work, "f.txt"), "f\n");
    await git(work, "add", ".");
    await git(work, "commit", "-m", "f1");
    await writeFile(join(work, "g.txt"), "g\n");
    await git(work, "add", ".");
    await git(work, "commit", "-m", "f2");
    await git(work, "push", "-u", "origin", "feature");
    const comparison = await createGitCliRepo().getBranchComparison(work);
    assert.equal(comparison.baseRef, "origin/feature", "the upstream is the branch's own remote ref");
    assert.equal(comparison.changes.length, 0, "nothing beyond its own upstream");
    assert.deepEqual(comparison.defaultBase, { ref: "origin/main", commitsAhead: 2 });
  });
});

test("a branch tracking the default branch keeps that as its base and adds no default base", async () => {
  await fixture(async (work) => {
    await git(work, "checkout", "-b", "feature");
    await git(work, "branch", "--set-upstream-to=origin/main");
    await writeFile(join(work, "f.txt"), "f\n");
    await git(work, "add", ".");
    await git(work, "commit", "-m", "f1");
    const comparison = await createGitCliRepo().getBranchComparison(work);
    assert.equal(comparison.baseRef, "origin/main");
    assert.equal(comparison.defaultBase, undefined);
  });
});

test("the default branch itself has no default base to open a pull request against", async () => {
  await fixture(async (work) => {
    const comparison = await createGitCliRepo().getBranchComparison(work);
    assert.equal(comparison.baseRef, "origin/main");
    assert.equal(comparison.defaultBase, null);
  });
});

test("without a remote default branch ref the base is null, not a guess", async () => {
  await fixture(async (work) => {
    await git(work, "checkout", "-b", "feature");
    await git(work, "push", "-u", "origin", "feature");
    await git(work, "remote", "set-head", "origin", "--delete");
    await git(work, "update-ref", "-d", "refs/remotes/origin/main");
    const comparison = await createGitCliRepo().getBranchComparison(work);
    assert.equal(comparison.defaultBase, null);
  });
});
