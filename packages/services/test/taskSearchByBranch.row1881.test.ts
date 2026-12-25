// Run with: pnpm exec tsx --test packages/services/test/taskSearchByBranch.row1881.test.ts
// Search past tasks by Git branch (specs/session-search.md, "Search by branch"; ledger row 1881): the Host
// reads the workspace's branch from Git's own files, the task index keeps the branch the task last worked
// on, and the command palette search and SearchSessions find a task by its branch name.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { Emitter } from "@orvlet/rpc";
import type { SessionsIndexTopicWireCandidate } from "@orvlet/shared/orvlet-protocol-v4";
import { createOrvletTaskIndexSyncer } from "../src/orvlet-agent/orvletTaskIndexSyncer.js";
import type { IOrvletAgentService } from "../src/orvlet-agent/orvletAgent.js";
import { readWorkspaceGitBranch } from "../src/git/workspaceBranchReader.js";
import { TaskIndexRepo } from "../src/session/taskIndexRepo.js";

const run = promisify(execFile);
const LOCAL = "/work/project";
const git = (cwd: string, args: string[]) =>
  run("git", args, {
    cwd,
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com" },
  });

function meta(taskId: string, extra: Record<string, unknown> = {}) {
  return {
    taskId,
    traceId: `trace-${taskId}`,
    title: taskId,
    workspacePath: LOCAL,
    createdAt: 1_000,
    updatedAt: 2_000,
    mode: "build" as const,
    provider: "orvlet" as const,
    ...extra,
  };
}

async function withRepo(runTest: (context: { repo: TaskIndexRepo; dir: string }) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-row-1881-"));
  const repo = new TaskIndexRepo(join(dir, "tasks-index.sqlite"));
  try {
    await runTest({ repo, dir });
  } finally {
    repo.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test("the branch is read from Git's files: a repository, a linked worktree, a subfolder; not a detached HEAD or a plain folder", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-row-1881-git-"));
  try {
    const repo = join(dir, "repo");
    await mkdir(repo);
    await git(repo, ["init", "-q", "-b", "fix/login"]);
    await writeFile(join(repo, "a.txt"), "a\n");
    await git(repo, ["add", "a.txt"]);
    await git(repo, ["commit", "-q", "-m", "Initial"]);
    assert.equal(await readWorkspaceGitBranch(repo), "fix/login");
    await mkdir(join(repo, "packages", "app"), { recursive: true });
    assert.equal(await readWorkspaceGitBranch(join(repo, "packages", "app")), "fix/login", "a subfolder finds its repository");

    const linked = join(dir, "linked");
    await git(repo, ["worktree", "add", "-q", "-b", "orvlet/refactor-cache", linked]);
    assert.equal(await readWorkspaceGitBranch(linked), "orvlet/refactor-cache", "a linked worktree has its own branch");
    assert.equal(await readWorkspaceGitBranch(repo), "fix/login");

    await git(repo, ["checkout", "-q", "--detach"]);
    assert.equal(await readWorkspaceGitBranch(repo), undefined, "a detached HEAD has no branch");

    const plain = join(dir, "plain");
    await mkdir(plain);
    assert.equal(await readWorkspaceGitBranch(plain), undefined);
    assert.equal(await readWorkspaceGitBranch(join(dir, "missing")), undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("typing a branch finds its task in the palette search and SearchSessions, whatever the task text says", async () => {
  await withRepo(async ({ repo }) => {
    await repo.syncTaskMeta({ meta: meta("sess_login", { title: "Redirect loop", gitBranch: "fix/login", updatedAt: 5_000 }), searchableText: "The redirect loops after sign in." });
    await repo.syncTaskMeta({ meta: meta("sess_other", { title: "Docs", gitBranch: "docs/readme", updatedAt: 6_000 }), searchableText: "Write the readme." });
    await repo.syncTaskMeta({ meta: meta("sess_none", { title: "No git", updatedAt: 7_000 }), searchableText: "A folder without a repository." });

    const list = await repo.queryTaskList({ kind: "active", workspaceScopes: [{ workspacePath: LOCAL }], sortBy: "updated", search: "fix/login", limit: 10 });
    assert.deepEqual(list.items.map((item) => item.taskId), ["sess_login"]);
    assert.equal(list.total, 1);
    assert.equal(list.items[0]?.gitBranch, "fix/login");
    assert.equal(list.items[0]?.searchSnippets?.[0], "Branch: fix/login");

    const upper = await repo.searchSessions({ workspaceKey: LOCAL, query: "FIX/Login", limit: 5 });
    assert.deepEqual(upper.items.map((item) => item.taskId), ["sess_login"]);
    assert.ok(upper.items[0]?.snippets.includes("Branch: fix/login"));
    assert.notEqual(upper.match, "none");

    const partial = await repo.searchSessions({ workspaceKey: LOCAL, query: "login", limit: 5 });
    assert.deepEqual(partial.items.map((item) => item.taskId), ["sess_login"], "a part of the branch name also matches");
    assert.equal((await repo.searchSessions({ workspaceKey: LOCAL, query: "feature/payments", limit: 5 })).match, "none");
  });
});

test("text matches come first, branch-only matches follow, and nothing is listed twice", async () => {
  await withRepo(async ({ repo }) => {
    await repo.syncTaskMeta({ meta: meta("sess_text", { gitBranch: "main", updatedAt: 3_000 }), searchableText: "We changed the login page copy." });
    await repo.syncTaskMeta({ meta: meta("sess_branch", { gitBranch: "fix/login", updatedAt: 9_000 }), searchableText: "Unrelated chat about colors." });
    await repo.syncTaskMeta({ meta: meta("sess_both", { gitBranch: "fix/login", updatedAt: 1_500 }), searchableText: "The login form validation." });
    const result = await repo.searchSessions({ workspaceKey: LOCAL, query: "login", limit: 10 });
    assert.deepEqual(result.items.map((item) => item.taskId).sort(), ["sess_both", "sess_branch", "sess_text"]);
    assert.equal(result.total, 3);
    assert.equal(result.items[2]?.taskId, "sess_branch", "the task that matched only by branch is last");
    const limited = await repo.searchSessions({ workspaceKey: LOCAL, query: "login", limit: 2 });
    assert.equal(limited.items.length, 2);
    assert.equal(limited.total, 3);
  });
});

test("search by branch stays inside the workspace key: a remote identity never matches a same-path task", async () => {
  await withRepo(async ({ repo }) => {
    const remote = "remote:ssh:build-host:/work/project";
    await repo.syncTaskMeta({ meta: meta("sess_local", { gitBranch: "fix/login" }), searchableText: "local work" });
    await repo.syncTaskMeta({ meta: meta("sess_remote", { workspaceIdentity: remote, gitBranch: "fix/login" }), searchableText: "remote work" });
    assert.deepEqual((await repo.searchSessions({ workspaceKey: LOCAL, query: "fix/login", limit: 5 })).items.map((item) => item.taskId), ["sess_local"]);
    assert.deepEqual((await repo.searchSessions({ workspaceKey: remote, query: "fix/login", limit: 5 })).items.map((item) => item.taskId), ["sess_remote"]);
  });
});

test("a later write without a branch keeps the branch the task last worked on; a new branch replaces it", async () => {
  await withRepo(async ({ repo }) => {
    await repo.syncTaskMeta({ meta: meta("sess_a", { gitBranch: "fix/login" }), searchableText: "text" });
    await repo.syncTaskMeta({ meta: meta("sess_a", { updatedAt: 3_000 }), searchableText: "more text" });
    assert.deepEqual((await repo.searchSessions({ workspaceKey: LOCAL, query: "fix/login", limit: 5 })).items.map((item) => item.taskId), ["sess_a"]);
    await repo.updateTaskState({ workspacePath: LOCAL, taskId: "sess_a", patch: { pinned: true } });
    assert.equal((await repo.searchSessions({ workspaceKey: LOCAL, query: "fix/login", limit: 5 })).total, 1, "a metadata patch keeps it");
    await repo.syncTaskMeta({ meta: meta("sess_a", { updatedAt: 4_000, gitBranch: "feature/search" }), searchableText: "more text" });
    assert.equal((await repo.searchSessions({ workspaceKey: LOCAL, query: "fix/login", limit: 5 })).match, "none");
    assert.equal((await repo.searchSessions({ workspaceKey: LOCAL, query: "feature/search", limit: 5 })).total, 1);
  });
});

test("the task index syncer records the workspace's branch when it syncs a snapshot, so the task is found by it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-row-1881-sync-"));
  const index = new Emitter<SessionsIndexTopicWireCandidate>();
  const config = new Emitter<never>();
  const repo = new TaskIndexRepo(join(dir, "tasks-index.sqlite"));
  try {
    const workspace = join(dir, "repo");
    await mkdir(workspace);
    await git(workspace, ["init", "-q", "-b", "fix/login"]);
    const agentService = {
      onDynamicSessionsIndexFrame: () => index.event,
      onDynamicWorkspaceConfigFrame: () => config.event,
      async subscribeSessionsIndexV4() {
        return { ack: { subscriptionId: "index", mode: "snapshot", logEpoch: "epoch" } };
      },
      async subscribeWorkspaceConfigV4() {
        return { ack: { subscriptionId: "config", mode: "snapshot", logEpoch: "config-epoch" } };
      },
      async unsubscribeSessionsIndexV4() {},
      async unsubscribeWorkspaceConfigV4() {},
      async listSessions() {
        return [];
      },
    } as unknown as IOrvletAgentService;
    const syncer = createOrvletTaskIndexSyncer({ agentService, taskIndexRepo: repo });
    const snapshot = {
      session: {
        sessionId: "sess_synced",
        traceId: "orvlet-sess_synced",
        workspace: { workspacePath: workspace },
        createdAt: 1_000,
        updatedAt: 2_000,
        mode: "build",
        title: "Sign in redirect",
        sessionKind: "main",
      },
      messages: [
        { info: { id: "m1", sessionID: "sess_synced", role: "user", time: { created: 1_000 } }, parts: [{ id: "p1", type: "text", text: "Why does the redirect loop?" }] },
      ],
      settings: { thoughtLevel: { current: "medium" }, model: { current: undefined } },
      runtime: {},
      projection: { target: null, pendingPermissions: [], activeToolCalls: [] },
    };
    await syncer.syncSnapshotAndBroadcast(snapshot as never, { broadcastReason: "task_meta_changed" } as never);
    const found = await repo.searchSessions({ workspaceKey: workspace, query: "fix/login", limit: 5 });
    assert.deepEqual(found.items.map((item) => item.taskId), ["sess_synced"]);
    syncer.disposeAll();
  } finally {
    repo.close();
    index.dispose();
    config.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});
