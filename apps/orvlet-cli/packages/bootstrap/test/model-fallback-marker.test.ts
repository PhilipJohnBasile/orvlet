// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/model-fallback-marker.test.ts
// specs/provider-neutral-models.md "Model fallback": a mid-turn switch is shown as a notice row in
// the turn's work and does not change the session's selected model.
import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType, type SessionEvent } from "@orvlet/contracts";
import { timelineMarkerRowSchema } from "@orvlet/shared/orvlet-protocol-v4";
import { ProductProjection } from "../src/orvlet-protocol-v4/product-projection.ts";

const SESSION = "sess_fallback_notice";
let sequence = 0;

function event(type: SessionEventType, turnId: string, payload: Record<string, unknown>) {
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

test("a model fallback adds one notice row to the running turn and keeps the selected model", () => {
  const projection = new ProductProjection(SESSION, "epoch");
  projection.applyEvent(
    event(SessionEventType.ModelSelected, "", {
      modelSelection: { providerId: "cloud", modelId: "primary", options: { reasoningLevel: "high" } },
      supportedThoughtLevels: ["high"],
    }),
  );
  projection.applyEvent(
    event(SessionEventType.TurnStarted, "turn_1", { turnNumber: 1, input: "hi", messageId: "msg_1" }),
  );
  projection.applyEvent(
    event(SessionEventType.ModelFallback, "turn_1", {
      fromModel: { providerId: "cloud", modelId: "primary" },
      toModel: { providerId: "ollama", modelId: "qwen3.8:27b" },
      cause: "429",
      reason: "rate_limited",
      statusCode: 429,
    }),
  );
  const snapshot = projection.getSnapshot();
  const rows = snapshot.rows.window.filter(
    (row) => row.kind === "timelineMarker" && row.marker.type === "modelFallback",
  );
  assert.equal(rows.length, 1);
  const row = rows[0]!;
  assert.equal(timelineMarkerRowSchema.safeParse(row).success, true);
  assert.equal(row.kind === "timelineMarker" && row.lane, "assistantWork");
  const header = snapshot.rows.window.find((candidate) => candidate.kind === "turnHeader");
  assert.equal(row.turnId, header?.turnId, "the notice belongs to the running turn");
  assert.deepEqual(row.kind === "timelineMarker" ? row.marker : undefined, {
    type: "modelFallback",
    fromProvider: "cloud",
    fromModel: "primary",
    toProvider: "ollama",
    toModel: "qwen3.8:27b",
    cause: "429",
  });
  assert.equal(snapshot.config.model, "primary");
});
