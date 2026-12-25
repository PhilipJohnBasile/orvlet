import assert from "node:assert/strict";
import test from "node:test";
import { mcpBridgeFirstInput } from "../src/mcp-bridge/mcpBridgeProjection.js";

test("an external native target is bound to the immutable first input, including its disabled reasoning level", () => {
  const selection = { providerId: "apple", modelId: "apple-foundation-model", options: { reasoningLevel: "disabled" } };
  const input = mcpBridgeFirstInput("Answer directly", "ask", selection);
  assert.notEqual(input.modelSelection, selection);
  assert.deepEqual(input, { text: "Answer directly", mode: "build", planEnabled: false, modelSelection: selection });
  selection.options.reasoningLevel = "none";
  assert.equal(input.modelSelection?.options?.reasoningLevel, "disabled");
});
