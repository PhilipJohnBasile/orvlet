// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/tool-call-in-reasoning.row2217.test.ts
// Row 2217 (specs/orvlet-engine-server-hardening.md): a Flint turn whose only tool call sits inside its reasoning
// ends with the typed finish reason tool_call_in_reasoning; the agent shows a retryable error instead of stopping.
import assert from "node:assert/strict";
import test from "node:test";
import {
  createToolCallInReasoningError,
  isToolCallInReasoning,
  TOOL_CALL_IN_REASONING_FINISH,
} from "../src/runtime/helpers/model-errors.ts";

test("row 2217: only an empty turn with the typed finish reason is a tool call in reasoning", () => {
  assert.equal(isToolCallInReasoning(TOOL_CALL_IN_REASONING_FINISH, 0, 0), true);
  assert.equal(isToolCallInReasoning(` ${TOOL_CALL_IN_REASONING_FINISH} `, 0, 0), true);
  assert.equal(isToolCallInReasoning(TOOL_CALL_IN_REASONING_FINISH, 5, 0), false);
  assert.equal(isToolCallInReasoning(TOOL_CALL_IN_REASONING_FINISH, 0, 1), false);
  assert.equal(isToolCallInReasoning("stop", 0, 0), false);
  assert.equal(isToolCallInReasoning(undefined, 0, 0), false);
});

test("row 2217: the error is shown, recoverable and retryable, and names the model", () => {
  const error = createToolCallInReasoningError("other", { modelId: "flint-int4", providerId: "orvlet-engine" });
  assert.match(error.message, /inside its reasoning/);
  assert.equal(error.retryable, true);
  assert.equal(error.recoverable, true);
  assert.equal(error.context?.reason, TOOL_CALL_IN_REASONING_FINISH);
  assert.equal(error.context?.modelId, "flint-int4");
});
