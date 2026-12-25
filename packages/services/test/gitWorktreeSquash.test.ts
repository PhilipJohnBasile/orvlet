// specs/worktrees.md "Squash" and specs/app-control-tools.md "Isolated tasks": a throwaway worktree
// started by the agent after approval, squash-applied as one commit, and removed with a backup ref.
// Real temporary repositories; the task service is a recording fake (no agent runs).
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { getOrvletAgentAvailableModes, type OrvletTaskMeta } from "@orvlet/shared";
import { createGitWorktreeService } from "../src/git/worktreeService.js";
import { createAppControlHost, type AppControlTaskService } from "../src/session/appControlHost.js";

const execFileAsync = promisify(execFile);
const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
};

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await execFileAsync("git", args, { cwd, env: ENV })).stdout.trim();
}

async function withRepo(run: (ctx: { repo: string; managedRoot: string }) => Promise<void>): Promise<void> {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-squash-test-")));
  const repo = join(base, "repo");
  try {
    await mkdir(repo, { recursive: true });
    await git(repo, "init", "-q", "-b", "main");
    await git(repo, "config", "user.name", "Test");
    await git(repo, "config", "user.email", "test@example.invalid");
    await git(repo, "config", "commit.gpgsign", "false");
    await writeFile(join(repo, "file.txt"), "one\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "-q", "-m", "initial");
    await run({ repo, managedRoot: join(base, "data", "worktrees") });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

async function commitIn(dir: string, file: string, content: string, message: string): Promise<void> {
  await writeFile(join(dir, file), content);
  await git(dir, "add", "-A");
  await git(dir, "commit", "-q", "-m", message);
}

test("squash applies a worktree branch as one commit and can remove the worktree and its branch", async () => {
  await withRepo(async ({ repo, managedRoot }) => {
    const service = createGitWorktreeService({ managedRoot: () => managedRoot });
    const created = await service.create({ workspacePath: repo, title: "Explore parser" });
    await commitIn(created.worktreePath, "a.txt", "a\n", "try a");
    await commitIn(created.worktreePath, "b.txt", "b\n", "try b");
    const before = await git(repo, "rev-parse", "HEAD");

    const applied = await service.apply({ workspacePath: repo, worktreePath: created.worktreePath, mode: "squash", removeAfterApply: true });
    assert.equal(applied.status, "applied", applied.message);
    assert.equal(applied.appliedCommits.length, 2);
    // One new commit whose parent is the old HEAD, with the generated summary.
    assert.equal(await git(repo, "rev-parse", "HEAD^"), before);
    assert.equal(await git(repo, "rev-parse", "HEAD"), applied.squashCommit);
    assert.equal(await git(repo, "log", "-1", "--format=%B"), `Squash worktree branch '${created.branch}'\n\n- try a\n- try b`);
    assert.equal(await readFile(join(repo, "b.txt"), "utf8"), "b\n");
    // The worktree and its Orvlet branch are gone; the branch tip survives as a backup ref.
    assert.equal(applied.cleanup?.removed, true);
    assert.equal(applied.cleanup?.branchDeleted, true);
    assert.match(applied.cleanup?.backupRef ?? "", /^refs\/orvlet\/backups\/squashed-/u);
    assert.equal(await git(repo, "branch", "--list", created.branch), "");
    assert.equal(await git(repo, "log", "-1", "--format=%s", applied.cleanup!.backupRef!), "try b");
    assert.doesNotMatch(await git(repo, "worktree", "list"), new RegExp(created.worktreePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  });
});

test("a squash with a message keeps the worktree by default; conflicts stop and abort restores the checkout", async () => {
  await withRepo(async ({ repo, managedRoot }) => {
    const service = createGitWorktreeService({ managedRoot: () => managedRoot });
    const first = await service.create({ workspacePath: repo, title: "Rename" });
    await commitIn(first.worktreePath, "c.txt", "c\n", "add c");
    const applied = await service.apply({ workspacePath: repo, worktreePath: first.worktreePath, mode: "squash", squashMessage: "feat: add c" });
    assert.equal(applied.status, "applied");
    assert.equal(await git(repo, "log", "-1", "--format=%s"), "feat: add c");
    assert.equal(applied.cleanup, undefined);
    assert.match(await git(repo, "branch", "--list", first.branch), new RegExp(first.branch));

    // Nothing new: the squash commit already holds the branch's changes.
    const again = await service.apply({ workspacePath: repo, worktreePath: first.worktreePath, mode: "squash" });
    assert.equal(again.status, "nothing-to-apply");
    assert.equal(await git(repo, "status", "--porcelain"), "");

    // A conflicting squash stops without committing; abort puts the checkout back.
    const second = await service.create({ workspacePath: repo, title: "Conflict" });
    await commitIn(second.worktreePath, "file.txt", "worktree\n", "change file in worktree");
    await commitIn(repo, "file.txt", "local\n", "change file locally");
    const head = await git(repo, "rev-parse", "HEAD");
    const conflict = await service.apply({ workspacePath: repo, worktreePath: second.worktreePath, mode: "squash", removeAfterApply: true });
    assert.equal(conflict.status, "conflict");
    assert.deepEqual(conflict.conflictedPaths, ["file.txt"]);
    assert.equal(await git(repo, "rev-parse", "HEAD"), head);
    const aborted = await service.abortApply({ workspacePath: repo });
    assert.equal(aborted.aborted, true, aborted.message);
    assert.equal(await git(repo, "status", "--porcelain"), "");
    assert.equal(await readFile(join(repo, "file.txt"), "utf8"), "local\n");
    // The worktree was not removed because nothing was applied.
    assert.match(await git(repo, "worktree", "list"), /conflict/u);
  });
});

function recordingTasks() {
  const calls: Array<[string, Record<string, unknown>]> = [];
  const meta = (workspacePath: string, title = "") => ({ taskId: "iso_task", title, workspacePath, updatedAt: 1 }) as OrvletTaskMeta;
  const service: AppControlTaskService = {
    listTasks: async () => [],
    listPinnedTasks: async () => [],
    listArchivedTasks: async () => [],
    async createTask(params) {
      calls.push(["createTask", params as unknown as Record<string, unknown>]);
      return meta(params.workspacePath);
    },
    async renameTask(params) {
      calls.push(["renameTask", params as unknown as Record<string, unknown>]);
      return meta(params.workspacePath, params.title);
    },
    setTaskPinned: async () => assert.fail("not used"),
    archiveTask: async () => assert.fail("not used"),
    unarchiveTask: async () => assert.fail("not used"),
    async sendPrompt(params) {
      calls.push(["sendPrompt", params as unknown as Record<string, unknown>]);
    },
    deleteTask: async () => assert.fail("not used"),
  };
  return { service, calls };
}

test("app_start_task with worktree isolation creates a real worktree and starts the task inside it", async () => {
  await withRepo(async ({ repo, managedRoot }) => {
    const worktrees = createGitWorktreeService({ managedRoot: () => managedRoot });
    const { service, calls } = recordingTasks();
    const appControl = createAppControlHost({
      tasks: () => service,
      emit: () => {},
      createWorktree: async (workspace, title) => {
        const created = await worktrees.create({ ...workspace, title, createdBy: "user", copyIncludedFiles: true });
        return { worktreePath: created.worktreePath, branch: created.branch };
      },
    });
    const result = await appControl.handle({
      workspace: { workspacePath: repo, workspaceKey: repo },
      sessionId: "parent",
      operation: { kind: "start_task", prompt: "Try the risky refactor.", title: "Risky refactor", open: false, isolation: "worktree" },
    });
    assert.equal(result.ok, true, result.message);
    const listed = await worktrees.list({ workspacePath: repo });
    const worktree = listed.worktrees.find((entry) => entry.path !== repo)!;
    assert.ok(worktree, "a managed worktree exists");
    assert.match(result.message, new RegExp(`on branch ${worktree.branch}`));
    // The task lives in the worktree, not the project folder, and got the first message.
    assert.equal(calls[0]![0], "createTask");
    assert.equal(calls[0]![1].workspacePath, worktree.path);
    // Ask before changes (the approval card's promise), never Edit automatically.
    assert.equal(calls[0]![1].mode, "build");
    assert.equal(getOrvletAgentAvailableModes().find((entry) => entry.id === calls[0]![1].mode)?.name, "Ask before changes");
    assert.equal(calls[1]![0], "sendPrompt");
    assert.equal(calls[1]![1].content, "Try the risky refactor.");
    assert.equal(await git(repo, "rev-parse", "--abbrev-ref", "HEAD"), "main");

    // A remote workspace is refused before anything is created.
    const remote = await appControl.handle({
      workspace: { workspacePath: repo, workspaceIdentity: "remote:ssh:host:/x", workspaceKey: "remote:ssh:host:/x" },
      sessionId: "parent",
      operation: { kind: "start_task", prompt: "x", open: false, isolation: "worktree" },
    });
    assert.equal(remote.ok, false);
    assert.equal((await worktrees.list({ workspacePath: repo })).worktrees.length, listed.worktrees.length);
  });
});
