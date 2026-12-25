// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/*.test.ts
// Regression tests for specs/provider-neutral-models.md "Turn performance": the turn header carries
// a local speed summary folded from main-session model_complete events, and nothing else.
import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType, type SessionEvent } from "@orvlet/contracts";
import { ProductProjection } from "../src/orvlet-protocol-v4/product-projection.ts";
import { accumulateTurnPerformance } from "../src/orvlet-protocol-v4/turn-performance.ts";

const SESSION = "sess_turn_performance";
let sequence = 0;

function event(type: SessionEventType, payload: Record<string, unknown>): SessionEvent {
  sequence += 1;
  return {
    id: `evt_${sequence}`,
    sessionId: SESSION,
    turnId: "turn_1",
    type,
    timestamp: new Date(1_790_000_000_000 + sequence),
    traceId: "trace",
    sequenceNumber: sequence,
    payload,
  } as unknown as SessionEvent;
}

test("a llama.cpp style request folds into prompt, cached and speed figures", () => {
  const performance = accumulateTurnPerformance(undefined, {
    performance: { timeToFirstTokenMs: 2_400, generationMs: 1_000 },
    usage: { inputTokens: 1_234, outputTokens: 39, cacheReadTokens: 1_100 },
  });
  assert.deepEqual(performance, {
    modelRequestCount: 1,
    timeToFirstTokenMs: 2_400,
    outputTokens: 39,
    promptTokens: 1_234,
    cachedPromptTokens: 1_100,
    decodeTokens: 38,
    decodeMs: 1_000,
  });
});

test("later requests keep the first time to first token and sum the rest", () => {
  const first = accumulateTurnPerformance(undefined, {
    performance: { timeToFirstTokenMs: 900, generationMs: 500 },
    usage: { inputTokens: 100, outputTokens: 11 },
  });
  const second = accumulateTurnPerformance(first, {
    performance: { timeToFirstTokenMs: 300, generationMs: 1_500 },
    usage: { inputTokens: 150, outputTokens: 31, cacheReadTokens: 90 },
  });
  assert.deepEqual(second, {
    modelRequestCount: 2,
    timeToFirstTokenMs: 900,
    outputTokens: 42,
    promptTokens: 250,
    cachedPromptTokens: 90,
    decodeTokens: 40,
    decodeMs: 2_000,
  });
});

test("unmeasured values stay absent instead of becoming zero", () => {
  assert.deepEqual(accumulateTurnPerformance(undefined, { usage: { outputTokens: 1 } }), {
    modelRequestCount: 1,
    outputTokens: 1,
  });
});

test("the projection writes the summary onto the main turn header", () => {
  const projection = new ProductProjection(SESSION, "epoch");
  projection.applyEvent(
    event(SessionEventType.TurnStarted, { turnNumber: 1, input: "hello", messageId: "msg_user" }),
  );
  projection.applyEvent(
    event(SessionEventType.ModelComplete, {
      content: "hi",
      querySource: "main_turn",
      stopReason: "stop",
      toolCallCount: 0,
      usage: { inputTokens: 37, outputTokens: 2, cacheReadTokens: 36 },
      performance: { timeToFirstTokenMs: 120, generationMs: 40 },
    }),
  );
  // A title request is not the turn's model speed.
  projection.applyEvent(
    event(SessionEventType.ModelComplete, {
      content: "Greeting",
      querySource: "session_title",
      stopReason: "stop",
      usage: { inputTokens: 500, outputTokens: 3 },
      performance: { timeToFirstTokenMs: 10, generationMs: 10 },
    }),
  );
  const header = projection.getSnapshot().rows.window.find((row) => row.kind === "turnHeader");
  assert.ok(header && header.kind === "turnHeader", "turn header projected");
  assert.deepEqual(header.performance, {
    modelRequestCount: 1,
    timeToFirstTokenMs: 120,
    outputTokens: 2,
    promptTokens: 37,
    cachedPromptTokens: 36,
    decodeTokens: 1,
    decodeMs: 40,
  });
});

test("server timings fold as pairs and only when their time is positive", () => {
  const first = accumulateTurnPerformance(undefined, {
    performance: { timeToFirstTokenMs: 100, serverPromptTokens: 16, serverPromptMs: 50, serverPredictedTokens: 5, serverPredictedMs: 40 },
    usage: { inputTokens: 20, outputTokens: 5 },
  });
  assert.equal(first.serverPromptTokens, 16);
  assert.equal(first.serverPromptMs, 50);
  assert.equal(first.serverDecodeTokens, 5, "all predicted tokens, as llama.cpp counts them");
  assert.equal(first.serverDecodeMs, 40);
  const second = accumulateTurnPerformance(first, {
    performance: { serverPromptTokens: 8, serverPromptMs: 0, serverPredictedTokens: 1, serverPredictedMs: 0 },
    usage: { inputTokens: 8, outputTokens: 1 },
  });
  assert.equal(second.serverPromptTokens, 16, "a zero time adds nothing");
  assert.equal(second.serverDecodeTokens, 5, "a zero generation time adds nothing");
  const none = accumulateTurnPerformance(undefined, { performance: { timeToFirstTokenMs: 5 }, usage: {} });
  assert.equal(none.serverPromptTokens, undefined);
});

test("context shifts the server reported add up over the turn", () => {
  const first = accumulateTurnPerformance(undefined, {
    performance: { serverContextShifts: 1, serverDiscardedTokens: 200, serverTruncatedTokens: 0 },
    usage: { inputTokens: 10, outputTokens: 700 },
  });
  assert.equal(first.serverContextShifts, 1);
  assert.equal(first.serverDiscardedTokens, 200);
  assert.equal(first.serverTruncatedTokens, undefined, "zero is not a notice");
  const second = accumulateTurnPerformance(first, {
    performance: { serverTruncatedTokens: 510 },
    usage: { inputTokens: 500, outputTokens: 5 },
  });
  assert.equal(second.serverContextShifts, 1);
  assert.equal(second.serverTruncatedTokens, 510);
});
