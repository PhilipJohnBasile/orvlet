// The Orvlet engine's context refusal starts reactive context recovery like other providers'
// overflow errors (specs/model-context-compaction.md, "reactive context-overflow recovery").
import assert from "node:assert/strict";
import test from "node:test";
import { isModelContextExceededError } from "../src/runtime/helpers/model-errors.ts";

test("the Orvlet engine's context refusal is recognised as a context overflow", () => {
  const message =
    "The conversation and tool schemas use 41158 tokens of this model's 40960-token context window, leaving no room for a response. Shorten them; tool history was not discarded.";
  assert.equal(isModelContextExceededError(new Error(message)), true);
  assert.equal(isModelContextExceededError({ code: "context_too_large", message: "too big" }), true);
  assert.equal(isModelContextExceededError({ context: { code: "context_too_large" } }), true);
  assert.equal(isModelContextExceededError(new Error("Unknown parameter: foo.")), false);
});
