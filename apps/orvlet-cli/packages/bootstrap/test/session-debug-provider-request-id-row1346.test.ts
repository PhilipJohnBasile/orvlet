// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/session-debug-provider-request-id-row1346.test.ts
// Row 1346 (specs/request-timing.md): a session/debug round keeps the provider's request id, so
// Developer tools can pair the waterfall row with an Orvlet Engine GPU trace of that request.
import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType } from "@orvlet/contracts";
import { sessionDebugSnapshotSchema } from "@orvlet/shared";
import { observeSessionDebug, readSessionDebug } from "../src/orvlet-protocol/session-debug.ts";

function completed(index: number, providerRequestId?: string) {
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
      querySource: "main_turn",
      providerId: "orvlet-engine",
      modelId: "m",
      transport: "http",
      attempt: 1,
      maxAttempts: 1,
      durationMs: 400,
      timeToFirstContentMs: 100,
      usage: { inputTokens: 10, outputTokens: 4 },
      ...(providerRequestId !== undefined ? { providerRequestId } : {}),
    },
  };
}

test("rounds carry the provider request id when the provider sent one", () => {
  const record = { app: { sessionId: "s1" } };
  observeSessionDebug(record, completed(0, "0f8e1d2c-3b4a-4596-8778-695a4b3c2d1e") as never);
  observeSessionDebug(record, completed(1) as never);
  observeSessionDebug(record, completed(2, "   ") as never);
  const snapshot = sessionDebugSnapshotSchema.parse(readSessionDebug(record));
  assert.deepEqual(
    snapshot.rounds.map((round) => round.providerRequestId),
    ["0f8e1d2c-3b4a-4596-8778-695a4b3c2d1e", undefined, undefined],
  );
});
