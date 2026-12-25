// Git branch stack graph and restacks against isolated real repositories. No user repository is touched.
import assert from "node:assert/strict";
import { readFile, readdir, writeFile } from "node:fs/promises";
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

async function fixture(options: { conflict?: boolean } = {}) {
  const dir = await makeTempDir("orvlet-git-stacks-");
  const repo = await initRepo(join(dir.path, "repo"));
  const dataRoot = join(dir.path, "host-data");
  const store = createGitBranchStackStore(() => dataRoot);
  const base = await commitFiles(repo, "base", { "shared.txt": "base\n" });
  await git(repo, "switch", "-q", "-c", "feature");
  const featureHead = await commitFiles(repo, "feature change", {
    "shared.txt": options.conflict ? "feature\n" : "base\n",
    "feature.txt": "feature\n",
  });
  await git(repo, "switch", "-q", "main");
  const parentHead = await commitFiles(repo, "parent change", {
    "shared.txt": options.conflict ? "parent\n" : "base\n",
    "parent.txt": "parent\n",
  });
  const service = createGitService({ branchStackStore: store });
  await service.setBranchStackParent({
    workspacePath: repo,
    branch: "feature",
    parentBranch: "main",
    expectedHeadCommitId: featureHead,
    expectedParentHeadCommitId: parentHead,
  });
  return { dir, repo, dataRoot, store, service, base, featureHead, parentHead };
}

test("parent links are explicit, isolated by remote workspace identity and refuse cycles", async () => {
  const f = await fixture();
  try {
    const linked = await f.service.getBranchStackState({ workspacePath: f.repo });
    assert.equal(
      linked.branches.find((branch) => branch.branch === "feature")?.parentBranch,
      "main",
    );
    const isolated = await f.service.getBranchStackState({
      workspacePath: f.repo,
      workspaceIdentity: "remote-workspace-B",
    });
    assert.equal(
      isolated.branches.find((branch) => branch.branch === "feature")?.parentBranch,
      null,
    );
    await assert.rejects(
      f.service.setBranchStackParent({
        workspacePath: f.repo,
        branch: "main",
        parentBranch: "feature",
        expectedHeadCommitId: f.parentHead,
        expectedParentHeadCommitId: f.featureHead,
      }),
      /cycle/u,
    );

    const recordDir = join(f.dataRoot, "git-branch-stacks", "v1");
    const records = await readdir(recordDir);
    assert.equal(records.length, 1);
    const contents = await readFile(join(recordDir, records[0]!), "utf8");
    assert.doesNotMatch(contents, /remote-workspace|orvlet-git-stacks/u);
  } finally {
    await f.dir.cleanup();
  }
});

test("preview orders explicit descendants, then refuses stale plans and dirty checked-out children", async () => {
  const f = await fixture();
  try {
    const plan = await f.service.previewBranchStackRestack({
      workspacePath: f.repo,
      rootBranch: "main",
    });
    assert.deepEqual(
      plan.steps.map((step) => step.branch),
      ["feature"],
    );
    assert.equal(plan.steps[0]?.baseCommitId, f.base);
    assert.deepEqual(
      plan.steps[0]?.commits.map((commit) => commit.subject),
      ["feature change"],
    );
    await commitFiles(f.repo, "move parent", { "later.txt": "later\n" });
    await assert.rejects(
      f.service.startBranchStackRestack({ workspacePath: f.repo, plan, confirmed: true }),
      /changed since the preview/u,
    );
    assert.equal(
      await git(f.repo, "for-each-ref", "--format=%(objectname)", "refs/orvlet/backups/stack-"),
      "",
    );

    const dirty = await makeTempDir("orvlet-git-stacks-dirty-");
    try {
      await git(f.repo, "worktree", "add", "-q", dirty.path, "feature");
      await writeRepoFile(dirty.path, "feature.txt", "uncommitted\n");
      await assert.rejects(
        f.service.previewBranchStackRestack({ workspacePath: f.repo, rootBranch: "main" }),
        /Commit or stash changes/u,
      );
    } finally {
      await git(f.repo, "worktree", "remove", "--force", dirty.path).catch(() => undefined);
      await dirty.cleanup();
    }
  } finally {
    await f.dir.cleanup();
  }
});

test("a child with no commits after its saved base moves to the updated parent", async () => {
  const dir = await makeTempDir("orvlet-git-stacks-empty-child-");
  const repo = await initRepo(join(dir.path, "repo"));
  try {
    const base = await commitFiles(repo, "base", { "base.txt": "base\n" });
    await git(repo, "switch", "-q", "-c", "empty-child");
    await git(repo, "switch", "-q", "main");
    const parent = await commitFiles(repo, "parent moved", { "parent.txt": "parent\n" });
    const service = createGitService({
      branchStackStore: createGitBranchStackStore(() => join(dir.path, "host-data")),
    });
    await service.setBranchStackParent({
      workspacePath: repo,
      branch: "empty-child",
      parentBranch: "main",
      expectedHeadCommitId: base,
      expectedParentHeadCommitId: parent,
    });
    const plan = await service.previewBranchStackRestack({
      workspacePath: repo,
      rootBranch: "main",
    });
    assert.deepEqual(plan.steps[0]?.commits, []);
    const result = await service.startBranchStackRestack({
      workspacePath: repo,
      plan,
      confirmed: true,
    });
    assert.equal(result.status, "completed", result.message);
    assert.equal(await git(repo, "rev-parse", "empty-child"), parent);
  } finally {
    await dir.cleanup();
  }
});

test("an ignored file colliding with a no-commit restack is preserved when Git refuses checkout", async () => {
  const dir = await makeTempDir("orvlet-git-stacks-ignored-collision-");
  const repo = await initRepo(join(dir.path, "repo"));
  const collisionPath = "parent-only.txt";
  const sentinel = "local ignored data that must survive\n";
  try {
    const base = await commitFiles(repo, "base", {
      ".gitignore": `${collisionPath}\n`,
      "base.txt": "base\n",
    });
    await git(repo, "switch", "-q", "-c", "empty-child");
    await git(repo, "switch", "-q", "main");
    await writeRepoFile(repo, collisionPath, "parent tracked content\n");
    await git(repo, "add", "-f", collisionPath);
    await git(repo, "commit", "-q", "-m", "parent adds ignored path");
    const parent = await git(repo, "rev-parse", "HEAD");
    const childWorktree = join(dir.path, "empty-child-worktree");
    await git(repo, "worktree", "add", "-q", childWorktree, "empty-child");
    const service = createGitService({
      branchStackStore: createGitBranchStackStore(() => join(dir.path, "host-data")),
    });
    await service.setBranchStackParent({
      workspacePath: repo,
      branch: "empty-child",
      parentBranch: "main",
      expectedHeadCommitId: base,
      expectedParentHeadCommitId: parent,
    });

    const plan = await service.previewBranchStackRestack({
      workspacePath: repo,
      rootBranch: "main",
    });
    assert.deepEqual(plan.steps[0]?.commits, []);
    await writeRepoFile(childWorktree, collisionPath, sentinel);
    assert.equal(await git(childWorktree, "status", "--porcelain=v1", "--untracked-files=all"), "");

    const result = await service.startBranchStackRestack({
      workspacePath: repo,
      plan,
      confirmed: true,
    });

    assert.equal(result.status, "recovery-required");
    assert.equal(await readFile(join(childWorktree, collisionPath), "utf8"), sentinel);
    assert.equal(await git(repo, "rev-parse", "refs/heads/empty-child"), base);
    assert.equal(await git(childWorktree, "rev-parse", "HEAD"), base);
    assert.equal(await git(childWorktree, "branch", "--show-current"), "empty-child");
    assert.equal(await git(childWorktree, "status", "--short", "--ignored"), `!! ${collisionPath}`);
    assert.equal(result.currentWorktreePath, childWorktree);
    const backup = result.backups.find((entry) => entry.branch === "empty-child");
    assert.ok(backup);
    assert.equal(backup.commitId, base);
    assert.equal(await git(repo, "rev-parse", backup.ref), base);
    const worktrees = await git(repo, "worktree", "list", "--porcelain");
    assert.ok(
      worktrees.includes(`worktree ${childWorktree}\nHEAD ${base}\nbranch refs/heads/empty-child`),
    );
  } finally {
    await dir.cleanup();
  }
});

test("real Git conflict resolution continues a restack after create-only backups", async () => {
  const f = await fixture({ conflict: true });
  try {
    const featureWorktree = join(f.dir.path, "feature-worktree");
    await git(f.repo, "worktree", "add", "-q", featureWorktree, "feature");
    const plan = await f.service.previewBranchStackRestack({
      workspacePath: f.repo,
      rootBranch: "main",
    });
    const stopped = await f.service.startBranchStackRestack({
      workspacePath: f.repo,
      plan,
      confirmed: true,
    });
    assert.equal(stopped.status, "conflicts");
    assert.deepEqual(stopped.conflictedPaths, ["shared.txt"]);
    assert.ok(stopped.currentWorktreePath);
    assert.equal(
      stopped.currentWorktreePath!.startsWith(f.repo),
      false,
      "the operation worktree is outside the checkout",
    );
    assert.notEqual(stopped.currentWorktreePath, featureWorktree);
    assert.equal(await git(f.repo, "rev-parse", "feature"), f.featureHead);
    assert.equal(await git(f.repo, "rev-parse", stopped.backups[0]!.ref), f.featureHead);

    await writeRepoFile(stopped.currentWorktreePath!, "shared.txt", "resolved\n");
    await git(stopped.currentWorktreePath!, "add", "shared.txt");
    const completed = await f.service.controlBranchStackRestack({
      workspacePath: f.repo,
      operationId: stopped.operationId,
      action: "continue",
      confirmed: true,
    });
    assert.equal(completed.status, "completed", completed.message);
    assert.equal(await git(f.repo, "show", "feature:shared.txt"), "resolved");
    assert.deepEqual(
      await git(f.repo, "log", "--format=%s", "feature").then((value) => value.split("\n")),
      ["feature change", "parent change", "base"],
    );
  } finally {
    await f.dir.cleanup();
  }
});

test("a paused Git rebase is read after service recreation and can be aborted safely", async () => {
  const f = await fixture({ conflict: true });
  try {
    const featureWorktree = join(f.dir.path, "feature-worktree");
    await git(f.repo, "worktree", "add", "-q", featureWorktree, "feature");
    const ignoredParentPath = "parent.txt";
    const sentinel = "ignored data must survive rebase abort\n";
    const excludePath = await git(
      featureWorktree,
      "rev-parse",
      "--path-format=absolute",
      "--git-path",
      "info/exclude",
    );
    await writeFile(excludePath, `${await readFile(excludePath, "utf8")}\n${ignoredParentPath}\n`);
    await writeRepoFile(featureWorktree, ignoredParentPath, sentinel);
    assert.equal(
      await git(featureWorktree, "status", "--porcelain=v1", "--untracked-files=all"),
      "",
    );
    assert.equal(await git(featureWorktree, "check-ignore", ignoredParentPath), ignoredParentPath);
    const plan = await f.service.previewBranchStackRestack({
      workspacePath: f.repo,
      rootBranch: "main",
    });
    const stopped = await f.service.startBranchStackRestack({
      workspacePath: f.repo,
      plan,
      confirmed: true,
    });
    assert.equal(stopped.status, "conflicts");
    const records = await readdir(join(f.dataRoot, "git-branch-stacks", "v1"));
    const persisted = JSON.parse(
      await readFile(join(f.dataRoot, "git-branch-stacks", "v1", records[0]!), "utf8"),
    ) as {
      operation: {
        plan: { steps: Array<{ worktreePath: string | null }> };
        worktreePath: string | null;
      };
    };
    assert.equal(persisted.operation.plan.steps[0]?.worktreePath, null);
    assert.equal(persisted.operation.worktreePath, null);
    assert.doesNotMatch(
      JSON.stringify(persisted),
      new RegExp(f.repo.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), "u"),
    );

    const restarted = createGitService({
      branchStackStore: createGitBranchStackStore(() => f.dataRoot),
    });
    const state = await restarted.getBranchStackState({ workspacePath: f.repo });
    assert.equal(state.operation?.status, "conflicts");
    assert.equal(state.operation?.currentBranch, "feature");
    assert.equal(state.operation?.currentWorktreePath, stopped.currentWorktreePath);
    assert.notEqual(stopped.currentWorktreePath, featureWorktree);
    const aborted = await restarted.controlBranchStackRestack({
      workspacePath: f.repo,
      operationId: stopped.operationId,
      action: "abort",
      confirmed: true,
    });
    assert.equal(aborted.status, "aborted");
    assert.equal(await git(f.repo, "rev-parse", "feature"), f.featureHead);
    assert.equal(await git(f.repo, "rev-parse", stopped.backups[0]!.ref), f.featureHead);
    assert.equal(await readFile(join(featureWorktree, ignoredParentPath), "utf8"), sentinel);
    assert.equal(await git(featureWorktree, "rev-parse", "HEAD"), f.featureHead);
    assert.equal(await git(featureWorktree, "branch", "--show-current"), "feature");
    assert.equal(
      await git(featureWorktree, "status", "--short", "--ignored"),
      `!! ${ignoredParentPath}`,
    );
    assert.equal(aborted.cleanupWorktrees[0]?.path, stopped.currentWorktreePath);
  } finally {
    await f.dir.cleanup();
  }
});
