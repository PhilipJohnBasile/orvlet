// Wave 3A tests: Focus-ranked snapshot coalescing across SessionDataLayer,
// FocusRankedSnapshotCoalescer, and WindowHostControllerProjection
// (specs/runtime-and-ui-performance.md §2).
import assert from "node:assert/strict";
import test from "node:test";
import {
  applyConversationDeltas,
  CONTROLLER_TASKS_INDEX_TOPIC,
  type ConversationDelta,
  type ConversationSnapshot,
  type ConversationTopicFrame,
  type WindowHostControllerTaskFrame,
} from "@orvlet/shared/orvlet-protocol-v4";
import {
  FocusRankedSnapshotCoalescer,
  isCriticalConversationFrame,
} from "../../client/src/conversation/focusRankedSnapshotCoalescer.js";
import { SessionDataLayer } from "../../client/src/conversation/SessionDataLayer.js";
import type {
  ConversationFrameDeliveryContext,
  ConversationTransport,
} from "../../client/src/conversation/transport.js";
import { createWindowHostControllerProjection } from "../../desktop/src/host/windowHostControllerProjection.js";

function makeSnapshot(overrides: Partial<ConversationSnapshot> = {}): ConversationSnapshot {
  return {
    protocolVersion: 1,
    sessionId: overrides.sessionId ?? "sess_1",
    logEpoch: overrides.logEpoch ?? "epoch_1",
    seq: overrides.seq ?? 1,
    revision: overrides.revision ?? 1,
    control: overrides.control ?? {
      phase: "running",
      sessionEnded: false,
      canStop: true,
      stopState: "stoppable",
      stopTargetKind: "assistant",
      activeWorks: [],
      lastError: null,
      apiRetry: null,
    },
    availability: {
      fork: { allowed: true },
      compact: { allowed: true },
      switchModelConfig: { allowed: true },
      setFollowupMode: { allowed: true },
      queueEdit: { allowed: true },
      sendQueuedNow: { allowed: true },
      pauseGoal: { allowed: false, reasonCode: "none" },
      resumeGoal: { allowed: false, reasonCode: "none" },
    },
    inputRouting: { mode: "enqueue" },
    meta: { title: "Test", titleSource: "default" },
    config: {
      provider: "orvlet-agent",
      mode: "agent",
      model: "claude-sonnet-4",
      thoughtLevel: "medium",
      followupMode: "queue",
    },
    modelTransition: null,
    usage: {
      contextWindow: null,
      cumulative: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    },
    queue: { items: [], autoDrain: true },
    pendingInteractions: overrides.pendingInteractions ?? [],
    pendingCommands: [],
    backgroundWorks: [],
    goal: null,
    plan: null,
    workspaceHookAdmission: null,
    interruption: overrides.interruption ?? null,
    transcriptSave: null,
    rows: overrides.rows ?? {
      window: [
        {
          kind: "assistantText",
          rowId: 10,
          turnId: "turn_1",
          createdAt: 1,
          createdAtSeq: 1,
          text: "",
          state: "streaming",
        },
      ],
      totalCount: 1,
      firstRowId: 10,
    },
  };
}

function makeDeltaFrame(
  sessionId: string,
  fromSeq: number,
  toSeq: number,
  deltas: ConversationDelta[],
  subscriptionId = "sub_1",
): ConversationTopicFrame {
  return {
    topic: `conversation/${sessionId}`,
    subscriptionId,
    fromSeq,
    toSeq,
    sentAt: 1_000 + toSeq,
    payload: { kind: "deltas", deltas },
  };
}

test("focused topics deliver immediately (0ms) while background topics coalesce intermediate frames monotonically", async () => {
  const delivered: ConversationTopicFrame[] = [];
  const coalescer = new FocusRankedSnapshotCoalescer({
    visibleUnfocusedDelayMs: 30,
    backgroundDelayMs: 80,
    onDeliver: (frame) => delivered.push(frame),
  });
  try {
    coalescer.setTopicFocusRank("conversation/active", "focused");
    coalescer.setTopicFocusRank("conversation/bg", "background");

    // Focused topic dispatches synchronously on every streaming delta.
    coalescer.accept(
      makeDeltaFrame("active", 1, 2, [{ op: "row.delta", rowId: 10, path: "text", append: "Hi" }]),
    );
    coalescer.accept(
      makeDeltaFrame("active", 2, 3, [{ op: "row.delta", rowId: 10, path: "text", append: "!" }]),
    );
    assert.equal(delivered.length, 2, "focused frames must deliver immediately");

    // Background topic coalesces 4 consecutive deltas into 1 contiguous frame [1 -> 5].
    const bgDeltas: ConversationDelta[] = [
      { op: "row.delta", rowId: 10, path: "text", append: "A" },
      { op: "row.delta", rowId: 10, path: "text", append: "B" },
      { op: "row.delta", rowId: 10, path: "text", append: "C" },
      { op: "row.delta", rowId: 10, path: "text", append: "D" },
    ];
    bgDeltas.forEach((delta, idx) => {
      coalescer.accept(makeDeltaFrame("bg", idx + 1, idx + 2, [delta]));
    });
    assert.equal(delivered.length, 2, "background non-critical deltas wait for background cadence");

    await new Promise((resolve) => setTimeout(resolve, 110));
    assert.equal(delivered.length, 3, "4 background frames coalesce into 1 delivered frame");
    const merged = delivered[2]!;
    assert.equal(merged.fromSeq, 1);
    assert.equal(merged.toSeq, 5);
    assert.equal(merged.payload.kind, "deltas");
    if (merged.payload.kind === "deltas") {
      // Bit-for-bit equivalence with uncoalesced application.
      const base = makeSnapshot({ sessionId: "bg" });
      const uncoalesced = applyConversationDeltas(base, bgDeltas);
      const coalesced = applyConversationDeltas(base, merged.payload.deltas);
      assert.deepEqual(coalesced, uncoalesced);
    }
  } finally {
    coalescer.dispose();
  }
});

test("critical transitions bypass background delay immediately without dropping prior buffered deltas", () => {
  const delivered: ConversationTopicFrame[] = [];
  const coalescer = new FocusRankedSnapshotCoalescer({
    visibleUnfocusedDelayMs: 500,
    backgroundDelayMs: 5_000,
    onDeliver: (frame) => delivered.push(frame),
  });
  try {
    coalescer.setTopicFocusRank("conversation/bg", "background");
    // Buffer a non-critical streaming delta.
    coalescer.accept(
      makeDeltaFrame("bg", 1, 2, [{ op: "row.delta", rowId: 10, path: "text", append: "draft " }]),
    );
    assert.equal(delivered.length, 0);

    // Terminal phase transition arrives: must merge contiguous [1..2]+[2..3] and flush immediately!
    const terminalFrame = makeDeltaFrame("bg", 2, 3, [
      {
        op: "state.updated",
        patch: {
          control: {
            phase: "completedSuccess",
            sessionEnded: true,
            canStop: false,
            stopState: "idle",
            stopTargetKind: "unknown",
            activeWorks: [],
            lastError: null,
            apiRetry: null,
          },
        },
      },
    ]);
    assert.equal(isCriticalConversationFrame(terminalFrame), true);
    coalescer.accept(terminalFrame);
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0]!.fromSeq, 1);
    assert.equal(delivered[0]!.toSeq, 3);

    // Approval / interaction prompt on background session also flushes immediately.
    coalescer.accept(
      makeDeltaFrame("bg", 3, 4, [{ op: "row.delta", rowId: 10, path: "text", append: "wait" }]),
    );
    assert.equal(delivered.length, 1);
    coalescer.accept(
      makeDeltaFrame("bg", 4, 5, [
        {
          op: "state.updated",
          patch: {
            pendingInteractions: [
              {
                interactionId: "int_1",
                kind: "userInput",
                anchorRowId: 10,
                createdAt: 100,
                payload: { kind: "userInput", prompt: "Proceed?", freeText: true },
              },
            ],
          },
        },
      ]),
    );
    assert.equal(delivered.length, 2);
    assert.equal(delivered[1]!.fromSeq, 3);
    assert.equal(delivered[1]!.toSeq, 5);
  } finally {
    coalescer.dispose();
  }
});

test("focus promotion and window visibility restoration flush buffered frames immediately", () => {
  const delivered: ConversationTopicFrame[] = [];
  const coalescer = new FocusRankedSnapshotCoalescer({
    visibleUnfocusedDelayMs: 5_000,
    backgroundDelayMs: 5_000,
    onDeliver: (frame) => delivered.push(frame),
  });
  try {
    coalescer.setTopicFocusRank("conversation/s2", "visible-unfocused");
    coalescer.accept(
      makeDeltaFrame("s2", 1, 2, [{ op: "row.delta", rowId: 10, path: "text", append: "hello" }]),
    );
    assert.equal(delivered.length, 0);

    // Switching focus to s2 flushes immediately without waiting for timer.
    coalescer.setTopicFocusRank("conversation/s2", "focused");
    assert.equal(delivered.length, 1);

    // Hiding window drops even focused topic to background cadence; showing window flushes it.
    coalescer.setWindowVisible(false);
    coalescer.accept(
      makeDeltaFrame("s2", 2, 3, [{ op: "row.delta", rowId: 10, path: "text", append: " world" }]),
    );
    assert.equal(delivered.length, 1);
    coalescer.setWindowVisible(true);
    assert.equal(delivered.length, 2);
    assert.equal(coalescer.getStats().focusPromotionFlushes, 2);
  } finally {
    coalescer.dispose();
  }
});

test("SessionDataLayer demotes released keep-warm sessions to background and promotes on re-acquire", async () => {
  const listeners = new Set<
    (frame: ConversationTopicFrame, context: ConversationFrameDeliveryContext) => void
  >();
  const transport = {
    async subscribe() {
      return {
        ack: { subscriptionId: "sub_1", mode: "snapshot" as const, logEpoch: "epoch_1" },
      };
    },
    async unsubscribe() {},
    async resync() {
      return {
        ack: { subscriptionId: "sub_1", mode: "snapshot" as const, logEpoch: "epoch_1" },
      };
    },
    async rowsRange() {
      return { rows: [], atSeq: 1, atRevision: 1, atLogEpoch: "epoch_1", hasMore: false };
    },
    async plans() {
      return { plans: [], atSeq: 1, atLogEpoch: "epoch_1" };
    },
    async queryCommands() {
      return { commands: [] };
    },
    onFrame(
      listener: (frame: ConversationTopicFrame, context: ConversationFrameDeliveryContext) => void,
    ) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onAssemblyFault() {
      return () => {};
    },
    onRuntimeRestart() {
      return () => {};
    },
  } as unknown as ConversationTransport;

  const emit = (frame: ConversationTopicFrame, deliveryKind: "initial" | "online" = "online") => {
    for (const listener of listeners) listener(frame, { deliveryKind });
  };

  const layer = new SessionDataLayer({
    transport,
    keepWarmMs: 5_000,
    visibleUnfocusedCoalesceMs: 1_000,
    backgroundCoalesceMs: 5_000,
  });
  try {
    const lease = layer.acquire("sess_1");
    await new Promise((resolve) => setImmediate(resolve));
    // Initial snapshot always delivers immediately.
    emit(
      {
        topic: "conversation/sess_1",
        subscriptionId: "sub_1",
        fromSeq: 0,
        toSeq: 1,
        sentAt: 100,
        payload: { kind: "snapshot", snapshot: makeSnapshot({ sessionId: "sess_1", seq: 1 }) },
      },
      "initial",
    );
    assert.equal(lease.store.getState().snapshot?.seq, 1);

    // Release into keep-warm -> background tier coalesces deltas.
    lease.release();
    emit(makeDeltaFrame("sess_1", 1, 2, [{ op: "row.delta", rowId: 10, path: "text", append: "bg1" }]));
    emit(makeDeltaFrame("sess_1", 2, 3, [{ op: "row.delta", rowId: 10, path: "text", append: "bg2" }]));
    assert.equal(lease.store.getState().snapshot?.seq, 1, "keep-warm deltas stay coalesced while unfocused");

    // Re-acquiring promotes to focused and immediately flushes coalesced [1 -> 3] frame!
    const reacquired = layer.acquire("sess_1");
    assert.equal(reacquired.store.getState().snapshot?.seq, 3);
    const row = reacquired.store.getState().snapshot?.rows.window[0];
    assert.equal(row?.kind === "assistantText" ? row.text : "", "bg1bg2");
    reacquired.release();
  } finally {
    layer.dispose();
  }
});

test("WindowHostControllerProjection prioritizes focused task overlays and coalesces background bursts", async () => {
  let idCounter = 0;
  const projection = createWindowHostControllerProjection({
    createId: () => `id_${++idCounter}`,
    backgroundOverlayCoalesceMs: 60,
  });
  const scope = { kind: "local" as const, workspacePath: "/tmp/ws" };
  projection.registerSource({ scope, mutate: () => undefined });
  projection.replaceSourceSnapshot({
    scope,
    taskIndex: [
      {
        meta: {
          taskId: "t_focused",
          workspacePath: "/tmp/ws",
          title: "Focused",
          mode: "agent",
          createdAt: 1,
          updatedAt: 1,
        },
        membership: { pinned: false, archived: false, active: true },
      },
      {
        meta: {
          taskId: "t_bg",
          workspacePath: "/tmp/ws",
          title: "Background",
          mode: "agent",
          createdAt: 1,
          updatedAt: 1,
        },
        membership: { pinned: false, archived: false, active: true },
      },
    ],
    sessionsIndex: [],
  });

  const frames: WindowHostControllerTaskFrame[] = [];
  const sub = projection.subscribe({
    topic: CONTROLLER_TASKS_INDEX_TOPIC,
    onFrame: (frame) => {
      if (frame.topic === CONTROLLER_TASKS_INDEX_TOPIC) frames.push(frame);
    },
  });
  try {
    assert.equal(frames.length, 1); // initial snapshot
    projection.setFocusedTask({ workspacePath: "/tmp/ws", taskId: "t_focused" });

    // Background overlay bursts coalesce; focused overlay pushes immediately.
    projection.replaceSourceSessionOverlays(scope, [
      { taskId: "t_bg", liveStatus: "running", updatedAt: 10 },
    ]);
    projection.replaceSourceSessionOverlays(scope, [
      { taskId: "t_bg", liveStatus: "running", updatedAt: 20 },
    ]);
    assert.equal(frames.length, 1, "background non-critical overlay bursts wait for coalesce window");

    projection.replaceSourceSessionOverlays(scope, [
      { taskId: "t_focused", liveStatus: "running", updatedAt: 30 },
      { taskId: "t_bg", liveStatus: "running", updatedAt: 25 },
    ]);
    assert.equal(frames.length, 2, "focused task overlay publishes immediately");

    await new Promise((resolve) => setTimeout(resolve, 90));
    assert.equal(frames.length, 3, "coalesced background overlay flushes once with latest state");
    const bgFrame = frames[2]!;
    assert.equal(bgFrame.payload.kind, "deltas");
    if (bgFrame.payload.kind === "deltas") {
      assert.equal(bgFrame.payload.deltas.length, 1);
      const d = bgFrame.payload.deltas[0]!;
      assert.equal(d.op, "task.upserted");
      if (d.op === "task.upserted") {
        assert.equal(d.task.meta.updatedAt, 25);
      }
    }
  } finally {
    sub.dispose();
  }
});
