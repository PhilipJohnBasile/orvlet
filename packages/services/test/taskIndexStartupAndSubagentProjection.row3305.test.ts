// Row 3305: Parity wiring for authoritative sessions-index projection for startup phases,
// provider brand & parked-on-subagents status.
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
  type SessionSummary,
  type SessionsIndexTopicWireCandidate,
} from "@orvlet/shared/orvlet-protocol-v4";
import {
  buildBaselineMetaFromSummary,
  createOrvletTaskIndexSyncer,
} from "../src/orvlet-agent/orvletTaskIndexSyncer.js";
import { TaskIndexRepo } from "../src/session/taskIndexRepo.js";
import type {
  IOrvletAgentService,
  OrvletAgentRuntimeLifecycleEvent,
  OrvletAgentWorkspaceTarget,
} from "../src/orvlet-agent/orvletAgent.js";
import { createOrvletTaskServiceAdapter } from "../src/orvlet-agent/orvletTaskServiceAdapter.js";

test("buildBaselineMetaFromSummary projects startup and subagent fields when present", () => {
  const target: OrvletAgentWorkspaceTarget = { workspacePath: "/workspace/project" };
  const summary: SessionSummary = {
    sessionId: "task-startup-1",
    workspaceId: "/workspace/project",
    title: "Task with startup and subagents",
    phase: "prewarming",
    sessionEnded: false,
    hasBackgroundWork: false,
    providerBrand: "Claude Code",
    startupPhase: "Authenticating with provider...",
    parkedOnSubagents: true,
    activeSubagentCount: 2,
    createdAt: 1000,
    lastActivityAt: 2000,
  };

  const meta = buildBaselineMetaFromSummary(target, summary);
  assert.equal(meta.providerBrand, "Claude Code");
  assert.equal(meta.startupPhase, "Authenticating with provider...");
  assert.equal(meta.parkedOnSubagents, true);
  assert.equal(meta.activeSubagentCount, 2);
  assert.equal(meta.status, "running");
});

test("buildBaselineMetaFromSummary strictly omits startup and subagent fields when absent (backward compatibility)", () => {
  const target: OrvletAgentWorkspaceTarget = { workspacePath: "/workspace/project" };
  const summary: SessionSummary = {
    sessionId: "task-legacy-1",
    workspaceId: "/workspace/project",
    title: "Legacy task",
    phase: "running",
    sessionEnded: false,
    hasBackgroundWork: false,
    createdAt: 1000,
    lastActivityAt: 2000,
  };

  const meta = buildBaselineMetaFromSummary(target, summary);
  assert.equal(meta.providerBrand, undefined);
  assert.equal(meta.startupPhase, undefined);
  assert.equal(meta.parkedOnSubagents, undefined);
  assert.equal(meta.activeSubagentCount, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(meta, "providerBrand"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(meta, "startupPhase"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(meta, "parkedOnSubagents"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(meta, "activeSubagentCount"), false);
});

test("buildBaselineMetaFromSummary derives activeSubagentCount from activity when subagents are running", () => {
  const target: OrvletAgentWorkspaceTarget = { workspacePath: "/workspace/project" };
  const summary: SessionSummary = {
    sessionId: "task-derived-1",
    workspaceId: "/workspace/project",
    title: "Derived subagents task",
    phase: "running",
    sessionEnded: false,
    hasBackgroundWork: false,
    parkedOnSubagents: true,
    activity: {
      inputTokens: 100,
      outputTokens: 50,
      subagentsRunning: 3,
      subagentsEnded: 1,
      subagents: [],
    },
    createdAt: 1000,
    lastActivityAt: 2000,
  };

  const meta = buildBaselineMetaFromSummary(target, summary);
  assert.equal(meta.parkedOnSubagents, true);
  assert.equal(meta.activeSubagentCount, 3);
});

test("buildBaselineMetaFromSummary does not derive parkedOnSubagents when parent turn is not parked", () => {
  const target: OrvletAgentWorkspaceTarget = { workspacePath: "/workspace/project" };
  const summary: SessionSummary = {
    sessionId: "task-unparked-1",
    workspaceId: "/workspace/project",
    title: "Running alongside subagents task",
    phase: "running",
    sessionEnded: false,
    hasBackgroundWork: false,
    activity: {
      inputTokens: 100,
      outputTokens: 50,
      subagentsRunning: 2,
      subagentsEnded: 0,
      subagents: [],
    },
    createdAt: 1000,
    lastActivityAt: 2000,
  };

  const meta = buildBaselineMetaFromSummary(target, summary);
  assert.equal(meta.parkedOnSubagents, undefined);
  assert.equal(meta.activeSubagentCount, 2);
});

test("orvletTaskIndexSyncer seeds and updates startupPhase, providerBrand, parkedOnSubagents and activeSubagentCount", async (t) => {
  const workspace: OrvletAgentWorkspaceTarget = { workspacePath: "/private/worktrees/row3305/project" };
  const temp = await mkdtemp(join(tmpdir(), "row3305-task-index-"));
  const repo = new TaskIndexRepo(join(temp, "tasks-index.sqlite"));
  t.after(async () => {
    repo.close();
    await rm(temp, { recursive: true, force: true });
  });

  const lifecycle = new Emitter<OrvletAgentRuntimeLifecycleEvent>();
  const wire = new Emitter<SessionsIndexTopicWireCandidate>();
  const config = new Emitter<never>();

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
    async readSession() {
      throw new Error("not needed");
    },
  } as unknown as IOrvletAgentService;

  const syncer = createOrvletTaskIndexSyncer({ agentService, taskIndexRepo: repo });
  const service = createOrvletTaskServiceAdapter({ orvletAgentService: agentService, taskIndexRepo: repo, taskIndexSyncer: syncer });
  const emittedReasons: string[] = [];
  service.onDynamicWorkspaceEvent(workspace)((event) => {
    const changed = event as { reason?: string };
    if (changed.reason) emittedReasons.push(changed.reason);
  });

  const workspaceId = resolveWorkspaceKey(workspace);
  const topic = `sessions-index/${workspaceId}`;
  let seq = 0;

  const deliver = (sessions: Array<Record<string, unknown>>) => {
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
          sessions: sessions.map((s) => ({
            workspaceId,
            title: "Task",
            sessionEnded: false,
            hasBackgroundWork: false,
            createdAt: 1,
            lastActivityAt: seq + 1,
            ...s,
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
    })) {
      wire.fire(physical);
    }
    seq += 1;
  };

  syncer.ensureWorkspaceSubscription(workspace);
  lifecycle.fire({
    ...workspace,
    workspaceKey: workspaceId,
    runtimeIdentity: { workspaceKey: workspaceId, generation: 1, identity: "runtime-1" },
    state: "available",
  });

  // 1. Initial snapshot with authoritative fields
  deliver([
    {
      sessionId: "task-active",
      title: "Authoritative Task",
      phase: "prewarming",
      providerBrand: "Codex",
      startupPhase: "Prewarming runtime container...",
    },
  ]);

  // Give asynchronous SQLite writes a turn to settle
  await new Promise<void>((resolve) => setImmediate(resolve));

  const initialRecord = await repo.getTaskMeta({
    workspacePath: workspace.workspacePath,
    taskId: "task-active",
  });
  assert.ok(initialRecord);
  assert.equal(initialRecord.providerBrand, "Codex");
  assert.equal(initialRecord.startupPhase, "Prewarming runtime container...");
  assert.equal(initialRecord.parkedOnSubagents, undefined);

  // 2. Online update transitioning to parked on subagents
  deliver([
    {
      sessionId: "task-active",
      title: "Authoritative Task",
      phase: "running",
      providerBrand: "Codex",
      parkedOnSubagents: true,
      activeSubagentCount: 2,
    },
  ]);

  await new Promise<void>((resolve) => setImmediate(resolve));

  const updatedRecord = await repo.getTaskMeta({
    workspacePath: workspace.workspacePath,
    taskId: "task-active",
  });
  assert.ok(updatedRecord);
  assert.equal(updatedRecord.providerBrand, "Codex");
  assert.equal(updatedRecord.parkedOnSubagents, true);
  assert.equal(updatedRecord.activeSubagentCount, 2);
  assert.ok(emittedReasons.includes("task_meta_changed"));
});
