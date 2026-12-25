// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/session-debug-timing.test.ts
// session/debug rounds keep request timing (specs/request-timing.md); only the latest 20 rounds
// keep their per-delta gaps so a poll stays small.
import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType } from "@orvlet/contracts";
import { SESSION_DEBUG_LIMITS, sessionDebugSnapshotSchema } from "@orvlet/shared";
import { observeSessionDebug, readSessionDebug } from "../src/orvlet-protocol/session-debug.ts";

function completed(index: number) {
  return {
    id: `event-${index}`,
    type: SessionEventType.ModelNetworkStatus,
    sessionId: "s1",
    traceId: "trace",
    timestamp: new Date(1_000 + index),
    payload: {
      type: "model_request_completed",
      timestamp: new Date(1_000 + index).toISOString(),
      traceId: "trace",
      requestId: `request-${index}`,
      turnId: `turn-${Math.floor(index / 2)}`,
      querySource: "main_turn",
      providerId: "local",
      modelId: "m",
      transport: "http",
      attempt: 1,
      maxAttempts: 3,
      durationMs: 500,
      timeToFirstProviderEventMs: 20,
      timeToFirstContentMs: 100,
      admissionWaitMs: 5,
      usage: { inputTokens: 1000, outputTokens: 41, cacheReadTokens: 800 },
      streamCadence: {
        deltaCount: 41,
        firstDeltaMs: 90,
        intervalsMs: Array.from({ length: 40 }, (_, gap) => (gap === 7 ? 90 : 10)),
        truncated: false,
        meanMs: 12,
        p50Ms: 10,
        p95Ms: 10,
        maxMs: 90,
        stddevMs: 12.5,
      },
    },
  };
}

test("rounds carry turn and timing; only the latest rounds keep their gaps", () => {
  const record = { app: { sessionId: "s1" } };
  const total = SESSION_DEBUG_LIMITS.cadenceRounds + 5;
  for (let index = 0; index < total; index += 1) observeSessionDebug(record, completed(index) as never);
  const snapshot = sessionDebugSnapshotSchema.parse(readSessionDebug(record));
  assert.equal(snapshot.rounds.length, total);
  const first = snapshot.rounds[0]!;
  assert.equal(first.turnId, "turn-0");
  assert.deepEqual(
    { ...first.timing, cadence: undefined },
    { admissionWaitMs: 5, firstEventMs: 20, firstContentMs: 100, durationMs: 500, cadence: undefined },
  );
  assert.equal(first.timing?.cadence?.intervalsMs, undefined, "an old round drops its gaps");
  assert.equal(first.timing?.cadence?.maxMs, 90, "but keeps the summary");
  const withGaps = snapshot.rounds.filter((round) => round.timing?.cadence?.intervalsMs);
  assert.equal(withGaps.length, SESSION_DEBUG_LIMITS.cadenceRounds);
  assert.equal(withGaps[0]?.requestId, `request-${total - SESSION_DEBUG_LIMITS.cadenceRounds}`);
  assert.equal(snapshot.rounds.at(-1)?.timing?.cadence?.intervalsMs?.[7], 90);
  assert.equal(snapshot.rounds.at(-1)?.hitRate, 0.8);
});

test("rounds name the product turn (the user message id) once TurnStarted announced it", () => {
  const record = { app: { sessionId: "s1" } };
  observeSessionDebug(
    record,
    {
      id: "turn-start",
      type: SessionEventType.TurnStarted,
      sessionId: "s1",
      turnId: "turn-0",
      traceId: "trace",
      timestamp: new Date(1_000),
      payload: { turnNumber: 1, input: "hi", messageId: "msg_user_1" },
    } as never,
  );
  observeSessionDebug(record, completed(0) as never); // turn-0, announced
  observeSessionDebug(record, completed(2) as never); // turn-1, never announced: runtime id stays
  const snapshot = sessionDebugSnapshotSchema.parse(readSessionDebug(record));
  assert.deepEqual(
    snapshot.rounds.map((round) => round.turnId),
    ["msg_user_1", "turn-1"],
  );
});

test("rounds keep the cache controls sent and leave an unreported cache count unknown (row 1500)", () => {
  const record = { app: { sessionId: "s1" } };
  const cacheControls = {
    surface: "orvlet-engine",
    partition: { state: "sent", carrier: "prompt_cache_key", fingerprint: "0123456789ab" },
    breakpoints: { state: "not_applicable", count: 0, ttls: [] },
    retention: { state: "not_sent", message: "Not sent: reason." },
    warming: "available",
    appendOnlyUpdates: "not_wired",
  };
  const reported = completed(0);
  observeSessionDebug(record, { ...reported, payload: { ...reported.payload, cacheControls, cacheUsageReport: { read: true, write: false } } } as never);
  // The SDK reports a missing count as 0; the response's own bytes said it was not there.
  const unreported = completed(1);
  observeSessionDebug(
    record,
    {
      ...unreported,
      payload: { ...unreported.payload, usage: { inputTokens: 900, outputTokens: 2, cacheReadTokens: 0 }, cacheUsageReport: { read: false, write: false } },
    } as never,
  );
  // A malformed report is dropped, never trusted.
  const malformed = completed(2);
  observeSessionDebug(record, { ...malformed, payload: { ...malformed.payload, cacheControls: { surface: "elsewhere" } } } as never);
  const snapshot = sessionDebugSnapshotSchema.parse(readSessionDebug(record));
  assert.deepEqual(snapshot.rounds[0]?.cacheControls, cacheControls);
  assert.equal(snapshot.rounds[0]?.usage.cachedInputTokens, 800);
  assert.equal(snapshot.rounds[1]?.usage.cachedInputTokens, undefined, "unknown, not zero");
  assert.equal(snapshot.rounds[1]?.hitRate, null);
  assert.equal(snapshot.rounds[2]?.cacheControls, undefined);
  assert.equal(snapshot.cache?.hitRate, null, "a task with an unknown count has no aggregate rate");
});
