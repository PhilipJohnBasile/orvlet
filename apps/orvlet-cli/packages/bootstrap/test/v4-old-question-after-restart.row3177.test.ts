// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-old-question-after-restart.row3177.test.ts
// Row 3177, "a question older than the current turn stays answerable": a non-blocking question
// (specs/non-blocking-questions.md) asked in one turn is still answerable after a later, unrelated
// turn has run and the agent has restarted. The answer is admitted once, starts the next turn and
// reaches the model; a second answer is refused. Real protocol agent over in-memory stdio, real
// session store, scripted loopback model. No product code is specific to this test.
import "../../../../../tests/helpers/scratch-process-home.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { asyncQuestionCommandId } from "@orvlet/shared/orvlet-protocol-v4";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.js";
import { createAcpHome } from "./acp-harness.js";
import { FakeHost, startModel } from "./protocol-host-harness.js";

const question = {
  questions: [
    {
      header: "Format",
      question: "Which format?",
      options: [
        { label: "Short", description: "A summary" },
        { label: "Long", description: "All details" },
      ],
      multiSelect: false,
    },
  ],
};

test("a question from an earlier turn is answerable after a later turn and a restart", { timeout: 120_000 }, async () => {
  const model = await startModel();
  const home = await createAcpHome(model.port);
  const start = () => {
    const host = new FakeHost();
    const task = runOrvletProtocolAgent({
      cwd: home.workspace,
      env: home.env,
      input: host.input,
      output: host.output,
      presentationSurface: "orvlet_desktop",
      version: "test",
    });
    return { host, close: async () => { host.input.end(); await task; } };
  };
  const answered = (host: FakeHost, sessionId: string, text: string) =>
    host.rows(sessionId).some((row) => row.kind === "assistantText" && row.text === text) &&
    host.control(sessionId)?.canStop === false;
  let agent = start();
  try {
    const created = await agent.host.command("createSession", null, { workspaceId: home.workspace, config: { mode: "default" } });
    const sessionId = (created.result as { sessionId: string }).sessionId;
    await agent.host.call("v4/conversation/subscribe", { topic: `conversation/${sessionId}`, connectionId: "old-question", clientMode: "desktop-continuous" });

    // Turn 1 asks the question and finishes without an answer.
    model.script.push(
      { kind: "toolCall", id: "question1", name: "AskUserQuestionAsync", arguments: question },
      { kind: "deltas", parts: ["Continuing independently."] },
    );
    await agent.host.command("sendText", sessionId, { text: "Ask an asynchronous question and keep working." });
    await agent.host.waitFor(() => answered(agent.host, sessionId, "Continuing independently."), 30_000, "the first turn");
    const row = agent.host.rows(sessionId).find((candidate) => candidate.kind === "toolCall" && candidate.toolName === "AskUserQuestionAsync")!;
    assert.equal(row.status, "success", JSON.stringify(row));
    const binding = { messageId: String(row.assistantResponseId), toolCallId: String(row.toolCallId), question };

    // Turn 2 is unrelated and finishes: the question is now older than the current turn.
    model.script.push({ kind: "deltas", parts: ["Follow-up done."] });
    const followUp = await agent.host.command("sendText", sessionId, { text: "An unrelated follow-up." });
    assert.equal(followUp.status, "accepted", JSON.stringify(followUp));
    await agent.host.waitFor(() => answered(agent.host, sessionId, "Follow-up done."), 30_000, "the second turn");
    const requestsBeforeRestart = model.requests.length;

    // The agent restarts; a new process on the same home resumes the task.
    await agent.close();
    agent = start();
    await agent.host.call("v4/conversation/subscribe", { topic: `conversation/${sessionId}`, connectionId: "old-question-2", clientMode: "desktop-continuous" });
    await agent.host.waitFor(() => agent.host.control(sessionId) !== undefined, 30_000, "the resumed task");
    assert.equal(model.requests.length, requestsBeforeRestart, "the restart sends nothing to the model");

    // The old question is answered now: admitted once, delivered as the next turn.
    const commandId = asyncQuestionCommandId(binding);
    model.script.push({ kind: "deltas", parts: ["Answer received."] });
    const accepted = await agent.host.call("v4/command", {
      commandId,
      clientId: agent.host.clientId,
      sessionId,
      type: "sendText",
      payload: { text: "Answer to question question1: Short", asyncQuestionAnswer: binding },
      issuedAt: Date.now(),
    });
    assert.equal((accepted.result as { status: string }).status, "accepted", JSON.stringify(accepted));
    await agent.host.waitFor(() => answered(agent.host, sessionId, "Answer received."), 30_000, "the answer's turn");
    assert.match(JSON.stringify(model.requests.at(-1)?.messages), /Answer to question question1: Short/u);
    assert.equal(
      agent.host.rows(sessionId).filter((candidate) => candidate.kind === "userInput" && candidate.text === "Answer to question question1: Short").length,
      1,
    );

    // It stays answered: a second, different answer is refused.
    const duplicate = await agent.host.command("sendText", sessionId, { text: "another answer", asyncQuestionAnswer: binding });
    assert.notEqual(duplicate.status, "accepted", JSON.stringify(duplicate));
  } finally {
    await agent.close();
    await model.close();
    await home.cleanup();
  }
});
