// Synthetic v4 peer only: no real runtime or agent executable is started.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Emitter } from "@orvlet/rpc";
import { resolveWorkspaceKey, type EnvironmentActionTaskState } from "@orvlet/shared";
import { encodeTopicWireFrames, sessionsIndexTopicFrameSchema, type SessionsIndexTopicWireCandidate } from "@orvlet/shared/orvlet-protocol-v4";
import { SessionsIndexProjection } from "../../../apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol-v4/sessions-index-projection.js";
import type { ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import { createOrvletTaskIndexSyncer } from "../src/orvlet-agent/orvletTaskIndexSyncer.js";
import { TaskIndexRepo } from "../src/session/taskIndexRepo.js";
import type { IOrvletAgentService, OrvletAgentRuntimeLifecycleEvent } from "../src/orvlet-agent/orvletAgent.js";

const tick = () => new Promise<void>(resolve => setImmediate(resolve));

test("canonical turn attribution survives projection and validated wire; queued/delegated work defers settlement and route loss revokes admission", async () => {
  const root = await mkdtemp(join(tmpdir(), "row3243-wire-"));
  const repo = new TaskIndexRepo(join(root, "tasks.sqlite"));
  const lifecycle = new Emitter<OrvletAgentRuntimeLifecycleEvent>();
  const wire = new Emitter<SessionsIndexTopicWireCandidate>();
  const workspace = { workspacePath: root, workspaceIdentity: "project-wire", remoteSessionId: "route-one" };
  const states: EnvironmentActionTaskState[] = [];
  const revoked: string[] = [];
  const agent = {
    onAgentRuntimeLifecycle: lifecycle.event,
    onAgentRuntimeRestarted: new Emitter<never>().event,
    onDynamicSessionsIndexFrame: () => wire.event,
    onDynamicWorkspaceConfigFrame: () => new Emitter<never>().event,
    subscribeSessionsIndexV4: async () => ({ ack: { subscriptionId: "index", mode: "snapshot", logEpoch: "epoch" } }),
    subscribeWorkspaceConfigV4: async () => ({ ack: { subscriptionId: "config", mode: "snapshot", logEpoch: "config-epoch" } }),
    unsubscribeSessionsIndexV4: async () => {},
    unsubscribeWorkspaceConfigV4: async () => {},
    listSessions: async () => [],
    readSession: async () => { throw new Error("No real session is available."); },
  } as unknown as IOrvletAgentService;
  const syncer = createOrvletTaskIndexSyncer({ agentService: agent, taskIndexRepo: repo, onActionTaskState: state => states.push(state), onActionTaskInvalidated: target => revoked.push(target.sessionId) });
  try {
    const projection = new SessionsIndexProjection("project-wire", "epoch");
    const snapshot = {
      sessionId: "task-wire", meta: { title: "Task" },
      control: { phase: "running", activeWorks: [], sessionEnded: false },
      config: {}, usage: { cumulative: {} }, pendingInteractions: [], backgroundWorks: [],
      rows: { window: [{ kind: "turnHeader", turnId: "exact-turn", createdAtSeq: 42 }] },
      queue: { items: [] },
    } as unknown as ConversationSnapshot;
    const delta = projection.upsertFromConversation(snapshot, { createdAt: 1, lastActivityAt: 2 })[0];
    assert.equal(delta?.op, "session.upserted");
    if (delta?.op !== "session.upserted") return;
    assert.deepEqual(delta.session.actionTurn, { turnId: "exact-turn", sequence: 42, settled: false });
    const queued = projection.upsertFromConversation({ ...snapshot, control: { ...snapshot.control, phase: "completedSuccess" }, queue: { ...snapshot.queue, items: [{}] } } as ConversationSnapshot, { createdAt: 1, lastActivityAt: 3 })[0];
    assert.equal(queued?.op === "session.upserted" && queued.session.actionTurn?.settled, false);
    syncer.ensureWorkspaceSubscription(workspace);
    const workspaceKey = resolveWorkspaceKey(workspace);
    lifecycle.fire({ ...workspace, workspaceKey, runtimeIdentity: { workspaceKey, generation: 1, identity: "synthetic" }, state: "available" });
    await tick();
    let seq = 0;
    const deliver = async (extra: Record<string, unknown>) => {
      const frame = sessionsIndexTopicFrameSchema.parse({ topic: `sessions-index/${workspaceKey}`, subscriptionId: "index", fromSeq: seq, toSeq: seq, sentAt: seq + 1,
        payload: { kind: "snapshot", snapshot: { protocolVersion: 1, workspaceId: workspaceKey, logEpoch: "epoch", sessions: [{ ...delta.session, ...extra }] } } });
      for (const physical of encodeTopicWireFrames(frame, { deliveryKind: seq === 0 ? "initial" : "online", topic: frame.topic, subscriptionId: "index", logicalFrameId: `frame-${seq}`, logicalFrameOrdinal: seq + 1, measurePhysicalFrameBytes: value => Buffer.byteLength(JSON.stringify(value)) })) wire.fire(physical);
      seq++;
      for (let i = 0; i < 5; i++) await tick();
    };
    await deliver({});
    assert.equal(states.at(-1)?.turnId, "exact-turn");
    assert.equal(states.at(-1)?.remoteSessionId, "route-one");
    assert.equal(states.at(-1)?.settled, false);
    await deliver({ phase: "completedSuccess", hasBackgroundWork: true });
    assert.equal(states.at(-1)?.settled, false);
    await deliver({ phase: "completedSuccess", hasQueuedInput: true });
    assert.equal(states.at(-1)?.settled, false);
    await deliver({ phase: "completedSuccess", actionTurn: { ...delta.session.actionTurn, settled: true } });
    assert.equal(states.at(-1)?.settled, true);
    await deliver({ actionTurn: undefined });
    assert.ok(revoked.includes("task-wire"));
    const before = revoked.length;
    await deliver({});
    lifecycle.fire({ ...workspace, workspaceKey, runtimeIdentity: { workspaceKey, generation: 1, identity: "synthetic" }, state: "unavailable" });
    assert.ok(revoked.length > before, "runtime loss revokes process admission");
  } finally {
    syncer.disposeAll();
    repo.close();
    await rm(root, { recursive: true, force: true });
  }
});
