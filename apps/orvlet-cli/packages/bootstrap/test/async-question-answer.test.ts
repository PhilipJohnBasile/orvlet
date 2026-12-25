import assert from "node:assert/strict";
import test from "node:test";
import { validateAsyncQuestionAnswer } from "../src/orvlet-protocol/async-question-answer.js";
import type { SessionStorePort, SessionId } from "@orvlet/contracts";
const question = {questions: [{header: "Format", question: "Which format?", options: [{label: "Short", description: "Summary"}, {label: "Long", description: "Details"}], multiSelect: false}]};
const binding = {messageId: "message", toolCallId: "tool", question};
const tool = {type: "tool", callID: "tool", tool: "AskUserQuestionAsync", state: {status: "completed", input: question}};
function store(parts: unknown[] = [tool], inputs: unknown[] = []): SessionStorePort {
  return {getSession: async () => ({taskType: "interactive"}), messages: async () => [{info: {id: "message", role: "assistant"}, parts}], listSessionInputs: async () => inputs, saveSessionInput: async () => {}} as unknown as SessionStorePort;
}
test("only an exact completed same-task question is answerable", async () => {
  await validateAsyncQuestionAnswer(store(), "session" as SessionId, binding);
  await assert.rejects(validateAsyncQuestionAnswer(store([]), "session" as SessionId, binding), /no longer available/);
  await assert.rejects(validateAsyncQuestionAnswer(store([tool, tool]), "session" as SessionId, binding), /no longer available/);
  await assert.rejects(validateAsyncQuestionAnswer(store([{...tool, state: {...tool.state, status: "error"}}]), "session" as SessionId, binding), /no longer available/);
  await assert.rejects(validateAsyncQuestionAnswer(store(), "session" as SessionId, {...binding, messageId: "other-task-message"}), /no longer available/);
  await assert.rejects(validateAsyncQuestionAnswer(store(), "session" as SessionId, {...binding, question: {questions: [{...question.questions[0]!, question: "Changed?"}]}}), /changed/);
});
test("durable answer reservations survive discarded or failed delivery", async () => {
  for (const status of ["admitted", "promoted", "failed", "cancelled", "discarded"]) {
    await assert.rejects(validateAsyncQuestionAnswer(store([tool], [{status, payload: {conversationInputIntent: {asyncQuestionAnswer: binding}}}]), "session" as SessionId, binding), /already submitted/);
  }
});
