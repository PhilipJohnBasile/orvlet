// Update from base (specs/worktrees.md, "Update from base") with real temporary repositories and a
// local bare "origin" (no network): the suggested base, fetch then merge, rebase, up to date,
// refusals (uncommitted changes, detached HEAD, option-like refs, a failed fetch), a conflict left in
// progress with its files, abort, and that nothing is ever pushed.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createGitBaseSyncService, isAcceptableBaseRef } from "../src/git/baseSync.js";

const execFileAsync = promisify(execFile);
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
};

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd, env: GIT_ENV });
  return stdout;
}

async function configure(repo: string): Promise<void> {
  await git(repo, "config", "user.name", "Test");
  await git(repo, "config", "user.email", "test@example.invalid");
  await git(repo, "config", "commit.gpgsign", "false");
}

async function commitFile(repo: string, name: string, content: string, message: string): Promise<void> {
  await writeFile(join(repo, name), content);
  await git(repo, "add", name);
  await git(repo, "commit", "-q", "-m", message);
}

interface Repos {
  origin: string;
  work: string;
  other: string;
}

/** origin (bare) with main; `work` clones it on branch task; `other` pushes new commits to origin main. */
async function withRepos(run: (repos: Repos) => Promise<void>): Promise<void> {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-base-sync-")));
  const origin = join(base, "origin.git");
  const seed = join(base, "seed");
  const work = join(base, "work");
  const other = join(base, "other");
  try {
    await git(base, "init", "-q", "--bare", "-b", "main", origin);
    await mkdir(seed);
    await git(seed, "init", "-q", "-b", "main");
    await configure(seed);
    await commitFile(seed, "shared.txt", "one\ntwo\nthree\n", "initial");
    await git(seed, "remote", "add", "origin", origin);
    await git(seed, "push", "-q", "origin", "main");
    await git(base, "clone", "-q", origin, work);
    await configure(work);
    await git(work, "switch", "-q", "-c", "task");
    await git(base, "clone", "-q", origin, other);
    await configure(other);
    await run({ origin, work, other });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

async function originBranches(origin: string): Promise<string[]> {
  return (await git(origin, "for-each-ref", "--format=%(refname)", "refs/heads")).split("\n").filter(Boolean);
}

test("base refs that look like options or carry control characters are refused", () => {
  assert.equal(isAcceptableBaseRef("origin/main"), true);
  assert.equal(isAcceptableBaseRef("--upload-pack=touch /tmp/x"), false);
  assert.equal(isAcceptableBaseRef("main\nx"), false);
  assert.equal(isAcceptableBaseRef("  "), false);
});

test("suggests the remote default branch, fetches it and merges it into the task branch without pushing", async () => {
  await withRepos(async ({ origin, work, other }) => {
    const service = createGitBaseSyncService();
    await commitFile(work, "task.txt", "task work\n", "task change");
    await commitFile(other, "upstream.txt", "new upstream\n", "upstream change");
    await git(other, "push", "-q", "origin", "main");

    const state = await service.getState({ workspacePath: work });
    assert.equal(state.branch, "task");
    assert.equal(state.suggestedBaseRef, "origin/main");
    assert.ok(state.candidates.includes("main"));
    assert.equal(state.operationInProgress, null);

    const result = await service.sync({ workspacePath: work, baseRef: "origin/main", mode: "merge" });
    assert.equal(result.status, "updated", JSON.stringify(result));
    assert.equal(result.fetched, true);
    assert.equal(result.incomingCommits, 1);
    assert.match(result.message, /Merged 1 commit from origin\/main into task/u);
    assert.equal(await readFile(join(work, "upstream.txt"), "utf8"), "new upstream\n");
    assert.equal(await readFile(join(work, "task.txt"), "utf8"), "task work\n");
    assert.match(await git(work, "log", "-1", "--format=%s"), /Merge origin\/main into task/u);
    assert.deepEqual(await originBranches(origin), ["refs/heads/main"], "nothing was pushed");

    const again = await service.sync({ workspacePath: work, baseRef: "origin/main", mode: "merge" });
    assert.equal(again.status, "up-to-date");
  });
});

test("rebases the task branch onto the base", async () => {
  await withRepos(async ({ origin, work, other }) => {
    const service = createGitBaseSyncService();
    await commitFile(work, "task.txt", "task work\n", "task change");
    await commitFile(other, "upstream.txt", "new upstream\n", "upstream change");
    await git(other, "push", "-q", "origin", "main");
    const result = await service.sync({ workspacePath: work, baseRef: "origin/main", mode: "rebase" });
    assert.equal(result.status, "updated", JSON.stringify(result));
    assert.equal(result.operation, "rebase");
    const subjects = (await git(work, "log", "--format=%s")).trim().split("\n");
    assert.deepEqual(subjects, ["task change", "upstream change", "initial"], "linear history, no merge commit");
    assert.deepEqual(await originBranches(origin), ["refs/heads/main"]);
  });
});

test("refuses with uncommitted changes, a detached HEAD, the current branch as base and a failed fetch", async () => {
  await withRepos(async ({ work }) => {
    const service = createGitBaseSyncService();
    await writeFile(join(work, "shared.txt"), "edited\n");
    const dirty = await service.sync({ workspacePath: work, baseRef: "origin/main", mode: "merge" });
    assert.equal(dirty.status, "refused");
    assert.match(dirty.message, /uncommitted changes/u);
    await git(work, "checkout", "-q", "--", "shared.txt");

    const self = await service.sync({ workspacePath: work, baseRef: "task", mode: "merge" });
    assert.equal(self.status, "refused");

    const option = await service.sync({ workspacePath: work, baseRef: "--upload-pack=x", mode: "merge" });
    assert.equal(option.status, "refused");
    assert.match(option.message, /not a valid base branch/u);

    await git(work, "remote", "set-url", "origin", join(work, "missing-remote.git"));
    const noFetch = await service.sync({ workspacePath: work, baseRef: "origin/main", mode: "merge" });
    assert.equal(noFetch.status, "refused");
    assert.match(noFetch.message, /Could not fetch main from origin\. Nothing was changed\./u);
    // Without fetching, the local copy of origin/main is used.
    const offline = await service.sync({ workspacePath: work, baseRef: "origin/main", mode: "merge", fetch: false });
    assert.equal(offline.status, "up-to-date");

    await git(work, "checkout", "-q", "--detach");
    const detached = await service.sync({ workspacePath: work, baseRef: "origin/main", mode: "merge" });
    assert.equal(detached.status, "refused");
    assert.match(detached.message, /detached/u);
  });
});

test("a conflict stops with its files and stays in progress until the user aborts", async () => {
  await withRepos(async ({ origin, work, other }) => {
    const service = createGitBaseSyncService();
    await commitFile(work, "shared.txt", "one\nTASK\nthree\n", "task edit");
    await commitFile(other, "shared.txt", "one\nUPSTREAM\nthree\n", "upstream edit");
    await git(other, "push", "-q", "origin", "main");

    for (const mode of ["merge", "rebase"] as const) {
      const result = await service.sync({ workspacePath: work, baseRef: "origin/main", mode });
      assert.equal(result.status, "conflict", JSON.stringify(result));
      assert.equal(result.operation, mode);
      assert.deepEqual(result.conflictedPaths, ["shared.txt"]);
      const state = await service.getState({ workspacePath: work });
      assert.equal(state.operationInProgress, mode);
      assert.deepEqual(state.conflictedPaths, ["shared.txt"]);
      const blocked = await service.sync({ workspacePath: work, baseRef: "origin/main", mode });
      assert.equal(blocked.status, "refused");
      assert.match(blocked.message, /already in progress/u);

      const aborted = await service.abort({ workspacePath: work });
      assert.deepEqual(aborted, { aborted: true, operation: mode, message: `Aborted the ${mode}.` });
      assert.equal(await readFile(join(work, "shared.txt"), "utf8"), "one\nTASK\nthree\n");
    }
    assert.deepEqual(await service.abort({ workspacePath: work }), {
      aborted: false,
      operation: null,
      message: "No merge or rebase is in progress.",
    });
    assert.deepEqual(await originBranches(origin), ["refs/heads/main"]);
  });
});
