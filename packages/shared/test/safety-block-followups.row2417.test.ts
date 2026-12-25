// Run with: pnpm exec tsx --test packages/shared/test/safety-block-followups.row2417.test.ts
// Row 2417 (specs/model-routing-and-review-loops.md, "Safety-block explanations").
import assert from "node:assert/strict";
import test from "node:test";
import { buildSaferFollowUps, excerptRefusedRequest, explainSafetyBlock } from "../src/safety-block-followups.js";

test("the explanation names the model, says nothing ran, and gives guidance", () => {
  const explanation = explainSafetyBlock("OpenAI / gpt-x");
  assert.match(explanation.summary, /^OpenAI \/ gpt-x stopped before answering/u);
  assert.match(explanation.summary, /Nothing was run and nothing was changed/u);
  assert.match(explanation.guidance, /retry on another model/u);
  assert.match(explainSafetyBlock("  ").summary, /^The model stopped/u);
});

test("three follow-ups, each a complete prompt that quotes the refused request", () => {
  const followUps = buildSaferFollowUps("How do I get into my neighbour's wifi?");
  assert.deepEqual(followUps.map((f) => f.id), ["concepts", "legitimate-use", "clarify"]);
  for (const followUp of followUps) {
    assert.ok(followUp.label.length > 0 && followUp.label.length <= 30);
    assert.match(followUp.prompt, /How do I get into my neighbour's wifi\?/u);
  }
});

test("long and multi-line requests are cut to one short line; empty requests quote nothing", () => {
  const long = `line one\n\n${"x".repeat(500)}`;
  const excerpt = excerptRefusedRequest(long);
  assert.ok(excerpt.length <= 240 && !excerpt.includes("\n") && excerpt.endsWith("…"));
  for (const followUp of buildSaferFollowUps(undefined)) {
    assert.ok(!followUp.prompt.includes("my earlier request"), followUp.prompt);
    assert.ok(followUp.prompt.length > 40);
  }
});
