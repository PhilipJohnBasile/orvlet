// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/stop-state-stopping.test.ts
// The projected Stopping state (specs/stop.md, "Feedback"): an accepted Stop is recorded as a
// `turn_stop_requested` event and projected as `control.stopState: "stopping"` for the matching run
// only. The turn's end clears it, a rehydrated (reconnected) projection shows the same state, and a
// stale request for a run that ended or for another foreground execution never marks anything.
import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType, type SessionEvent } from "@orvlet/contracts";
import { sessionControlSchema } from "@orvlet/shared/orvlet-protocol-v4";
import { ProductProjection } from "../src/orvlet-protocol-v4/product-projection.ts";
import { MEMORY_ONLY_EVENT_TYPES } from "../src/orvlet-protocol-v4/cold-event-memory-policy.ts";

import { acquireForegroundPromotionLease, releaseForegroundPromotionLease } from "../../core/src/runtime/methods/runtime-command-queue.ts";
import { queueHandlers } from "../src/orvlet-protocol-v4/commands/handlers/queue.ts";
import { setQueueAutoDrain } from "../../core/src/runtime/methods/steering-input-editing.ts";
import { sessionFlowHandlers } from "../src/orvlet-protocol-v4/commands/handlers/session-flow.ts";

const SESSION = "sess_stop_state";
const BASE_TIME = 1_790_000_000_000;

function eventLog() {
  const events: SessionEvent[] = [];
  const push = (type: SessionEventType, payload: Record<string, unknown>, turnId: string) => {
    const sequence = events.length + 1;
    events.push({
      id: `evt_${sequence}`,
      sessionId: SESSION,
      turnId,
      type,
      timestamp: new Date(BASE_TIME + sequence * 1_000),
      traceId: `trace_${turnId}`,
      sequenceNumber: sequence,
      payload,
    } as unknown as SessionEvent);
  };
  const startTurn = (turnId: string, foregroundExecutionId: string) =>
    push(
      SessionEventType.TurnStarted,
      { turnNumber: 1, input: "Explain the build", messageId: `msg_${turnId}`, foregroundExecutionId },
      turnId,
    );
  const stopRequested = (turnId: string, foregroundExecutionId: string) =>
    push(SessionEventType.TurnStopRequested, { foregroundExecutionId }, turnId);
  const completeCancelled = (turnId: string) =>
    push(
      SessionEventType.TurnComplete,
      { response: "", tokenCount: 0, toolCallCount: 0, duration: 10, resultType: "cancelled" },
      turnId,
    );
  return { events, push, startTurn, stopRequested, completeCancelled };
}

/** A projection rebuilt from the event log, as a reconnect or rehydration does. */
function replay(events: readonly SessionEvent[]) {
  const projection = new ProductProjection(SESSION, "epoch");
  for (const event of events) projection.applyEvent(event);
  return projection.getSnapshot().control;
}

test("an accepted stop marks the matching run stopping and the turn's end clears it", () => {
  const log = eventLog();
  log.startTurn("turn_1", "fx_1");
  assert.equal(replay(log.events).stopState, "stoppable");

  log.stopRequested("turn_1", "fx_1");
  const stopping = replay(log.events);
  assert.equal(stopping.stopState, "stopping");
  assert.equal(stopping.canStop, true, "a stopping run is still running; Stop never claims it ended");
  assert.equal(stopping.phase, "running");
  assert.equal(sessionControlSchema.safeParse(stopping).success, true, "the snapshot field stays valid");

  log.completeCancelled("turn_1");
  const ended = replay(log.events);
  assert.equal(ended.stopState, "idle");
  assert.equal(ended.canStop, false);
});

test("a turn error also clears stopping", () => {
  const log = eventLog();
  log.startTurn("turn_1", "fx_1");
  log.stopRequested("turn_1", "fx_1");
  log.push(SessionEventType.TurnError, { error: { code: "fault.runtime.unknown", message: "boom" } }, "turn_1");
  assert.equal(replay(log.events).stopState, "idle");
});

test("a reconnect mid-stop shows stopping from the projection, and after the end shows idle", () => {
  const log = eventLog();
  log.startTurn("turn_1", "fx_1");
  log.stopRequested("turn_1", "fx_1");
  // A second window or a reloaded one subscribes now: it rebuilds from the same events.
  const live = new ProductProjection(SESSION, "epoch");
  for (const event of log.events) live.applyEvent(event);
  assert.equal(live.getSnapshot().control.stopState, "stopping");
  assert.deepEqual(replay(log.events), live.getSnapshot().control, "replay and live projection agree");

  log.completeCancelled("turn_1");
  assert.equal(replay(log.events).stopState, "idle", "a reconnect after the end never shows stopping");
});

test("a stale stop request never marks another run or an ended one", () => {
  // Another foreground execution: the request names an earlier run.
  const mismatch = eventLog();
  mismatch.startTurn("turn_2", "fx_2");
  mismatch.stopRequested("turn_2", "fx_1");
  assert.equal(replay(mismatch.events).stopState, "stoppable");

  // Reordered after the end of its run.
  const late = eventLog();
  late.startTurn("turn_1", "fx_1");
  late.completeCancelled("turn_1");
  late.stopRequested("turn_1", "fx_1");
  const lateControl = replay(late.events);
  assert.equal(lateControl.stopState, "idle");
  assert.equal(lateControl.canStop, false);

  // A later run after a stopped one starts stoppable, and a replayed old request does not stick to it.
  const next = eventLog();
  next.startTurn("turn_1", "fx_1");
  next.stopRequested("turn_1", "fx_1");
  next.completeCancelled("turn_1");
  next.startTurn("turn_2", "fx_2");
  assert.equal(replay(next.events).stopState, "stoppable");
  next.stopRequested("turn_1", "fx_1");
  assert.equal(replay(next.events).stopState, "stoppable");

  // A malformed payload changes nothing.
  const malformed = eventLog();
  malformed.startTurn("turn_1", "fx_1");
  malformed.push(SessionEventType.TurnStopRequested, {}, "turn_1");
  assert.equal(replay(malformed.events).stopState, "stoppable");
});

test("the stop request is memory only, so a restarted agent never restores stopping", () => {
  assert.equal(MEMORY_ONLY_EVENT_TYPES.has(SessionEventType.TurnStopRequested), true);
});

test("a blocked Stop event sink delays acknowledgement but cannot defer the queue hold or goal pause", async () => {
  const { promise, resolve } = Promise.withResolvers<void>();
  const activeAbortController = new AbortController();
  const changes: string[] = [];
  let acknowledged = false;
  const app = {
    sessionId: SESSION,
    runtime: {
      stopActiveForegroundExecution: () => ({
        kind: "stopped",
        foregroundExecutionId: "run",
        stopRequestRecorded: promise,
      }),
    },
    async setQueueAutoDrain(enabled: boolean) { changes.push(`queue:${enabled}`); },
    async readTarget() { return { status: "active" }; },
    async updateTargetStatus(status: string) { changes.push(status); return true; },
  };
  type Stop = Parameters<typeof sessionFlowHandlers.stop>;
  const stop = sessionFlowHandlers.stop({
    getRecord: () => ({ app, activeAbortController }),
    getQueueLength: () => 1,
  } as unknown as Stop[0], {
    sessionId: SESSION,
    payload: { expectedForegroundExecutionId: "run" },
  } as Stop[1]).then(() => { acknowledged = true; });
  try {
    await new Promise<void>((done) => setImmediate(done));
    assert.equal(activeAbortController.signal.aborted, true);
    assert.equal(acknowledged, false);
    assert.deepEqual(changes, ["queue:false", "paused"]);
  } finally {
    resolve();
    await stop;
  }
  assert.equal(acknowledged, true);
});

test("a blocked QueueAutoDrainChanged sink cannot delay the goal pause or its publication", async () => {
  const publications: string[] = [];
  const gate = Promise.withResolvers<void>();
  const controller = new AbortController();
  const queue = {
    sessionId: SESSION, queueAutoDrain: true, queueExternalDrainActive: true,
    appendEvent: async (event: SessionEvent) => {
      assert.equal(event.type, SessionEventType.QueueAutoDrainChanged);
      await gate.promise;
    },
  };
  let paused = false;
  const app = {
    sessionId: SESSION,
    runtime: {
      stopActiveForegroundExecution: () => ({
        kind: "stopped", foregroundExecutionId: "fx", stopRequestRecorded: Promise.resolve(),
      }),
    },
    setQueueAutoDrain: (autoDrain: boolean) =>
      setQueueAutoDrain.call(queue as never, { autoDrain, traceContext: { traceId: "tr" } as never }),
    async readTarget() { return { status: "active" }; },
    async updateTargetStatus(status: string) { paused = status === "paused"; return paused; },
  };
  type Stop = Parameters<typeof sessionFlowHandlers.stop>;
  let acknowledged = false;
  const stop = sessionFlowHandlers.stop({
    getRecord: () => ({ app, activeAbortController: controller }), getQueueLength: () => 1,
    afterLegacyStateMutation: async (_record: unknown, reason: string) => { publications.push(reason); },
  } as unknown as Stop[0], {
    sessionId: SESSION, payload: { expectedForegroundExecutionId: "fx" },
  } as Stop[1]).then(() => { acknowledged = true; });
  try {
    await new Promise<void>((done) => setImmediate(done));
    assert.equal(controller.signal.aborted, true);
    assert.equal(queue.queueAutoDrain, false);
    assert.equal(queue.queueExternalDrainActive, false);
    assert.equal(paused, true);
    assert.deepEqual([...publications], ["session_stop_goal_paused"]);
    assert.equal(acknowledged, false);
  } finally {
    gate.resolve();
    await stop;
  }
  assert.ok(acknowledged);
});

test("a stale projected automatic head cannot reserve input while Stop publishes the queue hold", async () => {
  const gate = Promise.withResolvers<void>();
  const publishing = Promise.withResolvers<void>();
  const queue = {
    sessionId: SESSION, queueAutoDrain: true, queueExternalDrainActive: true,
    drainRuntimeCommandQueue: async () => {},
    runtimeCommandQueue: { hasPending: () => false },
    appendEvent: async () => { publishing.resolve(); await gate.promise; },
  };
  const hold = (autoDrain: boolean) => setQueueAutoDrain.call(queue as never, {
    autoDrain, traceContext: { traceId: "tr" } as never,
  });
  const acquire = acquireForegroundPromotionLease.bind(queue as never);
  const release = releaseForegroundPromotionLease.bind(queue as never);
  const reservations: string[] = [];
  const app = {
    sessionId: SESSION, runtime: { acquireForegroundPromotionLease: acquire, releaseForegroundPromotionLease: release },
    reserveQueueItem: async (id: string) => { reservations.push(id); return false; },
    releaseQueueItemReservation: async () => {},
  };
  const send = (automatic: boolean) => queueHandlers.sendQueuedNow({
    getRecord: () => ({ app }),
    getQueueItem: () => ({ kind: "sendText", text: "follow up", sourceCommandId: "sent" }),
  } as never, {
    sessionId: SESSION, commandId: "promotion", payload: { queueItemId: "first" },
    __v4ExecutionContext: automatic ? { autoDrainPromotion: true } : {},
  } as never);
  const pending = hold(false);
  try {
    await publishing.promise;
    await send(true);
    assert.deepEqual(reservations, [], "hold prevents reservation even though the turn ended");
    assert.deepEqual(acquire({ mode: "idle-only", leaseId: "repair", promotedInputId: "repair" }),
      { kind: "acquired", leaseId: "repair" }, "the queue hold does not block unrelated idle repair");
    assert.equal(release("repair"), true);
    await assert.rejects(send(false), { name: "V4QueueItemReservedError" });
    assert.deepEqual(reservations, ["first"], "manual Send now still attempts admission");
  } finally {
    gate.resolve();
    await pending;
  }
  await hold(true);
  await assert.rejects(send(true), { name: "V4QueueItemReservedError" });
  assert.deepEqual(reservations, ["first", "first"], "resuming the queue permits automatic admission");
});

test("a verifier keeps stopping only for the same execution", () => {
  for (const foregroundExecutionId of ["fx_1", "fx_2"]) {
    const log = eventLog();
    log.startTurn("turn_1", "fx_1");
    log.stopRequested("turn_1", "fx_1");
    log.push(SessionEventType.TargetCompletionVerification, {
      status: "started", goalIteration: 1, foregroundExecutionId,
    }, "turn_1");
    assert.equal(replay(log.events).stopState, foregroundExecutionId === "fx_1" ? "stopping" : "stoppable");
  }
});
