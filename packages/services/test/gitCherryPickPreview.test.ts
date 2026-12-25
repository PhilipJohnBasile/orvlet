// Cherry-pick dry run and cherry-pick against real repositories
// (specs/git-conflict-preview.md, "Cherry-pick dry run").
import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createGitService } from "../src/git/gitService.js";
import { commitFiles, git, initRepo, makeTempDir, useFixtureGitEnvironment, writeRepoFile } from "./fixtures/gitRepoFixture.js";

const restoreEnv = useFixtureGitEnvironment();
test.after(restoreEnv);

async function objectInventory(repo: string): Promise<string> {
  const objects = join(repo, ".git", "objects");
  const entries = await readdir(objects, { recursive: true });
  return entries.sort().join("\n");
}

async function fixture() {
  const dir = await makeTempDir("orvlet-cherry-pick-");
  const repo = await initRepo(join(dir.path, "repo"));
  await commitFiles(repo, "base", { "a.txt": "a\n", "b.txt": "b\n" });
  await git(repo, "checkout", "-q", "-b", "feature");
  const clean1 = await commitFiles(repo, "feature b", { "b.txt": "b feature\n" });
  const clean2 = await commitFiles(repo, "feature c", { "c.txt": "c\n" });
  const conflicting = await commitFiles(repo, "feature a", { "a.txt": "a feature\n" });
  await git(repo, "checkout", "-q", "main");
  await commitFiles(repo, "main a", { "a.txt": "a main\n" });
  return { dir, repo, clean1, clean2, conflicting, service: createGitService() };
}

test("a clean multi-commit preview leaves the repository untouched and the cherry-pick then applies", async () => {
  const { dir, repo, clean1, clean2, service } = await fixture();
  try {
    const head = await git(repo, "rev-parse", "HEAD");
    const before = await objectInventory(repo);
    const status = await git(repo, "status", "--porcelain");
    const preview = await service.previewCherryPick({ workspacePath: repo, headCommitId: head, commits: [clean1, clean2] });
    assert.equal(preview.status, "clean", preview.reason);
    assert.deepEqual(preview.steps.map((step) => step.status), ["clean", "clean"]);
    assert.equal(await objectInventory(repo), before, "no object was written to the user's repository");
    assert.equal(await git(repo, "status", "--porcelain"), status);
    assert.equal(await git(repo, "rev-parse", "HEAD"), head);

    const picked = await service.cherryPickCommits({ workspacePath: repo, expectedHead: head, commits: [clean1, clean2], confirmed: true });
    assert.equal(picked.status, "completed", picked.message);
    assert.equal(await git(repo, "rev-parse", picked.backupRef), head);
    assert.equal(await git(repo, "log", "-2", "--format=%s"), "feature c\nfeature b");
    assert.match(await git(repo, "log", "-1", "--format=%B"), /cherry picked from commit/u);
  } finally {
    await dir.cleanup();
  }
});

test("a conflict at a later step is reported with its path; stale HEAD, merges and a dirty cherry-pick are refused", async () => {
  const { dir, repo, clean1, conflicting, service } = await fixture();
  try {
    const head = await git(repo, "rev-parse", "HEAD");
    const preview = await service.previewCherryPick({ workspacePath: repo, headCommitId: head, commits: [clean1, conflicting, clean1] });
    assert.equal(preview.status, "conflicts");
    assert.deepEqual(preview.steps.map((step) => step.status), ["clean", "conflicts", "not-computed"]);
    assert.deepEqual(preview.steps[1]!.conflicts, ["a.txt"]);
    assert.ok(preview.steps[1]!.messages.some((message) => /CONFLICT/u.test(message.text)));

    const stale = await service.previewCherryPick({ workspacePath: repo, headCommitId: clean1, commits: [clean1] });
    assert.equal(stale.status, "stale");

    await git(repo, "merge", "-q", "--no-ff", "-m", "merge feature", "feature", "-X", "ours");
    const mergeCommit = await git(repo, "rev-parse", "HEAD");
    const refused = await service.previewCherryPick({ workspacePath: repo, headCommitId: mergeCommit, commits: [mergeCommit] });
    assert.equal(refused.status, "unsupported");

    await writeRepoFile(repo, "b.txt", "dirty\n");
    await assert.rejects(
      service.cherryPickCommits({ workspacePath: repo, expectedHead: mergeCommit, commits: [clean1], confirmed: true }),
      /Commit or stash/u,
    );
  } finally {
    await dir.cleanup();
  }
});

test("a cherry-pick that stops on a conflict can be aborted through the operation controls", async () => {
  const { dir, repo, conflicting, service } = await fixture();
  try {
    const head = await git(repo, "rev-parse", "HEAD");
    const picked = await service.cherryPickCommits({ workspacePath: repo, expectedHead: head, commits: [conflicting], confirmed: true });
    assert.equal(picked.status, "conflicts");
    assert.deepEqual(picked.conflictedPaths, ["a.txt"]);
    const state = await service.getConflictState({ workspacePath: repo });
    assert.equal(state.operation, "cherry-pick");
    const aborted = await service.controlGitOperation({ workspacePath: repo, operation: "cherry-pick", action: "abort", confirmed: true });
    assert.equal(aborted.status, "aborted");
    assert.equal(await git(repo, "rev-parse", "HEAD"), head);
    assert.equal(await git(repo, "status", "--porcelain"), "");
  } finally {
    await dir.cleanup();
  }
});
