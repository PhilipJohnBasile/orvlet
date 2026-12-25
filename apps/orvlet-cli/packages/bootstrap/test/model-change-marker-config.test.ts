// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/model-change-marker-config.test.ts
// specs/conversation-actions.md: the projection emits reasoning-level and mode notices on the
// existing modelChange marker and keeps plain model markers unchanged.
import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType, type SessionEvent } from "@orvlet/contracts";
import { ProductProjection } from "../src/orvlet-protocol-v4/product-projection.ts";

const SESSION = "sess_config_notice";
const BASE_TIME = 1_790_000_000_000;
let sequence = 0;

function event(type: SessionEventType, turnId: string, payload: Record<string, unknown>) {
  sequence += 1;
  return {
    id: `evt_${sequence}`,
    sessionId: SESSION,
    turnId,
    type,
    timestamp: new Date(BASE_TIME + sequence * 1_000),
    traceId: "trace",
    sequenceNumber: sequence,
    payload,
  } as unknown as SessionEvent;
}

function selectModel(projection: ProductProjection, model: string, reasoningLevel: string) {
  projection.applyEvent(
    event(SessionEventType.ModelSelected, "", {
      modelSelection: { providerId: "local", modelId: model, options: { reasoningLevel } },
      supportedThoughtLevels: ["low", "high"],
    }),
  );
}

function runTurn(projection: ProductProjection, turnNumber: number) {
  const turnId = `turn_${turnNumber}`;
  projection.applyEvent(
    event(SessionEventType.TurnStarted, turnId, {
      turnNumber,
      input: `prompt ${turnNumber}`,
      messageId: `msg_user_${turnNumber}`,
    }),
  );
  projection.applyEvent(
    event(SessionEventType.TurnComplete, turnId, { turnNumber, stopReason: "end_turn" }),
  );
}

function markers(projection: ProductProjection) {
  return projection
    .getSnapshot()
    .rows.window.flatMap((row) =>
      row.kind === "timelineMarker" && row.marker.type === "modelChange" ? [row.marker] : [],
    );
}

test("model, reasoning level and mode changes each produce one notice", () => {
  const projection = new ProductProjection(SESSION, "epoch");
  selectModel(projection, "qwen", "high");
  runTurn(projection, 1);
  assert.equal(markers(projection).length, 0);

  // Same model, lower reasoning level.
  selectModel(projection, "qwen", "low");
  runTurn(projection, 2);
  assert.deepEqual(markers(projection).at(-1), {
    type: "modelChange",
    fromProvider: "local",
    fromModel: "qwen",
    toProvider: "local",
    toModel: "qwen",
    toThought: "low",
    fromThought: "high",
  });

  // Nothing changed: no notice.
  runTurn(projection, 3);
  assert.equal(markers(projection).length, 1);

  // Mode change only.
  projection.applyEvent(event(SessionEventType.SessionModeChanged, "", { mode: "edit" }));
  runTurn(projection, 4);
  assert.deepEqual(markers(projection).at(-1), {
    type: "modelChange",
    fromProvider: "local",
    fromModel: "qwen",
    toProvider: "local",
    toModel: "qwen",
    toThought: "low",
    fromMode: "build",
    toMode: "edit",
  });

  // A model switch keeps the plain model marker (no reasoning notice even though it changed).
  selectModel(projection, "gemma", "high");
  runTurn(projection, 5);
  assert.deepEqual(markers(projection).at(-1), {
    type: "modelChange",
    fromProvider: "local",
    fromModel: "qwen",
    toProvider: "local",
    toModel: "gemma",
    toThought: "high",
  });
  assert.equal(markers(projection).length, 3);
});
