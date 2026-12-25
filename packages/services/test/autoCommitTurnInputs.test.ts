// specs/auto-commit.md, "Recording before the agent can act": which v4 commands may start a turn
// (and so get a start record), and how the agent's answer settles it.
import assert from "node:assert/strict";
import test from "node:test";
import { turnInputOutcomeOf, turnInputSubmissionOf } from "../src/orvlet-agent/orvletAgentService.js";

const envelope = (type: string, sessionId: string | null, payload: Record<string, unknown>) =>
  ({ workspacePath: "/repo", envelope: { commandId: "c", clientId: "x", sessionId, type, payload, issuedAt: 1 } }) as never;

test("first inputs, sendText and design implementation are turn inputs; other commands are not", () => {
  assert.deepEqual(turnInputSubmissionOf(envelope("sendText", "s", { text: "hi" })), { workspacePath: "/repo", sessionId: "s" });
  assert.deepEqual(turnInputSubmissionOf(envelope("sendDesignImplementation", "s", { text: "hi", requestedDelivery: "startNow" })), {
    workspacePath: "/repo",
    sessionId: "s",
    requestedDelivery: "startNow",
  });
  assert.deepEqual(turnInputSubmissionOf(envelope("sendText", "s", { text: "2", asyncQuestionAnswer: { questionId: "q" } })), {
    workspacePath: "/repo",
    sessionId: "s",
    questionAnswer: true,
  });
  assert.deepEqual(turnInputSubmissionOf(envelope("createSession", null, { workspaceId: "/repo", firstInput: { text: "go" } })), { workspacePath: "/repo" });
  assert.deepEqual(turnInputSubmissionOf(envelope("createSelectionSideSession", "parent", { firstInput: { text: "go" } })), { workspacePath: "/repo" });
  assert.equal(turnInputSubmissionOf(envelope("createSession", null, { workspaceId: "/repo" })), undefined, "a draft session starts no turn");
  assert.equal(turnInputSubmissionOf(envelope("createSelectionSideSession", "parent", {})), undefined);
  assert.equal(turnInputSubmissionOf(envelope("resolveInteraction", "s", {})), undefined);
});

test("the agent's answer decides: accepted startNow keeps the record, everything else discards it", () => {
  const ack = (status: string, result?: unknown) => ({ commandId: "c", status, revisionAtDecision: 0, ...(result ? { result } : {}) }) as never;
  assert.deepEqual(turnInputOutcomeOf(ack("accepted", { type: "inputAccepted", delivery: "guide", inputId: "i" })), { accepted: true, delivery: "guide" });
  assert.deepEqual(turnInputOutcomeOf(ack("accepted", { type: "inputAccepted", delivery: "startNow", inputId: "i" })), { accepted: true, delivery: "startNow" });
  assert.deepEqual(turnInputOutcomeOf(ack("accepted", { type: "createSession", sessionId: "new", input: { delivery: "startNow", inputId: "i" } })), {
    accepted: true,
    sessionId: "new",
    delivery: "startNow",
  });
  assert.deepEqual(turnInputOutcomeOf(ack("duplicate")), { accepted: false });
  assert.deepEqual(turnInputOutcomeOf(ack("rejected")), { accepted: false });
});
