// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/*.test.ts
// Regression tests for specs/provider-neutral-models.md "Turn performance": time to first token and
// generation time are measured from the request's own streamed deltas.
import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType, type SessionEvent } from "@orvlet/contracts";
import { measureModelRequestPerformance, serverTimingsPerformance } from "../src/runtime/methods/model-request-performance.ts";

function streaming(atMs: number, kind: string, delta: string): SessionEvent {
  return {
    id: `evt_${atMs}_${kind}`,
    sessionId: "sess",
    type: SessionEventType.ModelStreaming,
    timestamp: new Date(atMs),
    payload: { kind, delta, done: false },
  } as unknown as SessionEvent;
}

test("the first text, reasoning or tool-input delta after the request start is the first token", () => {
  const events = [
    streaming(1_000, "text_delta", "from an earlier request"),
    streaming(1_500, "start", ""),
    streaming(1_600, "reasoning_start", ""),
    streaming(3_400, "reasoning_delta", "thinking"),
    streaming(3_600, "reasoning_delta", " more"),
    streaming(3_900, "text_delta", "answer"),
    streaming(4_200, "text_delta", " done"),
  ];
  assert.deepEqual(
    measureModelRequestPerformance({ events, startIndex: 1, startedAt: 1_000, completedAt: 5_400 }),
    { timeToFirstTokenMs: 2_400, generationMs: 2_000 },
  );
});

test("a tool-call-only response counts its first tool-input delta", () => {
  const events = [
    streaming(1_250, "tool_input_delta", '{"path"'),
    streaming(1_300, "tool_input_delta", ':"a'),
    streaming(1_350, "tool_input_delta", '.ts"'),
    streaming(1_400, "tool_input_delta", "}"),
  ];
  assert.deepEqual(
    measureModelRequestPerformance({ events, startIndex: 0, startedAt: 1_000, completedAt: 1_450 }),
    { timeToFirstTokenMs: 250, generationMs: 200 },
  );
});

test("a reply that arrives in one or a few chunks has a first token but no generation time", () => {
  // Apple Foundation Models (and non-streaming servers) can deliver the whole answer at once;
  // 100 tokens over the 12 ms before the response ends is not a speed.
  const oneChunk = [streaming(2_000, "text_delta", "The whole answer in one chunk.")];
  assert.deepEqual(
    measureModelRequestPerformance({ events: oneChunk, startIndex: 0, startedAt: 1_000, completedAt: 2_012 }),
    { timeToFirstTokenMs: 1_000 },
  );
  const burst = [0, 1, 2, 3].map((offset) => streaming(2_000 + offset, "text_delta", "x"));
  assert.deepEqual(
    measureModelRequestPerformance({ events: burst, startIndex: 0, startedAt: 1_000, completedAt: 2_010 }),
    { timeToFirstTokenMs: 1_000 },
  );
});

test("a request that streamed nothing has no measurement", () => {
  const events = [streaming(1_100, "text_delta", ""), streaming(1_200, "finish", "")];
  assert.equal(
    measureModelRequestPerformance({ events, startIndex: 0, startedAt: 1_000, completedAt: 1_300 }),
    undefined,
  );
});

test("server timings come from provider metadata and are validated", () => {
  assert.deepEqual(
    serverTimingsPerformance({ orvletServerTimings: { promptTokens: 16, promptMs: 55.4, predictedTokens: 4, predictedMs: 26.4 }, other: {} }),
    { serverPromptTokens: 16, serverPromptMs: 55.4, serverPredictedTokens: 4, serverPredictedMs: 26.4 },
  );
  assert.deepEqual(serverTimingsPerformance(undefined), {});
  assert.deepEqual(serverTimingsPerformance({ orvletServerTimings: { promptTokens: -1, promptMs: "x" } }), {});
});

test("context-shift figures become performance fields", () => {
  assert.deepEqual(
    serverTimingsPerformance({ orvletServerTimings: { contextShifts: 1, discardedTokens: 255, truncatedTokens: 510 } }),
    { serverContextShifts: 1, serverDiscardedTokens: 255, serverTruncatedTokens: 510 },
  );
});
