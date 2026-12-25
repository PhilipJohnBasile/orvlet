// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/stream-retry-boundary-row1960.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { isRetrySafePreludeStreamEvent } from "../src/model/stream-retry-boundary.ts";

test("a non-empty tool input delta commits the stream so streaming arguments reach the UI (row 1960)", () => {
  assert.equal(isRetrySafePreludeStreamEvent({ type: "tool_input_start", id: "c1", toolName: "t" }), true);
  assert.equal(isRetrySafePreludeStreamEvent({ type: "tool_input_delta", id: "c1", delta: "" }), true);
  assert.equal(isRetrySafePreludeStreamEvent({ type: "tool_input_delta", id: "c1", delta: '{"a' }), false);
});
