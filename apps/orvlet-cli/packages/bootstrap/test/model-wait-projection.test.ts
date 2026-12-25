// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/model-wait-projection.test.ts
// Regression tests for specs/provider-neutral-models.md "Waiting for the first token": the session
// control carries `modelWait` from a main-turn model_request until its first streamed token.
import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType, type SessionEvent } from "@orvlet/contracts";
import { ProductProjection } from "../src/orvlet-protocol-v4/product-projection.ts";

const SESSION = "sess_model_wait";
const BASE_TIME = 1_790_000_000_000;
let sequence = 0;

function event(type: SessionEventType, payload: Record<string, unknown>): SessionEvent {
  sequence += 1;
  return {
    id: `evt_${sequence}`,
    sessionId: SESSION,
    turnId: "turn_1",
    type,
    timestamp: new Date(BASE_TIME + sequence * 1_000),
    traceId: "trace",
    sequenceNumber: sequence,
    payload,
  } as unknown as SessionEvent;
}

function modelRequest(querySource: string): SessionEvent {
  return event(SessionEventType.ModelRequest, {
    messages: [],
    providerId: "local",
    modelId: "qwen",
    querySource,
  });
}

function stream(kind: string, delta: string): SessionEvent {
  return event(SessionEventType.ModelStreaming, {
    kind,
    delta,
    done: false,
    assistantMessageId: "msg_assistant",
    partId: "part_text",
  });
}

function modelComplete(querySource: string): SessionEvent {
  return event(SessionEventType.ModelComplete, {
    content: "",
    querySource,
    stopReason: "tool_calls",
    toolCallCount: 1,
    usage: { inputTokens: 10, outputTokens: 2 },
  });
}

function startTurn(): ProductProjection {
  const projection = new ProductProjection(SESSION, "epoch");
  projection.applyEvent(
    event(SessionEventType.TurnStarted, { turnNumber: 1, input: "hello", messageId: "msg_user" }),
  );
  return projection;
}

test("a main-turn request waits until its first streamed delta", () => {
  const projection = startTurn();
  assert.equal(projection.getSnapshot().control.modelWait, undefined);

  const request = modelRequest("main_turn");
  projection.applyEvent(request);
  assert.deepEqual(projection.getSnapshot().control.modelWait, {
    startedAt: request.timestamp.getTime(),
  });

  // Opening a text part and an empty delta are not tokens yet.
  projection.applyEvent(stream("text_start", ""));
  projection.applyEvent(stream("text_delta", ""));
  assert.ok(projection.getSnapshot().control.modelWait);

  projection.applyEvent(stream("text_delta", "Hi"));
  assert.equal(projection.getSnapshot().control.modelWait, undefined);
  assert.equal("modelWait" in projection.getSnapshot().control, false);
});

test("the request after a tool result waits again, and requests of other sources do not", () => {
  const projection = startTurn();
  projection.applyEvent(modelRequest("main_turn"));
  projection.applyEvent(stream("reasoning_delta", "thinking"));
  projection.applyEvent(modelComplete("main_turn"));
  assert.equal(projection.getSnapshot().control.modelWait, undefined);

  const second = modelRequest("main_turn");
  projection.applyEvent(second);
  const expected = { startedAt: second.timestamp.getTime() };
  assert.deepEqual(projection.getSnapshot().control.modelWait, expected);

  // A title request starting or finishing meanwhile leaves the main request's wait untouched.
  projection.applyEvent(modelRequest("session_title"));
  projection.applyEvent(modelComplete("session_title"));
  assert.deepEqual(projection.getSnapshot().control.modelWait, expected);

  projection.applyEvent(modelComplete("main_turn"));
  assert.equal(projection.getSnapshot().control.modelWait, undefined);
});

test("a subagent request never sets the wait and the turn end clears it", () => {
  const projection = startTurn();
  projection.applyEvent(modelRequest("subagent"));
  assert.equal(projection.getSnapshot().control.modelWait, undefined);

  projection.applyEvent(modelRequest("main_turn"));
  assert.ok(projection.getSnapshot().control.modelWait);
  projection.applyEvent(
    event(SessionEventType.TurnComplete, { resultType: "cancelled", duration: 5_000 }),
  );
  assert.equal(projection.getSnapshot().control.modelWait, undefined);
});

test("a tool call delivered without deltas ends the wait", () => {
  const projection = startTurn();
  projection.applyEvent(modelRequest("main_turn"));
  projection.applyEvent(
    event(SessionEventType.ModelStreaming, {
      kind: "tool_input_start",
      delta: "",
      done: false,
      assistantMessageId: "msg_assistant",
      toolCallId: "call_1",
      toolName: "Read",
    }),
  );
  assert.equal(projection.getSnapshot().control.modelWait, undefined);
});

test("a request of an idle session is not projected", () => {
  const projection = new ProductProjection(SESSION, "epoch");
  projection.applyEvent(modelRequest("main_turn"));
  assert.equal(projection.getSnapshot().control.modelWait, undefined);
});

test("prompt progress of the waiting request is carried until its first token", () => {
  const projection = startTurn();
  const request = modelRequest("main_turn");
  projection.applyEvent(request);
  const progress = (processed: number, total: number) =>
    event(SessionEventType.ModelNetworkStatus, { type: "model_prompt_progress", processed, total, cached: 0, attempt: 1 });
  projection.applyEvent(progress(512, 2048));
  assert.deepEqual(projection.getSnapshot().control.modelWait, {
    startedAt: request.timestamp.getTime(),
    progress: { processed: 512, total: 2048 },
  });
  projection.applyEvent(progress(9_999, 2048));
  assert.deepEqual(projection.getSnapshot().control.modelWait?.progress, { processed: 2048, total: 2048 }, "clamped");
  projection.applyEvent(stream("text_delta", "Hi"));
  assert.equal(projection.getSnapshot().control.modelWait, undefined);
  projection.applyEvent(progress(100, 200));
  assert.equal(projection.getSnapshot().control.modelWait, undefined, "no wait, nothing shown");
});
