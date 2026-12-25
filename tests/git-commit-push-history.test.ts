// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test tests/git-commit-push-history.test.ts
// Commit, push, branch switch, history and commit diffs through the Host's real git service
// (packages/services createGitService with the git CLI) on a temporary repository whose remote is a
// local bare repository, plus the desktop's commit graph layout over that real history. Git's global
// and system configuration are ignored so the user's settings (signing, hooks) never apply.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { createGitService } from "../packages/services/src/git/gitService.ts";
import { layoutGitGraph } from "../packages/ui/src/git-graph/layout.ts";

const exec = promisify(execFile);
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await exec("git", args, { cwd })).stdout.trim();
}

async function fixture(run: (paths: { work: string; remote: string }) => Promise<void>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-git-flow-")));
  const work = join(root, "work");
  const remote = join(root, "remote.git");
  try {
    await exec("git", ["init", "-q", "--bare", "-b", "main", remote]);
    await exec("git", ["init", "-q", "-b", "main", work]);
    await git(work, "config", "user.name", "Fixture Author");
    await git(work, "config", "user.email", "fixture@example.invalid");
    await git(work, "config", "commit.gpgsign", "false");
    await git(work, "remote", "add", "origin", remote);
    await writeFile(join(work, "README.md"), "# Fixture\n");
    await git(work, "add", ".");
    await git(work, "commit", "-qm", "Initial commit");
    await run({ work, remote });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("commit selected paths, push to a new upstream, then push again", async () => {
  await fixture(async ({ work, remote }) => {
    const service = createGitService();
    try {
      await writeFile(join(work, "app.ts"), "export const answer = 42;\n");
      await writeFile(join(work, "notes.txt"), "not part of this commit\n");
      // The commit dialog stages the selected paths, then commits only them (GitActionMenu).
      await service.stagePaths({ workspacePath: work, paths: ["app.ts"] });
      const committed = await service.commit({
        workspacePath: work,
        message: "Add app\n\nBody line.",
        paths: ["app.ts"],
        stagedOnly: true,
      });
      assert.match(committed.commitHash, /^[0-9a-f]{40}$/u);
      assert.equal(await git(work, "log", "-1", "--format=%s"), "Add app");
      assert.equal(await git(work, "show", "--name-only", "--format=", "HEAD"), "app.ts");
      assert.equal(await git(work, "status", "--porcelain", "--", "notes.txt"), "?? notes.txt", "unselected files stay uncommitted");
      await assert.rejects(service.commit({ workspacePath: work, message: "   ", paths: ["notes.txt"] }), /cannot be empty/u);

      // No upstream yet: push sets it on the remote the branch will track.
      const pushed = await service.push({ workspacePath: work });
      assert.equal(pushed.setUpstream, true);
      assert.equal(pushed.remoteName, "origin");
      assert.equal(pushed.branchName, "main");
      assert.equal(await git(remote, "rev-parse", "main"), committed.commitHash);
      assert.equal(await git(work, "rev-parse", "--abbrev-ref", "main@{upstream}"), "origin/main");

      // A tracked file's unstaged change, committed with "include unstaged" (stagedOnly false).
      await writeFile(join(work, "app.ts"), "export const answer = 43;\n");
      const second = await service.commit({ workspacePath: work, message: "Bump answer", paths: ["app.ts"], stagedOnly: false });
      assert.equal(await git(work, "show", "HEAD:app.ts"), "export const answer = 43;");
      const again = await service.push({ workspacePath: work });
      assert.equal(again.setUpstream, false);
      assert.equal(await git(remote, "rev-parse", "main"), second.commitHash);
    } finally {
      service.disposeAll();
    }
  });
});

test("switch to an existing branch, create a branch, and refuse an invalid name", async () => {
  await fixture(async ({ work }) => {
    const service = createGitService();
    try {
      await git(work, "branch", "feature");
      const switched = await service.switchBranch({ workspacePath: work, targetBranchName: "feature" });
      assert.equal(switched.ok, true, JSON.stringify(switched.issues));
      assert.equal(switched.didChange, true);
      assert.equal(await git(work, "branch", "--show-current"), "feature");
      const same = await service.switchBranch({ workspacePath: work, targetBranchName: "feature" });
      assert.equal(same.didChange, false);

      const created = await service.createBranchAndSwitch({ workspacePath: work, branchName: "topic/one" });
      assert.equal(created.ok, true, JSON.stringify(created.issues));
      assert.equal(created.created, true);
      assert.equal(await git(work, "branch", "--show-current"), "topic/one");
      const branches = await service.getLocalBranches({ workspacePath: work });
      assert.deepEqual(
        branches.branches.map((branch: { name: string }) => branch.name).sort(),
        ["feature", "main", "topic/one"],
      );

      const invalid = await service.switchBranch({ workspacePath: work, targetBranchName: "   " });
      assert.equal(invalid.ok, false);
      assert.equal(await git(work, "branch", "--show-current"), "topic/one");
    } finally {
      service.disposeAll();
    }
  });
});

test("history lists commits with refs and parents, pages, lays out a merge, and shows a commit's diff", async () => {
  await fixture(async ({ work }) => {
    const service = createGitService();
    try {
      await git(work, "switch", "-qc", "feature");
      await writeFile(join(work, "feature.txt"), "one\ntwo\n");
      await git(work, "add", ".");
      await git(work, "commit", "-qm", "Feature work");
      await git(work, "switch", "-q", "main");
      await writeFile(join(work, "README.md"), "# Fixture\n\nMain line.\n");
      await git(work, "commit", "-qam", "Main work");
      await git(work, "merge", "-q", "--no-ff", "feature", "-m", "Merge feature");
      await git(work, "tag", "v1");

      const graph = await service.getCommitGraph({ workspacePath: work, maxCount: 10 });
      assert.equal(graph.hasMore, false);
      const subjects = graph.commits.map((commit) => commit.subject);
      assert.equal(subjects[0], "Merge feature");
      assert.deepEqual([...subjects].sort(), ["Feature work", "Initial commit", "Main work", "Merge feature"]);
      const merge = graph.commits[0]!;
      assert.equal(merge.parents.length, 2);
      assert.ok(merge.refs.some((ref) => ref.name === "v1" && ref.kind === "tag"), JSON.stringify(merge.refs));
      assert.ok(merge.refs.some((ref) => ref.kind === "head"), JSON.stringify(merge.refs));
      assert.equal(merge.authorName, "Fixture Author");

      const firstPage = await service.getCommitGraph({ workspacePath: work, maxCount: 2 });
      const secondPage = await service.getCommitGraph({ workspacePath: work, maxCount: 2, skip: 2 });
      assert.equal(firstPage.hasMore, true);
      assert.equal(secondPage.hasMore, false);
      assert.deepEqual(
        [...firstPage.commits, ...secondPage.commits].map((commit) => commit.hash),
        graph.commits.map((commit) => commit.hash),
      );

      // The graph pane's layout: the merge's second parent is drawn in another lane.
      const layout = layoutGitGraph(graph.commits);
      assert.equal(layout.rows.length, 4);
      assert.ok(layout.laneCount >= 2);
      const lanes = new Map(layout.rows.map((row) => [row.commit.subject, row.laneIndex]));
      assert.notEqual(lanes.get("Feature work"), lanes.get("Main work"));
      assert.equal(lanes.get("Merge feature"), lanes.get("Initial commit"));
      assert.ok(layout.edges.length >= 4, "every parent link is drawn");

      // A commit's diff (the per-file patches the commit detail shows).
      const featureCommit = graph.commits.find((commit) => commit.subject === "Feature work")!;
      const diff = await service.getRevisionReviewDiff({ workspacePath: work, target: featureCommit.hash });
      assert.equal(diff.files.length, 1);
      assert.equal(diff.files[0]!.path, "feature.txt");
      assert.match(diff.files[0]!.patch, /\+one\n\+two/u);
      assert.equal(await readFile(join(work, "feature.txt"), "utf8"), "one\ntwo\n");
    } finally {
      service.disposeAll();
    }
  });
});
