import assert from "node:assert/strict";
import test from "node:test";
import { claudeCodeLaunchContext, evaluateAgentPromptFit, pickMeasurement } from "../src/agentPromptFit.js";

test("fit states and the no-model line", () => {
  assert.equal(evaluateAgentPromptFit({ agentId: "pi", contextTokens: null, measurement: null }).state, "no-model");
  assert.equal(evaluateAgentPromptFit({ agentId: "pi", contextTokens: 64_000, measurement: null }).state, "fits");
  assert.equal(evaluateAgentPromptFit({ agentId: "opencode", contextTokens: 16_000, measurement: null }).state, "tight");
  assert.equal(evaluateAgentPromptFit({ agentId: "claude-code", contextTokens: 8_192, measurement: null }).state, "wont-fit");
});

test("a measurement replaces the estimate and names its version; the newest of the same version wins", () => {
  const measurements = [
    { agentId: "pi", agentVersion: "1.0", tokens: 7000, measuredAt: 1 },
    { agentId: "pi", agentVersion: "1.0", tokens: 7100, measuredAt: 2 },
    { agentId: "pi", agentVersion: "0.9", tokens: 1, measuredAt: 3 },
  ];
  assert.equal(pickMeasurement(measurements, "pi", "1.0")?.tokens, 7100);
  const fit = evaluateAgentPromptFit({ agentId: "pi", contextTokens: 32_000, measurement: pickMeasurement(measurements, "pi", "1.0") });
  assert.deepEqual([fit.estimated, fit.promptTokens, fit.agentVersion], [false, 7100, "1.0"]);
  assert.equal(pickMeasurement(measurements, "pi", "2.0"), null);
});

test("Claude Code note under 100K and the 128K launch context", () => {
  assert.ok(evaluateAgentPromptFit({ agentId: "claude-code", contextTokens: 64_000, measurement: null }).note);
  assert.equal(evaluateAgentPromptFit({ agentId: "claude-code", contextTokens: 200_000, measurement: null }).note, null);
  assert.equal(claudeCodeLaunchContext({ modelMaxContext: 262_144 }), 131_072);
  assert.equal(claudeCodeLaunchContext({ modelMaxContext: 262_144, pinnedContext: 32_768 }), 32_768);
  assert.equal(claudeCodeLaunchContext({ modelMaxContext: 65_536 }), 65_536);
  assert.equal(claudeCodeLaunchContext({ modelMaxContext: null }), null);
});

test("the model server's own prompt-token count is read from OpenAI, Anthropic and streamed responses", async () => {
  const { promptTokensFromResponseText } = await import("../src/agentPromptFit.js");
  assert.equal(promptTokensFromResponseText('{"usage":{"prompt_tokens":1234,"completion_tokens":5}}'), 1234);
  assert.equal(promptTokensFromResponseText('event: message_start\ndata: {"message":{"usage":{"input_tokens":23374,"output_tokens":1}}}\n\nevent: message_delta\ndata: {"usage":{"output_tokens":9}}'), 23374);
  assert.equal(promptTokensFromResponseText('data: {"usage":{"prompt_tokens":10}}\ndata: {"usage":{"prompt_tokens":77}}'), 77);
  assert.equal(promptTokensFromResponseText('{"choices":[]}'), null);
  const counted = evaluateAgentPromptFit({ agentId: "pi", contextTokens: 32_000, measurement: { agentId: "pi", agentVersion: "1", tokens: 100, measuredAt: 1, source: "model-tokenizer" } });
  assert.equal(counted.counted, "model-tokenizer");
  assert.equal(evaluateAgentPromptFit({ agentId: "pi", contextTokens: 32_000, measurement: null }).counted, null);
});
