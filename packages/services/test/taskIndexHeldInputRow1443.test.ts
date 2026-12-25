// Row 1443: a draft session whose submitted first input is held for worktree setup readiness is a
// listed task. The Host's task-index syncer reads and indexes it at once (so the sidebar shows it);
// an unsent draft is never read or indexed. The agent runtime is a fake that only delivers
// sessions-index frames through the real wire encoding and records readSession calls.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Emitter } from "@orvlet/rpc";
import { resolveWorkspaceKey } from "@orvlet/shared";
import {
  encodeTopicWireFrames,
  isListedSessionSummary,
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

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

test("only a draft holding submitted input is a listed summary", () => {
  assert.equal(isListedSessionSummary({ phase: "draft" }), false);
  assert.equal(isListedSessionSummary({ phase: "draft", hasQueuedInput: true }), true);
  assert.equal(isListedSessionSummary({ phase: "running" }), true);
  assert.equal(isListedSessionSummary({ phase: "completedSuccess" }), true);
});

test("the task-index syncer indexes a held first input at once and never an unsent draft", async () => {
  const workspace: OrvletAgentWorkspaceTarget = { workspacePath: "/private/worktrees/0123456789abcdef/held" };
  const temp = await mkdtemp(join(tmpdir(), "row1443-held-index-"));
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
      // The index write itself is covered elsewhere; this test asserts the visibility decision.
      throw new Error("snapshot not needed");
    },
  } as unknown as IOrvletAgentService;
  const syncer = createOrvletTaskIndexSyncer({ agentService, taskIndexRepo: repo });
  const workspaceId = resolveWorkspaceKey(workspace);
  const topic = `sessions-index/${workspaceId}`;
  const deliver = (seq: number, sessions: Array<Record<string, unknown>>) => {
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
          sessions: sessions.map((session) => ({
            workspaceId,
            title: "First input",
            sessionEnded: false,
            hasBackgroundWork: false,
            createdAt: 1,
            lastActivityAt: seq + 1,
            ...session,
          })),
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
  };
  try {
    syncer.ensureWorkspaceSubscription(workspace);
    lifecycle.fire({
      ...workspace,
      workspaceKey: workspaceId,
      runtimeIdentity: { workspaceKey: workspaceId, generation: 1, identity: "runtime-1" },
      state: "available",
    });
    await tick();
    deliver(0, [{ sessionId: "unsent", phase: "draft" }]);
    await tick();
    await tick();
    assert.deepEqual(reads, [], "an unsent draft is never read or indexed");
    deliver(1, [
      { sessionId: "unsent", phase: "draft" },
      { sessionId: "held", phase: "draft", hasQueuedInput: true },
    ]);
    await tick();
    await tick();
    assert.deepEqual(reads, ["held"], "the held first input became a visible task");
    deliver(2, [
      { sessionId: "unsent", phase: "draft" },
      { sessionId: "held", phase: "draft", hasQueuedInput: true },
    ]);
    await tick();
    await tick();
    assert.deepEqual(reads, ["held"], "an unchanged held task is not re-read");
  } finally {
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
