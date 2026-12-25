// Ignored paths are exercised against isolated real Git worktrees and must survive refusals.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createGitService } from "../src/git/gitService.js";
import { createGitBranchStackStore } from "../src/git/branchStackStore.js";
import {
  commitFiles,
  git,
  initRepo,
  makeTempDir,
  useFixtureGitEnvironment,
  writeRepoFile,
} from "./fixtures/gitRepoFixture.js";

const restoreEnv = useFixtureGitEnvironment();
test.after(restoreEnv);

test("a committed-child rebase publishes safely and preserves ignored collisions through recovery", async () => {
  const dir = await makeTempDir("orvlet-git-stacks-rebase-ignored-collision-");
  const repo = await initRepo(join(dir.path, "repo"));
  const collisionPath = "parent-only.txt";
  const sentinel = "ignored user data survives rebase publication refusal\n";
  try {
    await commitFiles(repo, "base", {
      ".gitignore": `${collisionPath}\n`,
      "base.txt": "base\n",
    });
    await git(repo, "switch", "-q", "-c", "feature");
    const featureHead = await commitFiles(repo, "feature commit", {
      "base.txt": "feature change\n",
    });
    await git(repo, "switch", "-q", "main");
    await writeRepoFile(repo, collisionPath, "parent tracked content\n");
    await git(repo, "add", "-f", collisionPath);
    await git(repo, "commit", "-q", "-m", "parent adds ignored path");
    const parentHead = await git(repo, "rev-parse", "HEAD");
    const childWorktree = join(dir.path, "feature-worktree");
    await git(repo, "worktree", "add", "-q", childWorktree, "feature");
    await writeRepoFile(childWorktree, collisionPath, sentinel);
    const service = createGitService({
      branchStackStore: createGitBranchStackStore(() => join(dir.path, "host-data")),
    });
    await service.setBranchStackParent({
      workspacePath: repo,
      branch: "feature",
      parentBranch: "main",
      expectedHeadCommitId: featureHead,
      expectedParentHeadCommitId: parentHead,
    });

    const plan = await service.previewBranchStackRestack({
      workspacePath: repo,
      rootBranch: "main",
    });
    assert.equal(plan.steps[0]?.commits.length, 1);
    assert.equal(await git(childWorktree, "status", "--porcelain=v1", "--untracked-files=all"), "");

    const stopped = await service.startBranchStackRestack({
      workspacePath: repo,
      plan,
      confirmed: true,
    });

    assert.equal(stopped.status, "recovery-required");
    assert.notEqual(stopped.currentWorktreePath, childWorktree);
    assert.equal(await readFile(join(childWorktree, collisionPath), "utf8"), sentinel);
    assert.equal(await git(repo, "rev-parse", "refs/heads/feature"), featureHead);
    assert.equal(await git(childWorktree, "rev-parse", "HEAD"), featureHead);
    assert.equal(await git(childWorktree, "branch", "--show-current"), "feature");
    assert.equal(await git(childWorktree, "status", "--short", "--ignored"), `!! ${collisionPath}`);
    const backup = stopped.backups.find((entry) => entry.branch === "feature");
    assert.ok(backup);
    assert.equal(await git(repo, "rev-parse", backup.ref), featureHead);

    const aborted = await service.controlBranchStackRestack({
      workspacePath: repo,
      operationId: stopped.operationId,
      action: "abort",
      confirmed: true,
    });
    assert.equal(aborted.status, "aborted");
    assert.equal(await readFile(join(childWorktree, collisionPath), "utf8"), sentinel);
    assert.equal(await git(repo, "rev-parse", "refs/heads/feature"), featureHead);
    assert.equal(await git(childWorktree, "rev-parse", "HEAD"), featureHead);
  } finally {
    await dir.cleanup();
  }
});
