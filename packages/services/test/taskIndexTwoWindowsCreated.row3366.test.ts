// Row 3366 (specs/desktop-windows.md, "The same local project in two windows"): both windows' task-index
// syncers write one on-disk task index. When a task first becomes visible, the window whose syncer
// finds the row already written by the other window still announces it as a new task, so its list shows it.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Emitter } from "@orvlet/rpc";
import type { BroadcastMessage, IBroadcastService } from "../src/broadcast/broadcast.js";
import type { SessionsIndexTopicWireCandidate } from "@orvlet/shared/orvlet-protocol-v4";
import { createOrvletTaskIndexSyncer } from "../src/orvlet-agent/orvletTaskIndexSyncer.js";
import type { IOrvletAgentService } from "../src/orvlet-agent/orvletAgent.js";
import { TaskIndexRepo } from "../src/session/taskIndexRepo.js";

function windowSyncer(file: string, localMembership?: Pick<IBroadcastService, "send" | "onMessage">) {
  const index = new Emitter<SessionsIndexTopicWireCandidate>();
  const config = new Emitter<never>();
  const agentService = {
    onDynamicSessionsIndexFrame: () => index.event,
    onDynamicWorkspaceConfigFrame: () => config.event,
    async listSessions() { return []; },
  } as unknown as IOrvletAgentService;
  const repo = new TaskIndexRepo(file);
  const syncer = createOrvletTaskIndexSyncer({ agentService, taskIndexRepo: repo, localMembership });
  return {
    syncer,
    close: () => {
      syncer.disposeAll();
      repo.close();
      index.dispose();
      config.dispose();
    },
  };
}

test("an idle peer re-reads committed membership changes without echo, task data or remote crossover", async () => {
  const dir = await mkdtemp(join(tmpdir(), "two-idle-lists-"));
  const workspacePath = join(dir, "private-project");
  const messages: BroadcastMessage[] = [];
  const windows = [new Emitter<BroadcastMessage>(), new Emitter<BroadcastMessage>()];
  const [first, second] = windows.map((emitter, index) => windowSyncer(join(dir, "index.db"), {
    onMessage: emitter.event,
    async send(message) {
      if (messages.push(message) > 6) throw new Error("membership feedback loop");
      emitter.fire(message);
      windows[1 - index]!.fire({ ...message, sourceWindowId: index + 1 });
    },
  }));
  const target = { workspacePath, workspaceIdentity: "  project-abc  ", taskId: "private-id" };
  const remote = { ...target, workspaceIdentity: "remote:other" };
  const seen: string[][] = [[], []];
  const unrelated: unknown[] = [];
  try {
    for (const [i, host] of [first!, second!].entries()) {
      const subscribe = (workspaceIdentity: string) => host.syncer.onDynamicWorkspaceEvent({ workspacePath, workspaceIdentity });
      subscribe("project-abc")((event) => {
        if (event.type === "workspace_task_list_changed") seen[i]!.push(event.reason);
      });
      subscribe("not-the-same")((event) => unrelated.push(event));
      subscribe(remote.workspaceIdentity)((event) => { if (i === 1) unrelated.push(event); });
    }
    const emit = (host: NonNullable<typeof first>, reason: Parameters<typeof host.syncer.emitWorkspaceTaskListChanged>[2]) =>
      host.syncer.emitWorkspaceTaskListChanged(target, undefined, reason);
    first!.syncer.emitWorkspaceTaskListChanged(remote, undefined, "task_archived");
    first!.syncer.emitWorkspaceTaskListChanged({ ...target, workspaceIdentity: "remote:ssh:alpha:22:dev:/srv/x" }, undefined, "task_archived");
    emit(first!, "task_status_changed");
    emit(first!, "task_meta_changed");
    assert.equal(messages.length, 0);
    seen[0]!.length = 0;
    for (const reason of ["task_archived", "task_unarchived", "task_pinned", "task_unpinned", "task_deleted"] as const) {
      const i = messages.length % 2;
      emit(i ? second! : first!, reason);
      assert.deepEqual(seen[i], [reason]);
      assert.deepEqual(seen[1 - i], ["task_meta_changed"]);
      seen[0]!.length = seen[1]!.length = 0;
    }
    assert.equal(messages.length, 5);
    assert.doesNotMatch(JSON.stringify(messages), /private-id|private-project|project-abc/u);
    assert.deepEqual(unrelated, []);
    const msg = messages[0]!;
    windows[1]!.fire({ ...msg, sourceWindowId: 1, payload: { bad: true } });
    windows[1]!.fire({ ...msg, sourceWindowId: 1, channel: "other" });
    assert.deepEqual(seen, [[], []]);
  } finally {
    first!.close();
    second!.close();
    for (const emitter of windows) emitter.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a task that becomes visible is announced as created in both windows sharing the task index", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-row-3366-index-"));
  const workspacePath = join(dir, "project");
  const file = join(dir, "tasks-index.sqlite");
  const [owner, peer] = [windowSyncer(file), windowSyncer(file)];
  try {
    const snapshot = {
      session: { sessionId: "sess_new", traceId: "orvlet-sess_new", workspace: { workspacePath }, createdAt: 1_000, updatedAt: 2_000, mode: "build", title: "New task", sessionKind: "main" },
      messages: [{ info: { id: "m1", sessionID: "sess_new", role: "user", time: { created: 1_000 } }, parts: [{ id: "p1", type: "text", text: "NEWTASK in window B" }] }],
      settings: { thoughtLevel: { current: "medium" }, model: { current: undefined } },
      runtime: {},
      projection: { target: null, pendingPermissions: [], activeToolCalls: [] },
    };
    const reasons: Record<string, string[]> = { owner: [], peer: [] };
    for (const [name, window] of [["owner", owner], ["peer", peer]] as const) {
      window.syncer.getWorkspaceEmitter({ workspacePath }).event((event) => {
        if (event.type === "workspace_task_list_changed") reasons[name]!.push(event.reason);
      });
    }
    const becameVisible = { broadcastReason: "task_status_changed", moveGroupedTaskToTop: true } as never;
    await owner.syncer.syncSnapshotAndBroadcast(snapshot as never, becameVisible);
    await peer.syncer.syncSnapshotAndBroadcast(snapshot as never, becameVisible);
    assert.deepEqual(reasons, { owner: ["task_created"], peer: ["task_created"] }, "the second writer's window also hears of the new task");
    // A later ordinary sync keeps the caller's reason.
    await peer.syncer.syncSnapshotAndBroadcast(snapshot as never, { broadcastReason: "task_status_changed" } as never);
    assert.equal(reasons.peer!.at(-1), "task_status_changed");
  } finally {
    owner.close();
    peer.close();
    await rm(dir, { recursive: true, force: true });
  }
});
