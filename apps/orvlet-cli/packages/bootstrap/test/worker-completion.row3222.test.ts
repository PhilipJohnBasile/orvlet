// Production stdio, CommandInbox and SQLite evidence; the provider is explicitly scripted.
import assert from "node:assert/strict";
import test from "node:test";
import { startProtocolAgent, requestText, startScriptedModel, FakeHost } from "./v4-host-harness.ts";
import { createAcpHome } from "./acp-harness.ts";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.ts";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";

test("ordinary child terminal evidence wakes its actual parent once through CommandInbox", { timeout: 120_000 }, async () => {
  const requests: string[] = [];
  const harness = await startProtocolAgent(body => {
    const text = requestText(body);
    requests.push(text);
    const latest = JSON.stringify((body.messages as Array<{role: string; content: unknown}>).findLast(message => message.role === "user")?.content);
    return { text: latest.includes("Worker ") ? "PARENT-ACTUAL-WAKE" : latest.includes("CHILD-ASSIGNMENT") ? "CHILD-ACTUAL-RESULT" : "PARENT-READY" };
  });
  try {
    const created = await harness.host.command("createSession", null, { workspaceId: harness.home.workspace });
    const parent = (created.result as { sessionId: string }).sessionId;
    await harness.host.subscribe(parent);
    await harness.host.command("sendText", parent, { text: "Initialize the parent" });
    await harness.host.waitForAnswer(parent, "PARENT-READY", 60_000);
    const fence = await harness.host.command("workerParentBranch", parent, {});
    assert.equal(fence.status, "accepted", JSON.stringify(fence));
    const childCreated = await harness.host.call("session/create", {
      workspace: { workspacePath: harness.home.workspace, workspaceKey: harness.home.workspace },
      parentSessionId: parent, mode: "build", persistence: "immediate",
      creationOperation: { id: "worker:row3222", requestHash: "a".repeat(64), configuration: { mode: "build" } },
    });
    assert.equal(childCreated.error, undefined, JSON.stringify(childCreated.error));
    const child = (childCreated.result as { session: { sessionId: string } }).session.sessionId;
    await harness.host.subscribe(child);
    const payload = { childSessionId: child, assignmentCommandId: "row3222-original-input", parentBranchGeneration: (fence.result as { branchGeneration: number }).branchGeneration };
    const sent = await harness.host.command("sendText", child, { text: "CHILD-ASSIGNMENT" }, { commandId: payload.assignmentCommandId });
    assert.equal(sent.status, "accepted", JSON.stringify(sent));
    await harness.host.waitForAnswer(child, "CHILD-ACTUAL-RESULT", 60_000);
    const delivered = await harness.host.command("deliverWorkerCompletion", parent, payload);
    assert.equal(delivered.status, "accepted", JSON.stringify(delivered));
    assert.equal((delivered.result as { disposition: string }).disposition, "admitted");
    await harness.host.waitForAnswer(parent, "PARENT-ACTUAL-WAKE", 60_000);
    assert.ok(requests.some(text => text.includes("Worker ") && text.includes("CHILD-ACTUAL-RESULT")));
    const count = requests.length;
    const again = await harness.host.command("deliverWorkerCompletion", parent, payload);
    assert.equal((again.result as { disposition: string }).disposition, "already_admitted");
    assert.equal(requests.length, count);
  } finally { await harness.close(); }
});

test("graceful quit of a running ordinary worker resumes its ended interruption and wakes the original parent", { timeout: 120_000 }, async () => {
  let childRequests = 0;
  const model = await startScriptedModel(body => {
    const latest = JSON.stringify((body.messages as Array<{role: string; content: unknown}>).findLast(message => message.role === "user")?.content);
    if (latest.includes("Worker ")) return { text: "RECOVERED-PARENT-WAKE" };
    if (requestText(body).includes("LONG-CHILD-ASSIGNMENT")) {
      childRequests++;
      return childRequests === 1 ? { text: "Still working on the assignment", streamDelaysMs: Array(40).fill(1000) } : { text: "RECOVERED-CHILD-RESULT" };
    }
    return { text: "PARENT-READY" };
  });
  const home = await createAcpHome(model.port);
  const started: Array<{host: FakeHost; agent: Promise<void>}> = [];
  const start = () => {
    const host = new FakeHost();
    const agent = runOrvletProtocolAgent({ cwd: home.workspace, env: home.env, input: host.input, output: host.output, presentationSurface: "orvlet_desktop", version: "test" });
    started.push({ host, agent }); return { host, agent };
  };
  try {
    const first = start();
    const created = await first.host.command("createSession", null, { workspaceId: home.workspace });
    const parent = (created.result as {sessionId: string}).sessionId;
    await first.host.subscribe(parent); await first.host.command("sendText", parent, {text: "Initialize parent"});
    await first.host.waitForAnswer(parent, "PARENT-READY");
    const createdChild = await first.host.call("session/create", { workspace: {workspacePath: home.workspace, workspaceKey: home.workspace}, parentSessionId: parent,
      creationOperation: {id: "worker:restart", requestHash: "b".repeat(64), configuration: {mode: "build"}}, mode: "build" });
    assert.equal(createdChild.error, undefined, JSON.stringify(createdChild.error));
    const child = (createdChild.result as {session: {sessionId: string}}).session.sessionId;
    await first.host.subscribe(child);
    const sent = await first.host.command("sendText", child, {text: "LONG-CHILD-ASSIGNMENT"}, {commandId: "original-restart-assignment"});
    assert.equal(sent.status, "accepted", JSON.stringify(sent));
    await first.host.waitFor(() => childRequests === 1, 20_000, "actual child request");
    first.host.input.end(); await first.agent;
    const second = start(); await second.host.subscribe(parent); await second.host.subscribe(child);
    const payload = {childSessionId: child, assignmentCommandId: "original-restart-assignment", parentBranchGeneration: 0};
    const pending = await second.host.command("deliverWorkerCompletion", parent, payload);
    assert.equal((pending.result as {disposition: string})?.disposition, "pending", JSON.stringify(pending));
    const resumed = await second.host.command("recoverWorkerAssignment", child, {parentSessionId: parent, assignmentCommandId: payload.assignmentCommandId, parentBranchGeneration: 0});
    assert.equal(resumed.status, "accepted", JSON.stringify(resumed));
    await second.host.waitForAnswer(child, "RECOVERED-CHILD-RESULT", 15_000).catch(error => {
      console.error(JSON.stringify({ childRequests, resumed, control: second.host.control(child), rows: second.host.rows(child) })); throw error;
    });
    const delivered = await second.host.command("deliverWorkerCompletion", parent, payload);
    assert.equal((delivered.result as {disposition: string})?.disposition, "admitted", JSON.stringify(delivered));
    await second.host.waitForAnswer(parent, "RECOVERED-PARENT-WAKE", 15_000).catch(error => {
      const db = new DatabaseSync(join(home.home, ".orvlet/sessions.db"), {readOnly: true});
      console.error(JSON.stringify({ delivered, parentControl: second.host.control(parent), parentRows: second.host.rows(parent),
        messages: db.prepare("select session_id,data from message").all(), entries: db.prepare("select session_id,type,data from session_entry where type = 'ai_run'").all() })); db.close(); throw error;
    });
    assert.equal(childRequests, 2, "one original request and one authorized continuation");
  } finally {
    for (const current of started) { if (!current.host.input.writableEnded) current.host.input.end(); await current.agent.catch(() => {}); }
    await model.close(); await home.cleanup();
  }
});
