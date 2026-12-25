// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/*.test.ts
// Regression tests for specs/standalone-desktop.md: the projected Full access grant marker only
// describes the mode change that granted it and is never re-seeded after the task left Full access.
import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType, type SessionEvent } from "@orvlet/contracts";
import { ProductProjection } from "../src/orvlet-protocol-v4/product-projection.ts";

const SESSION = "sess_full_access_guard";
let sequence = 0;

function modeChanged(payload: Record<string, unknown>): SessionEvent {
  sequence += 1;
  return {
    id: `evt_${sequence}`,
    sessionId: SESSION,
    type: SessionEventType.SessionModeChanged,
    timestamp: new Date(1_790_000_000_000 + sequence),
    traceId: "trace",
    sequenceNumber: sequence,
    payload,
  } as unknown as SessionEvent;
}

test("a later mode change drops the Full access grant marker", () => {
  const projection = new ProductProjection(SESSION, "epoch");
  projection.applyEvent(
    modeChanged({
      mode: "yolo",
      planEnabled: false,
      previousMode: "build",
      source: "command",
      permissionGrant: { interactionId: "perm_1", queueItemIds: [] },
    }),
  );
  assert.equal(projection.getSnapshot().config.mode, "yolo");
  assert.deepEqual(projection.getSnapshot().config.permissionGrant, { interactionId: "perm_1" });

  projection.applyEvent(
    modeChanged({ mode: "build", planEnabled: false, previousMode: "yolo", source: "command" }),
  );
  assert.equal(projection.getSnapshot().config.mode, "build");
  assert.equal(projection.getSnapshot().config.permissionGrant, undefined);
});

test("a stale runtime grant ID is not seeded while the mode is not Full access", () => {
  const projection = new ProductProjection(SESSION, "epoch");
  projection.seedConfig({ mode: "build", permissionGrant: { interactionId: "perm_old" } });
  assert.equal(projection.getSnapshot().config.mode, "build");
  assert.equal(projection.getSnapshot().config.permissionGrant, undefined);
});

test("a grant is seeded while the runtime is still in Full access", () => {
  const projection = new ProductProjection(SESSION, "epoch");
  projection.seedConfig({ mode: "yolo", permissionGrant: { interactionId: "perm_live" } });
  assert.deepEqual(projection.getSnapshot().config.permissionGrant, { interactionId: "perm_live" });
});

test("a one-time approval request never offers Full access as the approve-once option", () => {
  const projection = new ProductProjection(SESSION, "epoch");
  sequence += 1;
  const deltas = projection.applyEvent({
    id: `evt_${sequence}`,
    sessionId: SESSION,
    type: SessionEventType.PermissionRequested,
    timestamp: new Date(1_790_000_000_000 + sequence),
    traceId: "trace",
    sequenceNumber: sequence,
    payload: {
      requestId: "perm_web",
      toolCallId: "call_web",
      toolName: "WebFetch",
      reason: "Tool has side effects and requires approval",
      input: { url: "https://example.com", prompt: "heading" },
      fullAccessSupported: true,
    },
  } as unknown as SessionEvent);
  const pending = projection.getSnapshot().pendingInteractions.find(
    (item) => item.payload.kind === "permission",
  );
  assert.ok(pending, `permission interaction projected (deltas: ${deltas.length})`);
  assert.equal(pending.payload.kind, "permission");
  if (pending.payload.kind !== "permission") return;
  const allowOnce = pending.payload.options.find((item) => item.kind === "allowOnce");
  assert.equal(allowOnce?.optionId, "allowOnce");
  assert.ok(!pending.payload.options.some((item) => item.optionId === "fullAccess"));
  // Full access is a separate option whose static response is a denial, so a client that does
  // not understand it can never turn it into an approval.
  assert.equal(pending.payload.fullAccessOption?.optionId, "fullAccess");
  assert.equal(pending.payload.fullAccessOption?.response?.decision, "deny");
});
