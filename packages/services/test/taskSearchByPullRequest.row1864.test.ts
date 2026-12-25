// Run with: pnpm exec tsx --test packages/services/test/taskSearchByPullRequest.row1864.test.ts
// Resume the task that created a pull request (specs/session-pull-request-links.md; ledger row 1864): the desktop's
// task search (the command palette's `#`) and SearchSessions find a task by the pull request address,
// owner/repo#N or number pasted into them; the task index syncer records the pull requests a task created
// from its Bash results.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Emitter } from "@orvlet/rpc";
import type { SessionsIndexTopicWireCandidate } from "@orvlet/shared/orvlet-protocol-v4";
import { createOrvletTaskIndexSyncer } from "../src/orvlet-agent/orvletTaskIndexSyncer.js";
import type { IOrvletAgentService } from "../src/orvlet-agent/orvletAgent.js";
import { TaskIndexRepo } from "../src/session/taskIndexRepo.js";

const LOCAL = "/work/project";
const URL = "https://github.com/acme/widgets/pull/42";
const link = { host: "github.com", owner: "acme", repo: "widgets", number: 42, url: URL };

function meta(taskId: string, extra: Record<string, unknown> = {}) {
  return { taskId, traceId: `trace-${taskId}`, title: taskId, workspacePath: LOCAL, createdAt: 1_000, updatedAt: 2_000, mode: "build" as const, provider: "orvlet" as const, ...extra };
}

async function withRepo(run: (repo: TaskIndexRepo) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-row-1864-"));
  const repo = new TaskIndexRepo(join(dir, "tasks-index.sqlite"));
  try {
    await run(repo);
  } finally {
    repo.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test("a pasted address, owner/repo#N or number finds the task that created the pull request", async () => {
  await withRepo(async (repo) => {
    await repo.syncTaskMeta({ meta: meta("sess_creator", { title: "Add retries", pullRequests: [link], updatedAt: 5_000 }), searchableText: "Implement retries for the sync job." });
    await repo.syncTaskMeta({ meta: meta("sess_other", { title: "Docs", pullRequests: [{ ...link, repo: "gadgets", url: "https://github.com/acme/gadgets/pull/42" }], updatedAt: 6_000 }), searchableText: "Docs." });
    await repo.syncTaskMeta({ meta: meta("sess_plain", { updatedAt: 7_000 }), searchableText: "No pull request here." });

    for (const pasted of [URL, "https://github.com/acme/widgets/pull/42/files", "acme/widgets#42"]) {
      const list = await repo.queryTaskList({ kind: "active", workspaceScopes: [{ workspacePath: LOCAL }], sortBy: "updated", search: pasted, limit: 10 });
      assert.deepEqual(list.items.map((item) => item.taskId), ["sess_creator"], pasted);
      assert.equal(list.items[0]?.searchSnippets?.[0], "Pull request: acme/widgets#42");
      const found = await repo.searchSessions({ workspaceKey: LOCAL, query: pasted, limit: 5 });
      assert.deepEqual(found.items.map((item) => item.taskId), ["sess_creator"], pasted);
    }
    // A number alone matches the pull request number in any repository of this workspace.
    const byNumber = await repo.searchSessions({ workspaceKey: LOCAL, query: "#42", limit: 5 });
    assert.deepEqual(byNumber.items.map((item) => item.taskId).sort(), ["sess_creator", "sess_other"]);
    assert.equal((await repo.searchSessions({ workspaceKey: LOCAL, query: "acme/widgets#43", limit: 5 })).match, "none");
    assert.equal((await repo.searchSessions({ workspaceKey: LOCAL, query: "https://github.com/other/widgets/pull/42", limit: 5 })).match, "none");
  });
});

test("the link is kept by later writes without one and stays inside the workspace key", async () => {
  await withRepo(async (repo) => {
    const remote = "remote:ssh:build-host:/work/project";
    await repo.syncTaskMeta({ meta: meta("sess_a", { pullRequests: [link] }), searchableText: "text" });
    await repo.syncTaskMeta({ meta: meta("sess_a", { updatedAt: 3_000 }), searchableText: "more text" });
    await repo.updateTaskState({ workspacePath: LOCAL, taskId: "sess_a", patch: { pinned: true } });
    assert.equal((await repo.searchSessions({ workspaceKey: LOCAL, query: URL, limit: 5 })).total, 1);
    await repo.syncTaskMeta({ meta: meta("sess_remote", { workspaceIdentity: remote }), searchableText: "remote" });
    assert.equal((await repo.searchSessions({ workspaceKey: remote, query: URL, limit: 5 })).match, "none", "another workspace key never matches");
  });
});

test("the task index syncer records the pull requests a task created from its Bash results", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-row-1864-sync-"));
  const index = new Emitter<SessionsIndexTopicWireCandidate>();
  const config = new Emitter<never>();
  const repo = new TaskIndexRepo(join(dir, "tasks-index.sqlite"));
  try {
    const agentService = {
      onDynamicSessionsIndexFrame: () => index.event,
      onDynamicWorkspaceConfigFrame: () => config.event,
      async subscribeSessionsIndexV4() { return { ack: { subscriptionId: "index", mode: "snapshot", logEpoch: "epoch" } }; },
      async subscribeWorkspaceConfigV4() { return { ack: { subscriptionId: "config", mode: "snapshot", logEpoch: "config-epoch" } }; },
      async unsubscribeSessionsIndexV4() {},
      async unsubscribeWorkspaceConfigV4() {},
      async listSessions() { return []; },
    } as unknown as IOrvletAgentService;
    const linked: Array<{ taskId: string; workspacePath: string; urls: string[] }> = [];
    let throwLinked = false;
    const originalSyncMeta = repo.syncTaskMeta.bind(repo);
    let failNextWrite = true;
    repo.syncTaskMeta = async params => {
      if (failNextWrite) { failNextWrite = false; throw new Error("injected index write refusal"); }
      return originalSyncMeta(params);
    };
    const syncer = createOrvletTaskIndexSyncer({
      agentService,
      taskIndexRepo: repo,
      onTaskPullRequestsLinked: (event) => {
        if (throwLinked) throw new Error("injected linked callback failure");
        linked.push({ taskId: event.taskId, workspacePath: event.workspacePath, urls: event.links.map((entry) => entry.url) });
      },
    });
    const toolPart = (id: string, command: string, output: string) => ({
      id, type: "tool", callId: `call_${id}`, tool: "Bash",
      state: { status: "completed", input: { command }, output, title: command, metadata: {}, startedAt: 1, completedAt: 2 },
    });
    const snapshot = {
      session: { sessionId: "sess_pr", traceId: "orvlet-sess_pr", workspace: { workspacePath: join(dir, "no-repo") }, createdAt: 1_000, updatedAt: 2_000, mode: "build", title: "Retries", sessionKind: "main" },
      messages: [
        { info: { id: "m1", sessionID: "sess_pr", role: "user", time: { created: 1_000 } }, parts: [{ id: "p1", type: "text", text: "Add retries and open a pull request" }] },
        { info: { id: "m2", sessionID: "sess_pr", role: "assistant", time: { created: 1_500, completed: 1_900 } }, parts: [toolPart("t1", "gh pr view 41", "https://github.com/acme/widgets/pull/41"), toolPart("t2", "gh pr create --fill", `Creating pull request\n\n${URL}\n`)] },
      ],
      settings: { thoughtLevel: { current: "medium" }, model: { current: undefined } },
      runtime: {},
      projection: { target: null, pendingPermissions: [], activeToolCalls: [] },
    };
    // Row 3196: sessions-index does not carry pullRequests, and the sidebar refetches index metadata only
    // for task_meta_changed, so the sync that first records the links must use that reason even when the
    // caller synced for a status change; an unchanged re-sync keeps the caller's reason.
    const broadcastReasons: string[] = [];
    const subscription = syncer.getWorkspaceEmitter({ workspacePath: join(dir, "no-repo") }).event((event) => {
      if (event.type === "workspace_task_list_changed") broadcastReasons.push(event.reason);
    });
    await assert.rejects(syncer.syncSnapshotAndBroadcast(snapshot as never, { broadcastReason: "task_status_changed" } as never), /injected index write refusal/u);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(linked, [], "A failed index write must not consume its notification");
    assert.deepEqual(broadcastReasons, []);
    await syncer.syncSnapshotAndBroadcast(snapshot as never, { broadcastReason: "task_status_changed" } as never);
    await syncer.syncSnapshotAndBroadcast(snapshot as never, { broadcastReason: "task_status_changed" } as never);
    assert.deepEqual(broadcastReasons, ["task_meta_changed", "task_status_changed"]);
    // Row 1827: the Host hears about the created pull request once, so it can watch its end.
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(linked, [{ taskId: "sess_pr", workspacePath: join(dir, "no-repo"), urls: [URL] }]);
    const found = await repo.searchSessions({ workspaceKey: join(dir, "no-repo"), query: URL, limit: 5 });
    assert.deepEqual(found.items.map((item) => item.taskId), ["sess_pr"]);
    // Viewing a pull request never links it (`linked` above holds only the created one). Since row 2500 the
    // viewed address is still found as plain text, because completed tool results are indexed.
    assert.equal((await repo.searchSessions({ workspaceKey: join(dir, "no-repo"), query: "https://github.com/acme/widgets/pull/41", limit: 5 })).match, "fulltext", "found only as tool-result text, not as a link");
    const next = {
      ...snapshot,
      messages: [...snapshot.messages, { info: { id: "m3", sessionID: "sess_pr", role: "assistant", time: { created: 3_000, completed: 3_100 } }, parts: [toolPart("t3", "gh pr create --fill", "https://github.com/acme/widgets/pull/43")] }],
    };
    throwLinked = true;
    await syncer.syncSnapshotAndBroadcast(next as never, { broadcastReason: "task_status_changed" } as never);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(broadcastReasons.at(-1), "task_meta_changed", "A callback failure cannot suppress metadata refresh");
    assert.deepEqual((await repo.searchSessions({ workspaceKey: join(dir, "no-repo"), query: "https://github.com/acme/widgets/pull/43", limit: 5 })).items.map(item => item.taskId), ["sess_pr"]);
    throwLinked = false;
    const grouped = {
      ...next,
      session: { ...next.session, sessionId: "sess_new_group", traceId: "orvlet-sess_new_group" },
      messages: next.messages.map(message => ({ ...message, info: { ...message.info, sessionID: "sess_new_group" } })),
    };
    await syncer.syncSnapshotAndBroadcast(grouped as never, { broadcastReason: "task_status_changed", moveGroupedTaskToTop: true } as never);
    assert.equal(broadcastReasons.at(-1), "task_created", "Initial grouped order keeps creation precedence");
    subscription.dispose();
    syncer.disposeAll();
  } finally {
    repo.close();
    index.dispose();
    config.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});
