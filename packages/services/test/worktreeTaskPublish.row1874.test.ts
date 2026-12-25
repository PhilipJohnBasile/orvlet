// Row 1874 (specs/auto-commit.md, "Worktree tasks"): with "Finish worktree tasks with a draft pull
// request" on, a successful turn in an Orvlet-managed worktree is committed, its branch is pushed to
// the remote (a local bare repository) and a draft pull request is opened through the GitHub service
// (a recording fake; no network). Turn events are the engine's own, like the automatic-commit tests.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import type { GitHubPullRequest } from "@orvlet/shared";
import { createAutoCommitEngine, createAutoCommitStore } from "../src/git/autoCommitService.js";
import { createGitCommandProvider } from "../src/git/providers/gitCommandProvider.js";
import { createGitWorktreeService } from "../src/git/worktreeService.js";
import { createWorktreeTaskPublisher } from "../src/git/worktreeTaskPublisher.js";
import { commitFiles, git, initRepo, log, makeTempDir, useFixtureGitEnvironment } from "./fixtures/gitRepoFixture.js";

function fakeGitHub() {
  const created: Array<{ workspacePath: string; title: string; body: string; base: string; draft: boolean }> = [];
  let open: GitHubPullRequest | null = null;
  return {
    created,
    github: {
      async getPullRequest() {
        return { ok: true as const, value: open };
      },
      async createPullRequest(request: { workspacePath: string; title: string; body: string; base: string; draft: boolean }) {
        created.push(request);
        open = {
          number: 7,
          title: request.title,
          state: "open",
          isDraft: request.draft,
          url: "https://github.example.invalid/o/r/pull/7",
          baseRefName: request.base,
          headRefName: "orvlet/x",
          author: null,
          reviewDecision: null,
          mergeable: null,
          updatedAt: null,
        };
        return { ok: true as const, value: open };
      },
    },
  };
}

async function fixture(t: test.TestContext) {
  const restore = useFixtureGitEnvironment();
  const temp = await makeTempDir("orvlet-worktree-publish-");
  t.after(async () => {
    restore();
    await temp.cleanup();
  });
  const repo = await initRepo(join(temp.path, "repo"));
  await git(repo, "config", "commit.gpgsign", "false");
  await commitFiles(repo, "initial", { "src/a.ts": "export const a = 1;\n" });
  const origin = join(temp.path, "origin.git");
  await git(temp.path, "init", "-q", "--bare", "-b", "main", origin);
  await git(repo, "remote", "add", "origin", origin);
  await git(repo, "push", "-q", "-u", "origin", "main");
  await git(repo, "fetch", "-q", "origin");
  const worktrees = createGitWorktreeService({ managedRoot: () => join(temp.path, "data", "worktrees") });
  const worktree = await worktrees.create({ workspacePath: repo, title: "Raise a", taskId: "raise-a", baseRef: "origin/main" });
  const store = createAutoCommitStore(join(temp.path, "data", "auto-commit.json"));
  return { temp, repo, origin, worktrees, worktree, store };
}

test("row 1874: a worktree task's successful turn is committed, pushed and opened as a draft pull request", async (t) => {
  const { repo, origin, worktrees, worktree, store } = await fixture(t);
  const fake = fakeGitHub();
  let enabled = true;
  const engine = createAutoCommitEngine({
    store,
    worktreeTasks: createWorktreeTaskPublisher({
      enabled: async () => enabled,
      listWorktrees: (request) => worktrees.list(request),
      git: createGitCommandProvider(),
      github: fake.github,
    }),
  });
  const target = { workspacePath: worktree.worktreePath, sessionId: "task-1" };
  // The worktree project's own automatic commits stay off.
  assert.equal((await store.get({ workspacePath: worktree.worktreePath })).settings.enabled, false);

  engine.turnStarted(target);
  await engine.turnStartRecorded(target);
  await writeFile(join(worktree.worktreePath, "src/a.ts"), "export const a = 2;\n");
  const first = await engine.turnEnded(target, true);
  assert.equal(first?.status, "committed", first?.message);
  assert.deepEqual(first?.files, ["src/a.ts"]);
  assert.equal(first?.published?.pushed, true, first?.published?.message);
  assert.equal(first?.published?.remote, "origin");
  assert.deepEqual(first?.published?.pullRequest, { number: 7, url: "https://github.example.invalid/o/r/pull/7", created: true });
  // The branch is on the remote at the new commit; main is unchanged.
  assert.equal(await git(origin, "rev-parse", `refs/heads/${worktree.branch}`), first?.commitId);
  assert.equal(await git(origin, "rev-parse", "refs/heads/main"), await git(repo, "rev-parse", "main"));
  assert.equal(await git(worktree.worktreePath, "rev-parse", "--abbrev-ref", "@{upstream}"), `origin/${worktree.branch}`);
  assert.equal(fake.created.length, 1);
  assert.equal(fake.created[0]?.draft, true);
  assert.equal(fake.created[0]?.base, "main");
  assert.equal(fake.created[0]?.title, "chore(agent): update src/a.ts");
  assert.match(fake.created[0]!.body, new RegExp(first!.commitId!));

  // The next turn pushes again and keeps the open pull request.
  engine.turnStarted(target);
  await engine.turnStartRecorded(target);
  await writeFile(join(worktree.worktreePath, "src/b.ts"), "export const b = 1;\n");
  const second = await engine.turnEnded(target, true);
  assert.equal(second?.status, "committed");
  assert.deepEqual(second?.published?.pullRequest, { number: 7, url: "https://github.example.invalid/o/r/pull/7", created: false });
  assert.equal(fake.created.length, 1, "no second pull request");
  assert.equal(await git(origin, "rev-parse", `refs/heads/${worktree.branch}`), second?.commitId);

  // Turned off: the worktree's turn is neither committed nor published.
  enabled = false;
  engine.turnStarted(target);
  await engine.turnStartRecorded(target);
  await writeFile(join(worktree.worktreePath, "src/c.ts"), "c\n");
  assert.equal(await engine.turnEnded(target, true), null);
  assert.equal((await log(worktree.worktreePath))[0], second?.message);
  assert.equal((await store.get({ workspacePath: worktree.worktreePath })).recent[0]?.published?.message.includes("already open"), true);
});

test("row 1874: a plain project folder is never published, and a missing remote keeps the commit local", async (t) => {
  const { repo, worktrees, worktree, store } = await fixture(t);
  const fake = fakeGitHub();
  const engine = createAutoCommitEngine({
    store,
    worktreeTasks: createWorktreeTaskPublisher({
      enabled: async () => true,
      listWorktrees: (request) => worktrees.list(request),
      git: createGitCommandProvider(),
      github: fake.github,
    }),
  });
  // The main checkout is not a managed worktree: nothing happens (its automatic commits are off).
  const main = { workspacePath: repo, sessionId: "task-main" };
  engine.turnStarted(main);
  await engine.turnStartRecorded(main);
  await writeFile(join(repo, "src/a.ts"), "export const a = 3;\n");
  assert.equal(await engine.turnEnded(main, true), null);
  assert.deepEqual(await log(repo), ["initial"]);

  // Without a remote the commit is made and stays local.
  await git(repo, "remote", "remove", "origin");
  const target = { workspacePath: worktree.worktreePath, sessionId: "task-2" };
  engine.turnStarted(target);
  await engine.turnStartRecorded(target);
  await writeFile(join(worktree.worktreePath, "src/d.ts"), "d\n");
  const outcome = await engine.turnEnded(target, true);
  assert.equal(outcome?.status, "committed");
  assert.equal(outcome?.published?.pushed, false);
  assert.match(outcome?.published?.message ?? "", /no remote/);
  assert.equal(fake.created.length, 0);
});
