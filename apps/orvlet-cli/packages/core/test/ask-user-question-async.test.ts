import assert from "node:assert/strict";
import test from "node:test";
import { askUserQuestionAsyncToolEntry } from "../src/tool/handlers/ask-user-question-async.js";
import { registerBuiltInTools } from "../src/tool/handlers/index.js";
import { createToolRegistry } from "../src/tool/registry.js";
import { isProgramCallableTool } from "../src/tool/run-code/program-tools.js";
const input = {questions: [{header: "Format", question: "Which format?", options: [{label: "Short", description: "Summary"}, {label: "Long", description: "Details"}]}]};
test("async question returns immediately without interaction or permission resolution", async () => {
  const result = await askUserQuestionAsyncToolEntry.handler(input, {toolCallId: "full-call-identity"} as never);
  assert.equal((result as {questionId: string}).questionId, "full-call-identity");
  assert.equal(askUserQuestionAsyncToolEntry.metadata.needsApproval, false);
  assert.equal(askUserQuestionAsyncToolEntry.metadata.requiresUserInteraction, false);
  assert.equal(isProgramCallableTool(askUserQuestionAsyncToolEntry), false);
});
test("registration is explicit and automation execution refuses", async () => {
  const registry = createToolRegistry();
  registerBuiltInTools(registry, {});
  assert.equal(registry.get("AskUserQuestionAsync"), undefined);
  const desktop = createToolRegistry();
  registerBuiltInTools(desktop, {includeAsyncQuestions: true});
  assert.ok(desktop.get("AskUserQuestionAsync"));
  await assert.rejects(askUserQuestionAsyncToolEntry.handler(input, {toolCallId: "call", automationTurn: true} as never), /unavailable/);
});
