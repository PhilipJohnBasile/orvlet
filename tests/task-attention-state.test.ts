// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test tests/task-attention-state.test.ts
// Task attention state (specs/task-quick-actions.md §3–4, specs/tool-approvals.md "Waiting approvals
// indicator"): Mark as unread / completed through the Host's task service and task index (a temporary
// tasks-index.sqlite), the Dock badge count derived from the same metadata and summed across
// windows by Main, and the waiting-approvals list built from the real agent's sessions index while
// two tasks wait for a tool approval.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { TaskIndexRepo } from "../packages/services/src/session/taskIndexRepo.ts";
import { createOrvletTaskServiceAdapter } from "../packages/services/src/orvlet-agent/orvletTaskServiceAdapter.ts";
import { createOrvletTaskIndexSyncer } from "../packages/services/src/orvlet-agent/orvletTaskIndexSyncer.ts";
import { countAllUnreadTasks } from "../packages/ui/src/lib/unreadTaskCount.ts";
import {
  collectWaitingApprovalTasks,
  pickNextWaitingApproval,
  tasksFromSessionsIndexes,
} from "../packages/ui/src/lib/waitingApprovals.ts";
import {
  parseWindowUnreadCount,
  sumWindowUnreadCounts,
  syncAppUnreadBadge,
} from "../packages/desktop/src/main/unreadBadge.ts";
import { startProtocolAgent } from "../apps/orvlet-cli/packages/bootstrap/test/v4-host-harness.ts";

const WORKSPACE = "/example/project";

function meta(taskId: string, title: string) {
  return {
    taskId,
    traceId: `trace-${taskId}`,
    title,
    workspacePath: WORKSPACE,
    createdAt: 1,
    updatedAt: 2,
    mode: "build" as const,
    provider: "orvlet" as const,
  };
}

test("mark unread and completed persist in the task index and drive the Dock badge", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-attention-"));
  const path = join(dir, "tasks-index.sqlite");
  let repo = new TaskIndexRepo(path);
  const agentService = {} as never;
  const service = createOrvletTaskServiceAdapter({
    orvletAgentService: agentService,
    taskIndexRepo: repo,
    taskIndexSyncer: createOrvletTaskIndexSyncer({ agentService, taskIndexRepo: repo }),
  });
  const events: string[] = [];
  const subscription = service.onDynamicWorkspaceEvent({ workspacePath: WORKSPACE })((event) => {
    events.push(`${event.type}:${(event as { reason?: string }).reason ?? ""}`);
  });
  try {
    for (const [id, title] of [["task-a", "Fix the parser"], ["task-b", "Write docs"], ["task-c", "Refactor"]] as const) {
      await repo.syncTaskMeta({ meta: meta(id, title) });
    }
    const target = (taskId: string) => ({ workspacePath: WORKSPACE, taskId });

    const a = await service.setTaskUnread({ ...target("task-a"), unread: true });
    const b = await service.setTaskUnread({ ...target("task-b"), unread: true });
    assert.ok(a.unreadAt && b.unreadAt);
    assert.ok(events.includes("workspace_task_list_changed:task_meta_changed"), JSON.stringify(events));

    // Clearing with a stale expected mark keeps the newer mark (a later "unread" wins).
    const stale = await service.setTaskUnread({ ...target("task-a"), unread: false, expectedUnreadAt: a.unreadAt! - 1 });
    assert.equal(stale.unreadAt, a.unreadAt);

    // Completing a task records it as done and clears its unread mark.
    const done = await service.setTaskCompleted({ ...target("task-b"), completed: true });
    assert.ok(done.completedAt);
    assert.equal(done.unreadAt, undefined);

    // Persisted: a new repository on the same file reads the same state.
    repo.close();
    repo = new TaskIndexRepo(path);
    const metas = (await repo.listTaskMetas({ workspacePath: WORKSPACE })) as Array<{ taskId: string; unreadAt?: number; completedAt?: number }>;
    const byId = new Map(metas.map((entry) => [entry.taskId, entry]));
    assert.ok(byId.get("task-a")?.unreadAt);
    assert.equal(byId.get("task-b")?.unreadAt, undefined);
    assert.ok(byId.get("task-b")?.completedAt);
    assert.equal(byId.get("task-c")?.unreadAt, undefined);

    // The renderer's badge count reads the same metadata; a remote workspace kept under two keys
    // (path and identity) is counted once.
    const remoteTask = { ...metas[0]!, taskId: "remote-1", workspaceIdentity: "ssh:box:/example/project", unreadAt: 5 };
    const remoteState = { taskListCache: [remoteTask], optimisticTaskListByTaskId: {} };
    const count = countAllUnreadTasks({
      [WORKSPACE]: { taskListCache: metas as never, optimisticTaskListByTaskId: {} },
      "ssh:box:/example/project": remoteState as never,
      "/example/project#path-key": remoteState as never,
    });
    assert.equal(count, 2);

    // Main sums the windows' counts and sets the Dock badge on macOS only.
    const windows = new Map<number, number>();
    for (const [windowId, payload] of [[1, count], [2, 3], [3, -1], [4, 1.5]] as const) {
      const parsed = parseWindowUnreadCount(payload);
      if (parsed !== null) windows.set(windowId, parsed);
    }
    assert.equal(sumWindowUnreadCounts(windows), 5, "invalid payloads are ignored");
    const badges: number[] = [];
    syncAppUnreadBadge({ platform: "darwin", totalUnreadCount: sumWindowUnreadCounts(windows), setBadgeCount: (value) => badges.push(value) });
    syncAppUnreadBadge({ platform: "linux", totalUnreadCount: 9, setBadgeCount: (value) => badges.push(value) });
    syncAppUnreadBadge({ platform: "win32", totalUnreadCount: 4, setBadgeCount: (value) => badges.push(value) });
    assert.deepEqual(badges, [5]);

    // Marking not completed keeps it read; marking read clears the badge contribution.
    const reopened = await createOrvletTaskServiceAdapter({
      orvletAgentService: agentService,
      taskIndexRepo: repo,
      taskIndexSyncer: createOrvletTaskIndexSyncer({ agentService, taskIndexRepo: repo }),
    }).setTaskCompleted({ ...target("task-b"), completed: false });
    assert.ok(!reopened.completedAt, "not completed any more");
    assert.equal(reopened.unreadAt, undefined);
  } finally {
    subscription.dispose();
    repo.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("tasks blocked on an approval in the agent's sessions index form the waiting list", { timeout: 60_000 }, async () => {
  const harness = await startProtocolAgent(() => ({
    toolCall: { name: "Write", arguments: { file_path: "notes.txt", content: "waiting for approval\n" } },
  }));
  try {
    const { host } = harness;
    // The user has not answered either approval yet.
    host.heldServerRequestMethods.add("interaction/requestPermission");
    const workspaceKey = harness.home.workspace;
    const indexTopic = `sessions-index/${workspaceKey}`;
    const subscribed = await host.call("v4/conversation/subscribe", {
      topic: indexTopic,
      connectionId: `index-${randomUUID()}`,
      clientMode: "desktop-continuous",
    });
    assert.equal(subscribed.error, undefined, JSON.stringify(subscribed.error));
    const sessions: string[] = [];
    for (const title of ["First waiting task", "Second waiting task"]) {
      const ack = await host.command("createSession", null, { workspaceId: workspaceKey, config: { mode: "build" } });
      const sessionId = (ack.result as { sessionId: string }).sessionId;
      sessions.push(sessionId);
      await host.command("sendText", sessionId, { text: title });
      await host.waitFor(
        () => host.serverRequests.filter((request) => request.method === "interaction/requestPermission").length === sessions.length,
        20_000,
        `the approval request of ${title}`,
      );
    }
    const indexSessions = () => {
      const byId = new Map<string, Record<string, unknown>>();
      for (const wire of host.frames) {
        if (wire.topic !== indexTopic) continue;
        const payload = (wire as { frame?: { payload?: Record<string, unknown> } }).frame?.payload;
        if (!payload) continue;
        const snapshot = payload.snapshot as { sessions?: Array<Record<string, unknown>> } | undefined;
        if (payload.kind === "snapshot") {
          byId.clear();
          for (const session of snapshot?.sessions ?? []) byId.set(String(session.sessionId), session);
        }
        for (const delta of (payload.deltas ?? []) as Array<Record<string, unknown>>) {
          const session = delta.session as Record<string, unknown> | undefined;
          if (delta.op === "session.upserted" && session) byId.set(String(session.sessionId), session);
          if (delta.op === "session.removed") byId.delete(String(delta.sessionId));
        }
      }
      return [...byId.values()];
    };
    await host.waitFor(
      () => indexSessions().filter((session) => (session.pendingInteraction as { kind?: string } | undefined)?.kind === "permission").length === 2,
      20_000,
      "both sessions waiting for approval in the sessions index",
    );
    const waiting = collectWaitingApprovalTasks(
      tasksFromSessionsIndexes([{ workspacePath: workspaceKey, sessions: indexSessions() as never }]),
    );
    assert.equal(waiting.length, 2);
    assert.deepEqual(new Set(waiting.map((task) => task.taskId)), new Set(sessions));
    assert.ok(waiting.every((task) => task.toolName === "Write"), JSON.stringify(waiting));
    // "Open next" visits each waiting task, starting from the oldest request.
    const first = pickNextWaitingApproval(waiting, null)!;
    const second = pickNextWaitingApproval(waiting, first.taskId)!;
    assert.notEqual(first.taskId, second.taskId);
    assert.equal(pickNextWaitingApproval(waiting, second.taskId)!.taskId, first.taskId);
    assert.equal(pickNextWaitingApproval([], null), null);
  } finally {
    await harness.close();
  }
});
