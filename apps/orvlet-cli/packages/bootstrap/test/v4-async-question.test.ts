import "../../../../../tests/helpers/scratch-process-home.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.js";
import { createAcpHome } from "./acp-harness.js";
import { FakeHost, startModel } from "./protocol-host-harness.js";
import { asyncQuestionCommandId } from "@orvlet/shared/orvlet-protocol-v4";
const question = { questions: [{ header: "Format", question: "Which format?", options: [{label: "Short", description: "A summary"}, {label: "Long", description: "All details"}], multiSelect: false }] };
test("async question continues immediately, admits one answer, and refuses duplicates after restart", {timeout: 90000}, async () => {
  const model = await startModel();
  const home = await createAcpHome(model.port);
  const start = () => {
    const host = new FakeHost();
    const task = runOrvletProtocolAgent({cwd: home.workspace, env: home.env, input: host.input, output: host.output, presentationSurface: "orvlet_desktop", version: "test"});
    return {host, task, close: async () => {host.input.end(); await task;}};
  };
  let agent = start();
  try {
    const created = await agent.host.command("createSession", null, {workspaceId: home.workspace, config: {mode: "default"}});
    const sessionId = (created.result as {sessionId: string}).sessionId;
    await agent.host.call("v4/conversation/subscribe", {topic: `conversation/${sessionId}`, connectionId: "question", clientMode: "desktop-continuous"});
    model.script.push({kind: "toolCall", id: "question1", name: "AskUserQuestionAsync", arguments: question}, {kind: "deltas", parts: ["Continuing independently."]});
    await agent.host.command("sendText", sessionId, {text: "Ask an asynchronous question and keep working."});
    await agent.host.waitFor(() => agent.host.rows(sessionId).some(row => row.kind === "assistantText" && row.text === "Continuing independently.") && agent.host.control(sessionId)?.canStop === false, 30000, "independent continuation");
    assert.ok(model.requests[0]?.tools.includes("AskUserQuestionAsync"), JSON.stringify({tools: model.requests[0]?.tools, rows: agent.host.rows(sessionId)}));
    const row = agent.host.rows(sessionId).find(row => row.kind === "toolCall" && row.toolName === "AskUserQuestionAsync")!;
    assert.equal(row.status, "success", JSON.stringify(row));
    const binding = {messageId: String(row.assistantResponseId), toolCallId: String(row.toolCallId), question};
    const stale = await agent.host.command("sendText", sessionId, {text: "answer", asyncQuestionAnswer: {...binding, question: {...question, questions: [{...question.questions[0]!, question: "Changed?"}]}}});
    assert.notEqual(stale.status, "accepted");
    const orphan = await agent.host.command("sendText", sessionId, {text: "answer", asyncQuestionAnswer: {...binding, toolCallId: "missing"}});
    assert.notEqual(orphan.status, "accepted");
    const commandId = asyncQuestionCommandId(binding);
    model.script.push({kind: "deltas", parts: ["Answer received."]});
    const accepted = await agent.host.call("v4/command", {commandId, clientId: agent.host.clientId, sessionId, type: "sendText", payload: {text: "Answer to question question1: Short", asyncQuestionAnswer: binding}, issuedAt: Date.now()});
    assert.equal((accepted.result as {status: string}).status, "accepted", JSON.stringify(accepted));
    await agent.host.waitFor(() => agent.host.rows(sessionId).some(row => row.kind === "assistantText" && row.text === "Answer received.") && agent.host.control(sessionId)?.canStop === false, 30000, "answer delivery");
    assert.match(JSON.stringify(model.requests.at(-1)?.messages), /Answer to question question1: Short/);
    const duplicate = await agent.host.command("sendText", sessionId, {text: "another answer", asyncQuestionAnswer: binding});
    assert.notEqual(duplicate.status, "accepted", JSON.stringify(duplicate));
    const next = await agent.host.command("createSession", null, {workspaceId: home.workspace, config: {mode: "default", followupMode: "guide"}});
    const busyId = (next.result as {sessionId: string}).sessionId;
    await agent.host.call("v4/conversation/subscribe", {topic: `conversation/${busyId}`, connectionId: "busy-question", clientMode: "desktop-continuous"});
    await agent.host.command("setFollowupMode", busyId, {mode: "guide"});
    model.script.push({kind: "toolCall", id: "question2", name: "AskUserQuestionAsync", arguments: question}, {kind: "deltas", parts: Array.from({length: 40}, (_, index) => `Working ${index}. `)}, {kind: "deltas", parts: ["Guide received."]});
    await agent.host.command("sendText", busyId, {text: "Ask asynchronously and continue working."});
    await agent.host.waitFor(() => agent.host.rows(busyId).some(row => row.kind === "assistantText" && String(row.text).startsWith("Working 0.")) && agent.host.control(busyId)?.canStop === true, 30000, "question while turn runs");
    const busyRow = agent.host.rows(busyId).find(row => row.kind === "toolCall" && row.toolCallId === "question2")!;
    const busyBinding = {...binding, messageId: String(busyRow.assistantResponseId), toolCallId: "question2"};
    const [guided, competing] = await Promise.all([
      agent.host.call("v4/command", {commandId: asyncQuestionCommandId(busyBinding), clientId: agent.host.clientId, sessionId: busyId, type: "sendText", payload: {text: "Answer to question question2: Long", asyncQuestionAnswer: busyBinding, requestedDelivery: "guide"}, issuedAt: Date.now()}),
      agent.host.command("sendText", busyId, {text: "competing answer", asyncQuestionAnswer: busyBinding}),
    ]);
    assert.notEqual(competing.status, "accepted", "concurrent distinct answer is refused");
    assert.equal((guided.result as {status: string}).status, "accepted", JSON.stringify(guided));
    assert.ok(["guide", "queue"].includes((guided.result as {result: {delivery: string}}).result.delivery), "busy input retains the existing admission delivery");
    await agent.host.waitFor(() => agent.host.rows(busyId).some(row => row.kind === "assistantText" && row.text === "Guide received.") && agent.host.control(busyId)?.canStop === false, 30000, "guided answer continuation");
    assert.match(JSON.stringify(model.requests.at(-1)?.messages), /Answer to question question2: Long/);
    assert.ok(agent.host.rows(busyId).some(row => row.kind === "userInput" && row.text === "Answer to question question2: Long" && row.guided === true), "busy answer is actually projected as guided input");

    assert.equal(agent.host.rows(busyId).filter(row => row.kind === "userInput" && row.text === "Answer to question question2: Long").length, 1);
    await agent.close();
    agent = start();
    const readback = await agent.host.call("v4/commands/query", {commands: [{sessionId, commandId}]});
    assert.equal(readback.error, undefined, JSON.stringify(readback));
    assert.equal((readback.result as {results: Array<{result: {status: string}}>}).results[0]?.result.status, "accepted", JSON.stringify(readback));
    const restartedDuplicate = await agent.host.command("sendText", sessionId, {text: "after restart", asyncQuestionAnswer: binding});
    assert.notEqual(restartedDuplicate.status, "accepted", JSON.stringify(restartedDuplicate));

  } finally { await agent.close(); await model.close(); await home.cleanup(); }
});
