// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/turn-failure-reason-projection.test.ts
// A failed turn's header carries a redacted, bounded reason (specs/failed-turn-notice.md).
import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType, type SessionEvent } from "@orvlet/contracts";
import { turnHeaderRowSchema, TURN_FAILURE_MESSAGE_MAX_CHARS } from "@orvlet/shared/orvlet-protocol-v4";
import { ProductProjection } from "../src/orvlet-protocol-v4/product-projection.ts";
import { redactTurnFailureMessage, summarizeTurnFailure } from "../src/orvlet-protocol-v4/turn-failure-summary.ts";

const SESSION = "sess_turn_failure";
let sequence = 0;

function event(type: SessionEventType, payload: Record<string, unknown>, turnId = "turn_1"): SessionEvent {
  sequence += 1;
  return {
    id: `evt_${sequence}`,
    sessionId: SESSION,
    turnId,
    type,
    timestamp: new Date(1_790_000_000_000 + sequence * 1_000),
    traceId: "trace",
    sequenceNumber: sequence,
    payload,
  } as unknown as SessionEvent;
}

const SECRET_KEY = "sk-ant-abcdefghijklmnopqrstuvwxyz0123456789";

test("a failed turn's header carries the code and a message with no credential text", () => {
  const projection = new ProductProjection(SESSION, "epoch");
  projection.applyEvent(event(SessionEventType.TurnStarted, { turnNumber: 1, input: "q", messageId: "msg_user_1" }));
  projection.applyEvent(
    event(SessionEventType.TurnError, {
      turnPhase: "model",
      error: {
        type: "ModelApiError",
        code: "401",
        message: `Unauthorized: invalid key ${SECRET_KEY} at https://api.example.test/v1/chat?api_key=${SECRET_KEY}\nAuthorization: Bearer abc.def`,
        detail: `request body with ${SECRET_KEY}`,
        underlyingErrorMessage: `raw ${SECRET_KEY}`,
      },
    }),
  );
  const header = projection.getSnapshot().rows.window.find((row) => row.kind === "turnHeader");
  assert.ok(header && header.kind === "turnHeader");
  assert.equal(header.state, "failed");
  assert.ok(header.failure);
  assert.equal(header.failure.code, "401");
  assert.match(header.failure.message, /^Unauthorized: invalid key/u);
  const serialized = JSON.stringify(header);
  assert.equal(serialized.includes(SECRET_KEY), false, "no key in the persisted header");
  assert.equal(serialized.includes("api_key="), false, "no URL query string");
  assert.equal(serialized.includes("abc.def"), false, "no authorization header value");
  assert.equal(serialized.includes("request body"), false, "detail is never persisted");
  assert.equal(Object.keys(header.failure).sort().join(","), "code,message");
  // The transient lastError still carries the classification code.
  assert.equal(projection.getSnapshot().control.lastError?.code, "401");
  assert.ok(turnHeaderRowSchema.safeParse(header).success);
});

test("a successful turn has no failure record", () => {
  const projection = new ProductProjection(SESSION, "epoch");
  projection.applyEvent(event(SessionEventType.TurnStarted, { turnNumber: 1, input: "q", messageId: "msg_user_1" }, "turn_ok"));
  projection.applyEvent(event(SessionEventType.TurnComplete, { resultType: "success" }, "turn_ok"));
  const header = projection.getSnapshot().rows.window.find((row) => row.kind === "turnHeader");
  assert.ok(header && header.kind === "turnHeader");
  assert.equal(header.failure, undefined);
});

test("the message is bounded and whitespace collapsed; the code falls back when blank", () => {
  const long = redactTurnFailureMessage(`context too long ${"word ".repeat(400)}`);
  assert.ok(long.length <= TURN_FAILURE_MESSAGE_MAX_CHARS);
  assert.ok(long.endsWith("…"));
  assert.equal(redactTurnFailureMessage("a\n\n  b\tc"), "a b c");
  assert.deepEqual(summarizeTurnFailure("   ", undefined), { code: "fault.runtime.unknown", message: "" });
  assert.equal(redactTurnFailureMessage("x-api-key: 1234567890abcdef"), "x-api-key: [REDACTED]");
});

test("a turn header without failure still parses (older transcripts); one with failure parses too", () => {
  const base = { rowId: 1, turnId: "t", kind: "turnHeader", origin: "userInput", state: "failed", startedAt: 1, createdAt: 1, createdAtSeq: 1 };
  const old = turnHeaderRowSchema.safeParse(base);
  assert.ok(old.success);
  assert.equal(old.data.failure, undefined);
  const next = turnHeaderRowSchema.safeParse({ ...base, failure: { code: "some.future.code", message: "m" } });
  assert.ok(next.success);
  assert.equal(next.data.failure?.code, "some.future.code");
});
