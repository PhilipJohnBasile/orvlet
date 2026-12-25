// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/session-debug-prompt-cache-attribution-row-1386.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType } from "@orvlet/contracts";
import { sessionDebugSnapshotSchema } from "@orvlet/shared";
import { observeSessionDebug, readSessionDebug } from "../src/orvlet-protocol/session-debug.ts";

test("session/debug rounds carry the completed request's cache miss cause", () => {
  const record = { app: { sessionId: "row-1386-task" } };
  observeSessionDebug(record, {
    id: "row-1386-event",
    type: SessionEventType.ModelNetworkStatus,
    sessionId: "row-1386-task",
    traceId: "trace",
    timestamp: new Date(10_000),
    payload: {
      type: "model_request_completed",
      timestamp: new Date(10_000).toISOString(),
      traceId: "trace",
      requestId: "row-1386-request",
      turnId: "turn-1",
      querySource: "main_turn",
      providerId: "anthropic",
      modelId: "claude-test",
      transport: "http",
      attempt: 1,
      maxAttempts: 3,
      durationMs: 500,
      usage: { inputTokens: 1_000, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 1_000 },
      cacheMissCause: "system_or_tools_changed",
    },
  } as never);

  const snapshot = sessionDebugSnapshotSchema.parse(readSessionDebug(record));
  assert.equal(snapshot.rounds[0]?.cacheMissCause, "system_or_tools_changed");
});
