// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/lifecycleStallAndContextComposition.row3324.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType, type SessionId } from "@orvlet/contracts";
import type { OrvletWorkspaceRef } from "@orvlet/shared";
import {
  SessionLifecycleController,
  SessionLifecycleError,
  type SessionLifecycleSnapshot,
} from "../../bootstrap/src/session-lifecycle/controller.ts";
import {
  createSessionResidentPoolHost,
  deactivateSessionRecord,
  getSessionLifecycle,
  readSessionBusyState,
  runWithSessionResidencyFinalization,
} from "../../bootstrap/src/orvlet-protocol/session-residency.ts";
import {
  executeSessionDeletion,
  previewSessionDeletion,
  previewSessionDeletionBatch,
  type SessionDeletionHost,
  type SessionDeletionSnapshot,
} from "../../bootstrap/src/orvlet-protocol/permanent-deletion.ts";
import {
  BackgroundSubagentStallClock,
  DEFAULT_BACKGROUND_SUBAGENT_STALL_FIRST_MS,
  DEFAULT_BACKGROUND_SUBAGENT_STALL_MAX_INTERVAL_MS,
  formatBackgroundSubagentStallNotification,
  isBackgroundSubagentStallReminderCurrent,
  noteSubagentActivity,
  type BackgroundSubagentStallReminder,
  type RuntimeTaskWithActivity,
} from "../src/subagent/background-stall.ts";
import { InMemoryRuntimeTaskRegistry } from "../src/runtime-task/registry.ts";
import {
  classifyContextComposition,
  classifyContextHeadroom,
  previewDraftContextComposition,
  projectContextCompositionToUsageSources,
  toContextCompositionCategories,
} from "../src/runtime/context-composition/classifier.ts";
import * as contextUsage from "../src/runtime/methods/context-usage.ts";
import { systemReminderAttachmentEntry, type RuntimeMessageEntry } from "../src/agent/message-history.ts";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// ── 1. SessionLifecycleController & session-residency wiring ──

test("SessionLifecycleController coalesces concurrent ensureReady/stop, enforces true drain before close, and isolates workspaces", async () => {
  const events: string[] = [];
  const snapshots: SessionLifecycleSnapshot[] = [];
  const activateStarted = deferred();
  const activateGate = deferred();
  const drainStarted = deferred();
  const drainGate = deferred();
  let runtimeLoaded = false;
  let activateCalls = 0;

  const localWorkspace: OrvletWorkspaceRef = {
    workspacePath: "/repo/app",
    workspaceKey: "/repo/app",
  };
  const remoteWorkspace: OrvletWorkspaceRef = {
    workspacePath: "/repo/app",
    workspaceIdentity: "remote:ssh:box:/repo/app",
    workspaceKey: "remote:ssh:box:/repo/app",
    remoteSessionId: "rem-1",
  };

  const controller = new SessionLifecycleController({
    exists: async () => true,
    hasRuntime: () => runtimeLoaded,
    validateActivation: async () => {},
    activate: async () => {
      activateCalls += 1;
      events.push("activate:start");
      activateStarted.resolve();
      await activateGate.promise;
      runtimeLoaded = true;
      events.push("activate:done");
    },
    assertCanStop: () => {},
    drain: async () => {
      events.push("drain:start");
      drainStarted.resolve();
      await drainGate.promise;
      events.push("drain:done");
    },
    release: async () => {
      events.push("release:store-close");
      runtimeLoaded = false;
    },
    onChange: (snap) => snapshots.push(snap),
  });

  // Concurrent ensureReady calls coalesce onto one single-flight activation.
  const readyA = controller.ensureReady("s1", localWorkspace);
  const readyB = controller.ensureReady("s1", localWorkspace);
  await activateStarted.promise;
  assert.equal(controller.getSnapshotSync("s1").state, "starting");

  // Conflicting remote identity with identical path is rejected immediately.
  await assert.rejects(
    controller.ensureReady("s1", remoteWorkspace),
    (err: unknown) => err instanceof SessionLifecycleError && err.code === "conflict",
  );

  activateGate.resolve();
  await Promise.all([readyA, readyB]);
  assert.equal(activateCalls, 1);
  assert.equal(controller.isReady("s1"), true);

  // Concurrent stop calls coalesce and run true drain strictly before release/store close.
  const stopA = controller.stop("s1");
  const stopB = controller.stop("s1");
  await drainStarted.promise;
  assert.equal(controller.isStopping("s1"), true);
  drainGate.resolve();
  await Promise.all([stopA, stopB]);

  assert.equal(controller.getSnapshotSync("s1").state, "unloaded");
  assert.deepEqual(events, [
    "activate:start",
    "activate:done",
    "drain:start",
    "drain:done",
    "release:store-close",
  ]);
  assert.deepEqual(
    snapshots.map((s) => s.state),
    ["starting", "ready", "stopping", "unloaded"],
  );
});

test("SessionLifecycleController latches faulted on teardown failure and requires explicit resetFault recovery", async () => {
  let runtimeLoaded = true;
  let releaseFail = true;
  let recoverCalls = 0;

  const controller = new SessionLifecycleController({
    exists: async () => true,
    hasRuntime: () => runtimeLoaded,
    validateActivation: async () => {},
    activate: async () => {
      runtimeLoaded = true;
    },
    assertCanStop: () => {},
    release: async () => {
      if (releaseFail) throw new Error("subagent drain timed out");
      runtimeLoaded = false;
    },
    recoverFault: async () => {
      recoverCalls += 1;
      runtimeLoaded = false;
    },
    now: () => 1_700_000_000_000,
  });

  await assert.rejects(controller.stop("s-fault"), /subagent drain timed out/);
  assert.equal(controller.isFaulted("s-fault"), true);
  assert.equal(controller.getSnapshotSync("s-fault").faultedAt, 1_700_000_000_000);

  // Automatic ensureReady / restart / stop are refused while faulted (prevents duplicate runtimes).
  for (const op of [
    () => controller.ensureReady("s-fault"),
    () => controller.restart("s-fault"),
    () => controller.stop("s-fault"),
  ]) {
    await assert.rejects(
      op,
      (err: unknown) => err instanceof SessionLifecycleError && err.code === "recoveryRequired",
    );
  }

  // Explicit resetFault with restart runs recoverFault, verifies runtime detached, and restarts cleanly.
  releaseFail = false;
  await controller.resetFault("s-fault", { restart: true });
  assert.equal(recoverCalls, 1);
  assert.equal(controller.isFaulted("s-fault"), false);
  assert.equal(controller.isReady("s-fault"), true);
});

test("session-residency wires lifecycle true drain for finalization leases and residency facts", async () => {
  const order: string[] = [];
  const finalizationGate = deferred();
  const record = {
    app: {
      runtime: { hasResidencyBlockingWork: () => false },
      close: async () => {
        order.push("app.close");
      },
    },
    eventStore: {
      deleteSession: async () => {
        order.push("eventStore.deleteSession");
      },
    },
    unsubscribe: () => order.push("unsubscribe"),
    updatedAt: 100,
    persistence: "immediate" as const,
  };
  const context = {
    sessions: new Map([["s-res", record]]),
    v4Interactions: { hasPendingForSession: () => false },
    v4Gateway: {
      assertSessionRuntimeDeactivatable: () => {},
      deactivateSession: () => order.push("gateway.deactivateSession"),
      disposeSession: () => {},
      hasResidencyBlockingCommands: () => false,
      hasConversationSubscribers: () => false,
    },
    deps: {},
    notify: () => {},
    requestClient: async () => {
      throw new Error("unused");
    },
    appRuntimePreferences: {
      askUserQuestionAutoResolutionEnabled: false,
      modelIoFullRetentionEnabled: false,
      dynamicWorkflowEnabled: false,
    },
  };

  const finalization = runWithSessionResidencyFinalization(record, async () => {
    order.push("finalization:active");
    await finalizationGate.promise;
    order.push("finalization:done");
  });

  assert.equal(readSessionBusyState(context as never, "s-res"), "busy");
  const poolHost = createSessionResidentPoolHost(context as never);
  assert.equal(poolHost.readResidencyFacts("s-res")?.hasResidencyBlockingWork, true);

  const deactivation = deactivateSessionRecord(context as never, "s-res");
  // Wait a tick: drain waits for finalization before release runs.
  await Promise.resolve();
  assert.deepEqual(order, ["finalization:active"]);

  finalizationGate.resolve();
  await Promise.all([finalization, deactivation]);
  assert.deepEqual(order, [
    "finalization:active",
    "finalization:done",
    "unsubscribe",
    "gateway.deactivateSession",
    "app.close",
    "eventStore.deleteSession",
  ]);
  assert.equal(getSessionLifecycle(context as never).getSnapshotSync("s-res").state, "unloaded");
});

// ── 2. Two-Phase Fork-Safe Permanent Deletion ──

test("two-phase permanent deletion refuses running sessions, preserves fork-referenced artifacts, and computes batch preview metrics", async () => {
  const workspace = { workspacePath: "/repo/work" };
  const removedCalls: Array<{ sessionId: string; retained: readonly string[] }> = [];
  const began: string[] = [];
  const completed: string[] = [];
  const released: string[] = [];
  const forgotten: string[] = [];

  const snapshots = new Map<string, SessionDeletionSnapshot>([
    [
      "s-idle",
      {
        revision: "rev-1",
        sessionIds: ["s-idle"],
        forks: ["s-fork"],
        references: [{ sessionId: "s-idle", artifactId: "art-shared", referencedBySessionId: "s-fork" }],
        workspacePath: "/repo/work",
        foreignRuntime: false,
        localRuntimeIds: ["s-idle"],
        pendingWork: false,
        deleting: false,
        completed: false,
      },
    ],
    [
      "s-running",
      {
        revision: "rev-2",
        sessionIds: ["s-running"],
        forks: [],
        references: [],
        workspacePath: "/repo/work",
        foreignRuntime: false,
        localRuntimeIds: ["s-running"],
        pendingWork: false,
        deleting: false,
        completed: false,
      },
    ],
  ]);

  const filesBySession = new Map([
    [
      "s-idle",
      [
        { kind: "artifact" as const, name: "art-shared.png", relativePath: "s-idle/art-shared.png", bytes: 4_000 },
        { kind: "artifact" as const, name: "art-unreferenced.png", relativePath: "s-idle/art-unreferenced.png", bytes: 1_500 },
        { kind: "transcript" as const, name: "events.jsonl", relativePath: "s-idle/events.jsonl", bytes: 500 },
      ],
    ],
    [
      "s-running",
      [{ kind: "transcript" as const, name: "events.jsonl", relativePath: "s-running/events.jsonl", bytes: 9_000 }],
    ],
  ]);

  const host: SessionDeletionHost = {
    store: {
      inspectSessionDeletions: async (targets) =>
        targets.map((target) => {
          const snap = snapshots.get(target.sessionId)!;
          return target.scanArtifactReferences ? snap : { ...snap, references: [] };
        }),
      beginSessionDeletion: async (sessionId) => {
        began.push(sessionId);
      },
      completeSessionDeletion: async (sessionId) => {
        completed.push(sessionId);
      },
    },
    files: {
      listSessionFiles: async (sessionId) => filesBySession.get(sessionId) ?? [],
      removeSession: async (sessionId, retainedArtifactIds) => {
        removedCalls.push({ sessionId, retained: [...retainedArtifactIds] });
      },
    },
    busy: (sessionId) => sessionId === "s-running",
    loaded: () => true,
    release: async (sessionId) => {
      released.push(sessionId);
    },
    forget: (sessionId) => {
      forgotten.push(sessionId);
    },
  };

  // Batch preview reports exact reclaimableBytes (excluding retained fork artifact + running session),
  // protectedRunningIds, and sharedArtifactCount.
  const batch = await previewSessionDeletionBatch(host, [
    { sessionId: "s-idle", workspace },
    { sessionId: "s-running", workspace },
  ]);
  assert.equal(batch.reclaimableBytes, 2_000);
  assert.deepEqual(batch.protectedRunningIds, ["s-running"]);
  assert.equal(batch.sharedArtifactCount, 1);

  // Refuses running session without touching store or files.
  const runningPreview = await previewSessionDeletion(host, { sessionId: "s-running", workspace });
  const runningExec = await executeSessionDeletion(host, {
    sessionId: "s-running",
    workspace,
    revision: runningPreview.revision,
    operationId: "op-running",
  });
  assert.equal(runningExec.status, "blocked");
  assert.equal(runningExec.reason, "running");

  // Refuses workspace identity mismatch (remote vs local with same path).
  await assert.rejects(
    previewSessionDeletion(host, {
      sessionId: "s-idle",
      workspace: { workspacePath: "/repo/work", workspaceIdentity: "remote:ssh:prod:/repo/work" },
    }),
    /session-data\.identity-mismatch/,
  );

  // Refuses stale revision.
  const idlePreview = await previewSessionDeletion(host, { sessionId: "s-idle", workspace });
  const staleExec = await executeSessionDeletion(host, {
    sessionId: "s-idle",
    workspace,
    revision: "stale-revision",
    operationId: "op-stale",
  });
  assert.equal(staleExec.status, "blocked");
  assert.equal(staleExec.reason, "changed");

  // Succeeds with valid revision: retains `art-shared` and executes Phase 1 -> release -> remove -> Phase 2.
  const okExec = await executeSessionDeletion(host, {
    sessionId: "s-idle",
    workspace,
    revision: idlePreview.revision,
    operationId: "op-idle",
  });
  assert.equal(okExec.status, "deleted");
  assert.equal(okExec.retainedArtifacts, 1);
  assert.equal(okExec.reclaimedBytes, 2_000);
  assert.deepEqual(began, ["s-idle"]);
  assert.deepEqual(released, ["s-idle"]);
  assert.deepEqual(removedCalls, [{ sessionId: "s-idle", retained: ["art-shared"] }]);
  assert.deepEqual(completed, ["s-idle"]);
  assert.deepEqual(forgotten, ["s-idle"]);
});

// ── 3. Background Subagent Stall Detector ──

test("BackgroundSubagentStallClock tracks real progress, ignores Bash heartbeats, pauses on approval/question, backs off 15m->30m->1h->2h->4h cap, and validates dequeue staleness", () => {
  let now = 1_000_000;
  let scheduledCallback: (() => void) | null = null;
  let scheduledDelay: number | null = null;
  const reminders: BackgroundSubagentStallReminder[] = [];

  const registry = new InMemoryRuntimeTaskRegistry();
  const baseTask: RuntimeTaskWithActivity = {
    taskId: "agent-1",
    agentId: "agent-1",
    agentType: "Explore",
    description: "Run <integration> & build suite",
    status: "running",
    type: "local_agent",
    startedAt: new Date(now),
    isBackgrounded: true,
    executionId: "exec-1",
  };
  registry.register(baseTask);

  const clock = new BackgroundSubagentStallClock({
    now: () => now,
    liveAgents: () =>
      Object.values(registry.all()).filter(
        (task): task is RuntimeTaskWithActivity => task.type === "local_agent" && task.status === "running",
      ),
    remind: (reminder) => reminders.push(reminder),
    setTimer: (cb, delayMs) => {
      scheduledCallback = cb;
      scheduledDelay = delayMs;
      return () => {
        if (scheduledCallback === cb) scheduledCallback = null;
      };
    },
  });

  // Start a Bash tool at t=1_000_000; noisy ToolCallProgress heartbeats do NOT advance lastProgressAt.
  noteSubagentActivity(
    registry,
    "agent-1",
    { type: SessionEventType.ToolCallScheduled, payload: { toolCallId: "tc-1", toolName: "Bash", input: { command: "pnpm test <all>" } } },
    now,
    "exec-1",
  );
  noteSubagentActivity(
    registry,
    "agent-1",
    { type: SessionEventType.ToolCallStarted, payload: { toolCallId: "tc-1", toolName: "Bash" } },
    now,
    "exec-1",
  );
  clock.reconcile();
  assert.equal(scheduledDelay, DEFAULT_BACKGROUND_SUBAGENT_STALL_FIRST_MS);

  // Advance 10m and emit noisy Bash ToolCallProgress heartbeats -> lastProgressAt stays at 1_000_000.
  now += 10 * 60_000;
  noteSubagentActivity(
    registry,
    "agent-1",
    { type: SessionEventType.ToolCallProgress, payload: { toolCallId: "tc-1", stdout: "still running..." } },
    now,
    "exec-1",
  );
  clock.reconcile();
  assert.equal((registry.get("agent-1") as RuntimeTaskWithActivity).activity?.lastProgressAt, 1_000_000);
  assert.equal(scheduledDelay, 5 * 60_000);

  // Verify exponential backoff: 15m -> 30m -> 1h -> 2h -> 4h -> 4h cap.
  const expectedNextIntervals = [
    30 * 60_000,
    60 * 60_000,
    2 * 60 * 60_000,
    4 * 60 * 60_000,
    DEFAULT_BACKGROUND_SUBAGENT_STALL_MAX_INTERVAL_MS,
  ];
  const stepDelays = [5 * 60_000, 30 * 60_000, 60 * 60_000, 2 * 60 * 60_000, 4 * 60 * 60_000];
  for (let i = 0; i < stepDelays.length; i += 1) {
    now += stepDelays[i]!;
    scheduledCallback?.();
    assert.equal(reminders.length, i + 1);
    assert.equal(reminders[i]!.nextReportInMs, expectedNextIntervals[i]);
  }

  // XML formatting uses <background-agent-stall>, never <task-notification>, and escapes untrusted XML.
  const xml = formatBackgroundSubagentStallNotification(reminders[0]!);
  assert.ok(xml.includes("<background-agent-stall>"));
  assert.ok(!xml.includes("<task-notification>"));
  assert.ok(xml.includes("Run &lt;integration&gt; &amp; build suite"));
  assert.ok(xml.includes("pnpm test &lt;all&gt;"));

  // Pending user approval pauses scheduling completely.
  noteSubagentActivity(
    registry,
    "agent-1",
    { type: SessionEventType.PermissionRequested, payload: { toolCallId: "tc-2", requestId: "perm-1" } },
    now,
    "exec-1",
  );
  clock.reconcile();
  assert.equal(scheduledCallback, null);

  // Dequeue staleness check rejects notices while waiting for approval.
  assert.equal(
    isBackgroundSubagentStallReminderCurrent(registry.get("agent-1") as RuntimeTaskWithActivity, {
      executionId: "exec-1",
      lastProgressAt: reminders[0]!.lastProgressAt,
    }),
    false,
  );

  // Resolving approval resets lastProgressAt to resolution time and restarts the 15m clock.
  now += 25 * 60_000;
  noteSubagentActivity(
    registry,
    "agent-1",
    { type: SessionEventType.PermissionResolved, payload: { toolCallId: "tc-2", requestId: "perm-1" } },
    now,
    "exec-1",
  );
  clock.reconcile();
  assert.equal(scheduledDelay, DEFAULT_BACKGROUND_SUBAGENT_STALL_FIRST_MS);

  // Pending user question (`AskUserQuestion`) also pauses scheduling.
  noteSubagentActivity(
    registry,
    "agent-1",
    { type: SessionEventType.ToolCallStarted, payload: { toolCallId: "tc-q", toolName: "AskUserQuestion" } },
    now,
    "exec-1",
  );
  clock.reconcile();
  assert.equal(scheduledCallback, null);

  // Completing the user question resumes the clock; dequeue validation checks exact (executionId, lastProgressAt).
  now += 5 * 60_000;
  noteSubagentActivity(
    registry,
    "agent-1",
    { type: SessionEventType.ToolCallResult, payload: { toolCallId: "tc-q" } },
    now,
    "exec-1",
  );
  const currentTask = registry.get("agent-1") as RuntimeTaskWithActivity;
  assert.equal(
    isBackgroundSubagentStallReminderCurrent(currentTask, {
      executionId: "exec-1",
      lastProgressAt: now,
    }),
    true,
  );
  assert.equal(
    isBackgroundSubagentStallReminderCurrent(currentTask, {
      executionId: "exec-old",
      lastProgressAt: now,
    }),
    false,
  );
  assert.equal(
    isBackgroundSubagentStallReminderCurrent(currentTask, {
      executionId: "exec-1",
      lastProgressAt: now - 1,
    }),
    false,
  );
  clock.dispose();
});

// ── 4. Unified context-composition classifier & side-effect-free draft preview ──

test("classifyContextComposition counts reminders/MCS, bills deferLoading at stub cost, separates app__ and compact_summary, and previewDraftContextComposition has zero side effects", () => {
  const hugeSchema = {
    type: "object",
    properties: Object.fromEntries(
      Array.from({ length: 40 }, (_, i) => [`field_${i}`, { type: "string", description: "x".repeat(80) }]),
    ),
  };

  const compactEntry = {
    message: { role: "user" as const, content: "Compacted conversation summary of prior 20 turns." },
    metadata: { source: "real_user" as const, compactBoundary: true },
  } as unknown as RuntimeMessageEntry;

  const breakdown = classifyContextComposition({
    sections: [
      { name: "identity", source: "identity", injectionTarget: "system", chars: 400, tokens: 100 },
      { name: "tools_guide", source: "tools", injectionTarget: "system", chars: 200, tokens: 50 },
    ],
    messages: [
      { role: "system", content: "Leading system prompt" },
      { role: "user", content: "<system-reminder>\nEnvironment changed\n</system-reminder>" },
      { role: "system", content: "Mid-conversation system reminder about mode" },
      compactEntry.message,
      { role: "user", content: "Fix the bug in parser.ts" },
    ],
    sourceEntries: [
      undefined,
      systemReminderAttachmentEntry("shell_environment_change", "Environment changed"),
      systemReminderAttachmentEntry("runtime_mode", "Mid-conversation system reminder about mode"),
      compactEntry,
      { message: { role: "user", content: "Fix the bug in parser.ts" }, metadata: { source: "real_user" } },
    ],
    tools: [
      { name: "Read", description: "Read a file", inputSchema: { type: "object" } },
      { name: "app__open_file", description: "Open file in app", inputSchema: { type: "object" } },
      { name: "mcp__git__status", description: "Git status", inputSchema: { type: "object" } },
      {
        name: "mcp__heavy__search",
        description: "Deferred heavy search",
        inputSchema: hugeSchema,
        deferLoading: true,
      },
    ] as never,
  });

  const byId = new Map(breakdown.categories.map((cat) => [cat.id, cat]));
  assert.ok((byId.get("reminders")?.tokens ?? 0) > 0, "both <system-reminder> and MCS reminders are counted");
  assert.equal(byId.get("reminders")?.items.length, 2);
  assert.ok((byId.get("app_tool_schemas")?.tokens ?? 0) > 0, "app__ tools are separated into app_tool_schemas");
  assert.ok((byId.get("compact_summary")?.tokens ?? 0) > 0, "compact_summary is separated from messages");

  // Deferred tool is billed at { name, description } stub cost — vastly smaller than hugeSchema.
  const deferredTokens = byId.get("deferred_tool_schemas")?.tokens ?? 0;
  assert.ok(deferredTokens > 0 && deferredTokens < 40, `expected small stub cost, got ${deferredTokens}`);

  // Coarse projection maps reminders -> meta_user_context, app__ -> system_tool_schemas,
  // deferred mcp__ -> mcp_tool_schemas, compact_summary -> messages.
  const coarse = new Map(
    projectContextCompositionToUsageSources(breakdown).map((item) => [item.source, item.tokens]),
  );
  assert.ok((coarse.get("meta_user_context") ?? 0) >= (byId.get("reminders")?.tokens ?? 0));
  assert.ok((coarse.get("mcp_tool_schemas") ?? 0) >= deferredTokens);

  // Wire-safe truncation & 200-item / 512-char cap (scaled for 1M-context workspaces).
  const wireCategories = toContextCompositionCategories({
    categories: [
      {
        id: "system_tool_schemas",
        chars: 1000,
        tokens: 250,
        items: Array.from({ length: 215 }, (_, i) => ({
          name: `${"tool_".repeat(120)}${i}`,
          chars: 20,
          tokens: i + 1,
        })),
      },
    ],
  });
  assert.equal(wireCategories[0]!.items?.length, 200);
  assert.ok(wireCategories[0]!.items![0]!.name.length <= 512);

  // Headroom thresholds align with specs/context-accounting.md.
  assert.equal(classifyContextHeadroom(50_000, 100_000).headroomState, "safe");
  assert.equal(classifyContextHeadroom(85_000, 100_000).headroomState, "warning");
  assert.equal(classifyContextHeadroom(96_000, 100_000).headroomState, "critical");
  assert.equal(classifyContextHeadroom(96_000, 100_000).shouldTriggerCompaction, true);
  assert.equal(classifyContextHeadroom(105_000, 100_000).headroomState, "overflow");

  // Side-effect-free draft preview never mutates input entries or deferred state.
  const frozenEntries: readonly RuntimeMessageEntry[] = Object.freeze([
    Object.freeze({
      message: Object.freeze({ role: "user" as const, content: "Draft prompt" }),
      metadata: Object.freeze({ source: "real_user" as const }),
    }),
  ]);
  const preview = previewDraftContextComposition({
    sessionId: "sess-draft" as SessionId,
    revision: 3,
    measuredAt: 123_456,
    model: { providerId: "local", modelId: "qwen3", contextWindow: 32_768 },
    sections: [{ name: "identity", source: "identity", injectionTarget: "system", chars: 400, tokens: 100 }],
    entries: frozenEntries,
    pendingAnnouncements: [systemReminderAttachmentEntry("runtime_mode", "Plan mode is active")],
    tools: [
      { name: "app__list_tasks", description: "List tasks", inputSchema: { type: "object" } },
      { name: "DeferredSearch", description: "Search docs", inputSchema: hugeSchema, deferLoading: true },
    ] as never,
  });
  assert.equal(preview.phase, "draft-preview");
  assert.equal(preview.revision, 3);
  assert.equal(frozenEntries.length, 1);
  assert.ok(preview.categories.some((cat) => cat.id === "reminders"));
  assert.ok(preview.categories.some((cat) => cat.id === "app_tool_schemas"));
  assert.ok(preview.categories.some((cat) => cat.id === "deferred_tool_schemas"));

  // buildContextUsageSnapshot uses the unified classifier and exposes appTools & deferredTools.
  const fakeRuntime = {
    latestContextBuildResult: {
      sections: [{ name: "identity", source: "identity", injectionTarget: "system", cacheHint: "stable", chars: 400, tokens: 100 }],
    },
    skillLoadOutcome: undefined,
    estimatedMetric: contextUsage.estimatedMetric,
    estimatedMetricFromKnown: contextUsage.estimatedMetricFromKnown,
    sumMetrics: contextUsage.sumMetrics,
    buildContextUsageCategory: contextUsage.buildContextUsageCategory,
    buildToolUsageDetail: contextUsage.buildToolUsageDetail,
    buildSkillUsageDetails: contextUsage.buildSkillUsageDetails,
    buildMessageRoleBreakdown: contextUsage.buildMessageRoleBreakdown,
  };
  const snapshot = contextUsage.buildContextUsageSnapshot.call(fakeRuntime as never, {
    messages: [{ role: "user", content: "<system-reminder>\nNotice\n</system-reminder>" }, { role: "user", content: "Hi" }],
    tools: [
      { name: "app__open_file", description: "Open", inputSchema: { type: "object" } },
      { name: "DeferredTool", description: "Stub", inputSchema: hugeSchema, deferLoading: true },
    ],
    model: { providerId: "local", modelId: "qwen3" },
  } as never);
  assert.equal((snapshot.appTools as unknown[]).length, 1);
  assert.equal((snapshot.deferredTools as unknown[]).length, 1);
  const snapCategories = snapshot.compositionCategories as Array<{ id: string }>;
  assert.ok(snapCategories.some((cat) => cat.id === "reminders"));
  assert.ok(snapCategories.some((cat) => cat.id === "deferred_tool_schemas"));
});
