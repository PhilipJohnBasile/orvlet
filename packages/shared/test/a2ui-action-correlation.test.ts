// A2UI action IDs and correlated responses (specs/a2ui-action-correlation.md).
// Run with: pnpm exec tsx --test packages/shared/test/a2ui-action-correlation.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  a2uiActionCallId,
  a2uiActionDraft,
  a2uiActionId,
  buildA2uiActionResponse,
  correlateA2uiActionResponse,
  createA2uiPendingActions,
  registerA2uiActionCall,
} from "../src/a2ui/index.js";

test("round trip: draft carries IDs, the response correlates once", () => {
  const actionId = a2uiActionId("order", "buy", "place_order");
  const callId = a2uiActionCallId(actionId, 1);
  const draft = a2uiActionDraft({ name: "place_order", surfaceId: "order", componentId: "buy", source: "shop", context: [], actionId, callId });
  assert.match(draft, /actionId: order\/buy\/place_order\ncallId: order\/buy\/place_order#1/u);
  let state = registerA2uiActionCall(createA2uiPendingActions(), actionId, callId);
  const response = buildA2uiActionResponse({ actionId, callId, result: { confirmation: "42" } });
  const wire = JSON.parse(JSON.stringify(response)) as unknown;
  const first = correlateA2uiActionResponse(state, wire);
  assert.equal(first.kind, "matched");
  if (first.kind === "matched") {
    assert.equal(first.response.result?.confirmation, "42");
    state = first.state;
  }
  assert.deepEqual(correlateA2uiActionResponse(state, wire), { kind: "rejected", reason: "unknown-call" });
});

test("invalid, mismatched and error responses", () => {
  const actionId = a2uiActionId("s", "c", "n");
  const callId = a2uiActionCallId(actionId, 2);
  const state = registerA2uiActionCall(createA2uiPendingActions(), actionId, callId);
  assert.deepEqual(correlateA2uiActionResponse(state, { callId }), { kind: "rejected", reason: "invalid" });
  const other = buildA2uiActionResponse({ actionId: "x/y/z", callId });
  assert.deepEqual(correlateA2uiActionResponse(state, other), { kind: "rejected", reason: "action-mismatch" });
  const failed = correlateA2uiActionResponse(state, buildA2uiActionResponse({ actionId, callId, error: "denied" }));
  assert.equal(failed.kind === "matched" && failed.response.status, "error");
});
