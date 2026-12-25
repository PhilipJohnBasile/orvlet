// Row 2049: a turn that ends while a background command or subagent still runs is still "working": the Host's
// task-index syncer does not fire the unread signal at the terminal edge and fires it once the background work
// ends. The agent runtime is a fake that only delivers sessions-index frames through the real wire encoding.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Emitter } from "@orvlet/rpc";
import { resolveWorkspaceKey } from "@orvlet/shared";
import {
  encodeTopicWireFrames,
  sessionsIndexTopicFrameSchema,
  type SessionsIndexTopicWireCandidate,
} from "@orvlet/shared/orvlet-protocol-v4";
import { createOrvletTaskIndexSyncer } from "../src/orvlet-agent/orvletTaskIndexSyncer.js";
import { TaskIndexRepo } from "../src/session/taskIndexRepo.js";
import type {
  IOrvletAgentService,
  OrvletAgentRuntimeLifecycleEvent,
  OrvletAgentWorkspaceTarget,
} from "../src/orvlet-agent/orvletAgent.js";

import { createOrvletTaskServiceAdapter } from "../src/orvlet-agent/orvletTaskServiceAdapter.js";

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

test("the unread signal is held while background work runs and fires when it ends", async () => {
  const workspace: OrvletAgentWorkspaceTarget = { workspacePath: "/private/worktrees/0123456789abcdef/bg" };
  const temp = await mkdtemp(join(tmpdir(), "row2049-bg-unread-"));
  const repo = new TaskIndexRepo(join(temp, "tasks-index.sqlite"));
  const lifecycle = new Emitter<OrvletAgentRuntimeLifecycleEvent>();
  const wire = new Emitter<SessionsIndexTopicWireCandidate>();
  const config = new Emitter<never>();
  const reads: string[] = [];
  const agentService = {
    onAgentRuntimeLifecycle: lifecycle.event,
    onAgentRuntimeRestarted: new Emitter<{ workspaceKey: string }>().event,
    onDynamicSessionsIndexFrame: () => wire.event,
    onDynamicWorkspaceConfigFrame: () => config.event,
    async subscribeSessionsIndexV4() {
      return { ack: { subscriptionId: "index-local", mode: "snapshot", logEpoch: "epoch-local" } };
    },
    async subscribeWorkspaceConfigV4() {
      return { ack: { subscriptionId: "config-local", mode: "snapshot", logEpoch: "config-epoch" } };
    },
    async unsubscribeSessionsIndexV4() {},
    async unsubscribeWorkspaceConfigV4() {},
    async listSessions() {
      return [];
    },
    async readSession(target: { sessionId: string }) {
      reads.push(target.sessionId);
      throw new Error("snapshot not needed");
    },
  } as unknown as IOrvletAgentService;
  const syncer = createOrvletTaskIndexSyncer({ agentService, taskIndexRepo: repo });
  const service = createOrvletTaskServiceAdapter({ orvletAgentService: agentService, taskIndexRepo: repo, taskIndexSyncer: syncer });
  const signals: Array<string | undefined> = [];
  const subscription = service.onDynamicWorkspaceEvent(workspace)((event) => {
    const changed = event as { reason?: string; unreadSignal?: string };
    if (changed.reason === "task_status_changed") signals.push(changed.unreadSignal);
  });
  const workspaceId = resolveWorkspaceKey(workspace);
  const topic = `sessions-index/${workspaceId}`;
  let seq = 0;
  const deliver = (session: Record<string, unknown>) => {
    const frame = sessionsIndexTopicFrameSchema.parse({
      topic,
      subscriptionId: "index-local",
      fromSeq: seq,
      toSeq: seq,
      sentAt: seq + 1,
      payload: {
        kind: "snapshot",
        snapshot: {
          protocolVersion: 1,
          workspaceId,
          logEpoch: "epoch-local",
          sessions: [{ workspaceId, title: "Task", sessionEnded: false, createdAt: 1, lastActivityAt: seq + 1, ...session }],
        },
      },
    });
    for (const physical of encodeTopicWireFrames(frame, {
      deliveryKind: seq === 0 ? "initial" : "online",
      topic,
      subscriptionId: frame.subscriptionId,
      logicalFrameId: `local-${seq}`,
      logicalFrameOrdinal: seq + 1,
      measurePhysicalFrameBytes: (value) => Buffer.byteLength(JSON.stringify(value)),
    }))
      wire.fire(physical);
    seq += 1;
  };
  try {
    await repo.syncTaskMeta({
      meta: { taskId: "bg", traceId: "t", title: "Task", workspacePath: workspace.workspacePath, createdAt: 1, updatedAt: 2, mode: "build", provider: "orvlet" } as never,
    });
    syncer.ensureWorkspaceSubscription(workspace);
    lifecycle.fire({ ...workspace, workspaceKey: workspaceId, runtimeIdentity: { workspaceKey: workspaceId, generation: 1, identity: "runtime-1" }, state: "available" });
    await tick();
    deliver({ sessionId: "bg", phase: "running", hasBackgroundWork: false });
    for (let i = 0; i < 4; i++) await tick();
    // The turn ends while a background command still runs: the terminal edge carries no unread signal.
    deliver({ sessionId: "bg", phase: "completedSuccess", hasBackgroundWork: true });
    for (let i = 0; i < 6; i++) await tick();
    assert.ok(signals.length >= 1, "the terminal edge was broadcast: " + JSON.stringify(signals));
    assert.ok(signals.every((signal) => signal === undefined), "held: " + JSON.stringify(signals));
    const readsBefore = reads.length;
    // The background work ends: the held signal is released (a snapshot read with the signal).
    deliver({ sessionId: "bg", phase: "completedSuccess", hasBackgroundWork: false });
    for (let i = 0; i < 6; i++) await tick();
    assert.ok(reads.length > readsBefore, "the held unread signal was released when the background work ended");
  } finally {
    subscription.dispose();
    syncer.disposeAll();
    await tick();
    await tick();
    repo.close();
    await rm(temp, { recursive: true, force: true });
    lifecycle.dispose();
    wire.dispose();
    config.dispose();
  }
});
