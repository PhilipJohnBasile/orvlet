// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-prompt-suggestion.test.ts
// Next-prompt suggestion (specs/prompt-suggestions.md): after a real turn of the protocol agent,
// the desktop's request built from the transcript rows goes through workspace/generateText to a
// scripted OpenAI-compatible model on 127.0.0.1, and the parsed suggestion is the model's line.
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import {
  NEXT_PROMPT_MAX_OUTPUT_TOKENS,
  NEXT_PROMPT_QUERY_SOURCE,
  buildNextPromptMessages,
  nextPromptSelection,
  parseNextPromptSuggestion,
} from "../../../../../packages/ui/src/v4/composer/promptSuggestions.ts";
import { startProtocolAgent, type ProtocolAgentHarness } from "./v4-host-harness.ts";

let harness: ProtocolAgentHarness;
const suggestionRequests: string[] = [];

before(async () => {
  harness = await startProtocolAgent(() => ({ text: "I added greet() to src/greet.js." }), {
    sideText: (body) => {
      const text = JSON.stringify(body.messages);
      if (!text.includes("You predict what the user will ask next")) return "Fixture title";
      suggestionRequests.push(text);
      return '"Add a unit test for greet()"';
    },
  });
});

after(async () => {
  await harness.close();
});

test("the suggestion request uses the transcript's visible text and returns the model's line", { timeout: 60_000 }, async () => {
  const created = await harness.host.command("createSession", null, { workspaceId: harness.home.workspace, config: { mode: "build" } });
  const sessionId = (created.result as { sessionId: string }).sessionId;
  await harness.host.subscribe(sessionId);
  const sent = await harness.host.command("sendText", sessionId, { text: "Add a greet function" });
  assert.equal(sent.status, "accepted", JSON.stringify(sent));
  await harness.host.waitForAnswer(sessionId, "I added greet() to src/greet.js.");

  const messages = buildNextPromptMessages(harness.host.rows(sessionId) as never);
  assert.ok(messages, "a finished turn has a request");
  const selection = nextPromptSelection({ providerId: "fixture", modelId: "fixture-model" }, ["default"]);
  const response = await harness.host.call("workspace/generateText", {
    workspace: { workspacePath: harness.home.workspace, workspaceKey: harness.home.workspace },
    selection,
    messages,
    querySource: NEXT_PROMPT_QUERY_SOURCE,
    maxOutputTokens: NEXT_PROMPT_MAX_OUTPUT_TOKENS,
  });
  assert.equal(response.error, undefined, JSON.stringify(response.error));
  assert.equal(parseNextPromptSuggestion((response.result as { text: string }).text), "Add a unit test for greet()");
  assert.equal(suggestionRequests.length, 1);
  assert.match(suggestionRequests[0]!, /User: Add a greet function/);
  assert.match(suggestionRequests[0]!, /Assistant: I added greet\(\) to src\/greet\.js\./);
});
