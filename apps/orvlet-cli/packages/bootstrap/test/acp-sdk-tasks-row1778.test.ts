// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/acp-sdk-tasks-row1778.test.ts
// specs/sdk-host-control.md row 1778: the background-task tree for SDK hosts, against the real
// runtime: a subagent that starts a subagent, a background command, snapshots on every change,
// started/progress/finished events with parent, depth, type, run id and flags, opt-in progress and
// subagent text, and the same tree after the agent process restarts.
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { runOrvletAcpAgent } from "../src/acp/entrypoint.ts";
import { createAcpHome, FakeAcpClient, startFakeModel, type AcpHome, type FakeModel } from "./acp-harness.ts";

let model: FakeModel;
let home: AcpHome;

type Json = Record<string, any>;

before(async () => {
  model = await startFakeModel([], { skipMemoryExtraction: true });
  home = await createAcpHome(model.port, undefined, { modelProperties: { contextWindow: 131_072, promptProfile: "full" } });
});

after(async () => {
  await model.close();
  await home.cleanup();
});

async function startAgent() {
  const client = new FakeAcpClient();
  client.onServerRequest = (request) => {
    const params = request.params as { options: Array<{ optionId: string; kind: string }> };
    return { outcome: { outcome: "selected", optionId: params.options.find((option) => option.kind === "allow_once")!.optionId } };
  };
  const server = runOrvletAcpAgent({ env: home.env, input: client.input, output: client.output, stderr: { write: () => true } as never, version: "test" });
  const init = await client.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
  assert.equal(init.error, undefined);
  return {
    client,
    stop: async () => {
      client.input.end();
      await server;
    },
  };
}

const methodCalls = (client: FakeAcpClient, method: string) => client.notifications.filter((message) => message.method === method).map((message) => message.params as Json);

test("row 1778: a nested subagent tree is sent as snapshots and events, with progress and subagent text when asked", { timeout: 180_000 }, async () => {
  const agent = await startAgent();
  const { client } = agent;
  try {
    const created = await client.call("session/new", {
      cwd: home.workspace,
      mcpServers: [],
      _meta: { orvlet: { taskEvents: { progressIntervalMs: 1000, subagentText: true } } },
    });
    assert.equal(created.error, undefined, JSON.stringify(created.error));
    const sessionId = (created.result as { sessionId: string }).sessionId;
    model.script.push(
      { toolCall: { id: "call_outer", name: "Agent", arguments: { description: "Outer", prompt: "Delegate to the inner agent", subagent_type: "general-purpose" } } },
      { toolCall: { id: "call_inner", name: "Agent", arguments: { description: "Inner", prompt: "Look around", subagent_type: "Explore" } } },
      { text: ["inner ", "is ", "still ", "working ", "and ", "done"], delayMs: 500 },
      { text: ["outer done"] },
      { text: ["all done"] },
    );
    const response = await client.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "Use subagents" }], _meta: { orvlet: {} } });
    assert.equal(response.error, undefined, JSON.stringify(response.error));
    // A task names the turn that started it by the id `_orvlet/session/list_turns` uses (the user message).
    const listed = await client.call("_orvlet/session/list_turns", { sessionId });
    const turnId = (listed.result as { turns: Array<{ turnId: string }> }).turns.at(-1)!.turnId;
    await client.waitFor(() => {
      const snapshots = methodCalls(client, "_orvlet/tasks/snapshot");
      const last = snapshots.at(-1);
      return !!last && last.tasks.length >= 2 && last.tasks.every((task: Json) => task.status === "completed");
    }, 30_000);

    const snapshots = methodCalls(client, "_orvlet/tasks/snapshot");
    assert.ok(snapshots.length >= 2, "a snapshot on every change");
    assert.deepEqual(snapshots.map((snapshot) => snapshot.revision), [...snapshots.map((snapshot) => snapshot.revision)].sort((a, b) => a - b));
    assert.ok(snapshots.some((snapshot) => snapshot.tasks.some((task: Json) => task.status === "running")), "a snapshot while a task ran");
    const tasks = snapshots.at(-1)!.tasks as Json[];
    const outer = tasks.find((task) => task.title === "Outer")!;
    const inner = tasks.find((task) => task.title === "Inner")!;
    assert.ok(outer && inner, JSON.stringify(tasks));
    assert.equal(outer.depth, 1);
    assert.equal(outer.parentTaskId, undefined);
    assert.equal(outer.subagentType, "general-purpose");
    assert.equal(outer.kind, "subagent");
    assert.equal(outer.background, false);
    assert.equal(outer.housekeeping, false);
    assert.equal(outer.runId, turnId, "the task names the run (turn) that started it");
    assert.equal(inner.depth, 2);
    assert.equal(inner.parentTaskId, outer.taskId, "the nested agent has its parent's id");
    assert.equal(inner.subagentType, "Explore");
    assert.equal(typeof inner.childSessionId, "string");

    const events = methodCalls(client, "_orvlet/tasks/event");
    for (const title of ["Outer", "Inner"]) {
      assert.ok(events.some((event) => event.event === "started" && event.task.title === title), `${title} started`);
      assert.ok(events.some((event) => event.event === "finished" && event.task.title === title && event.task.status === "completed"), `${title} finished`);
    }
    assert.ok(events.some((event) => event.event === "progress" && typeof event.summary === "string" && event.summary.length > 0), "a progress summary");
    const text = methodCalls(client, "_orvlet/tasks/text").filter((chunk) => chunk.taskId === inner.taskId).map((chunk) => chunk.text).join("");
    assert.match(text, /inner is still working/u, "the subagent's text was streamed");

    // The same tree can be asked for.
    const asked = await client.call("_orvlet/session/tasks", { sessionId });
    assert.equal(asked.error, undefined, JSON.stringify(asked.error));
    const tree = (asked.result as { tasks: Json[] }).tasks;
    assert.deepEqual(tree.map((task) => [task.title, task.depth, task.parentTaskId]).sort(), [["Inner", 2, outer.taskId], ["Outer", 1, undefined]].sort());
    await client.call("session/close", { sessionId });

    // After the agent process restarts the tree is rebuilt from the stored transcripts: same nesting.
    await agent.stop();
    const second = await startAgent();
    try {
      const resumed = await second.client.call("session/resume", { sessionId, cwd: home.workspace, mcpServers: [] });
      assert.equal(resumed.error, undefined, JSON.stringify(resumed.error));
      const again = await second.client.call("_orvlet/session/tasks", { sessionId });
      assert.equal(again.error, undefined, JSON.stringify(again.error));
      const rebuilt = (again.result as { tasks: Json[] }).tasks;
      const innerAgain = rebuilt.find((task) => task.title === "Inner")!;
      const outerAgain = rebuilt.find((task) => task.title === "Outer")!;
      assert.equal(innerAgain.depth, 2);
      assert.equal(innerAgain.parentTaskId, outerAgain.taskId);
      assert.equal(innerAgain.subagentType, "Explore");
      assert.equal(outerAgain.runId, turnId);
      assert.ok(rebuilt.every((task) => task.status !== "running"));
    } finally {
      await second.stop();
    }
  } finally {
    // The first agent may already be stopped.
    await agent.stop().catch(() => undefined);
  }
});

test("row 1778: a resumed subagent keeps its task id and place in the tree and starts again", { timeout: 180_000 }, async () => {
  const agent = await startAgent();
  const { client } = agent;
  try {
    const created = await client.call("session/new", { cwd: home.workspace, mcpServers: [], _meta: { orvlet: { taskEvents: true } } });
    const sessionId = (created.result as { sessionId: string }).sessionId;
    model.script.length = 0;
    model.script.push(
      { toolCall: { id: "call_first", name: "Agent", arguments: { description: "Researcher", prompt: "Look around", subagent_type: "Explore" } } },
      { text: ["first findings"] },
      { text: ["parent saw the findings"] },
    );
    const first = await client.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "Delegate" }], _meta: { orvlet: {} } });
    assert.equal(first.error, undefined, JSON.stringify(first.error));
    await client.waitFor(() => methodCalls(client, "_orvlet/tasks/snapshot").at(-1)?.tasks.every((task: Json) => task.status === "completed"), 30_000);
    const before = (methodCalls(client, "_orvlet/tasks/snapshot").at(-1)!.tasks as Json[]).find((task) => task.title === "Researcher")!;
    assert.ok(before, "the subagent is in the tree");
    const startedBefore = methodCalls(client, "_orvlet/tasks/event").filter((event) => event.event === "started" && event.task.taskId === before.taskId).length;

    // The parent resumes the finished subagent by its id.
    model.script.length = 0;
    model.script.push(
      { toolCall: { id: "call_resume", name: "SendMessage", arguments: { to: before.taskId, summary: "Ask for more detail", message: "Please add more detail." } } },
      { text: ["resumed findings"] },
      { text: ["parent saw the resumed findings"] },
    );
    const second = await client.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "Ask the researcher again" }], _meta: { orvlet: {} } });
    assert.equal(second.error, undefined, JSON.stringify(second.error));
    await client.waitFor(
      () =>
        methodCalls(client, "_orvlet/tasks/event").filter((event) => event.event === "started" && event.task.taskId === before.taskId).length > startedBefore &&
        methodCalls(client, "_orvlet/tasks/snapshot").at(-1)?.tasks.every((task: Json) => task.status === "completed"),
      40_000,
    );
    const after = methodCalls(client, "_orvlet/tasks/snapshot").at(-1)!.tasks as Json[];
    assert.equal(after.filter((task) => task.title === "Researcher").length, 1, "one node for the resumed subagent");
    const resumed = after.find((task) => task.title === "Researcher")!;
    assert.equal(resumed.taskId, before.taskId);
    assert.equal(resumed.depth, 1);
    assert.equal(resumed.subagentType, "Explore");
    assert.equal(resumed.childSessionId, before.childSessionId);
    const finishedCount = methodCalls(client, "_orvlet/tasks/event").filter((event) => event.event === "finished" && event.task.taskId === before.taskId).length;
    assert.ok(finishedCount >= 2, "it finished before and after the resume");
    await client.call("session/close", { sessionId });
  } finally {
    await agent.stop();
  }
});

test("row 1778: a background command appears as a background task, and nothing is sent when not asked for", { timeout: 120_000 }, async () => {
  const agent = await startAgent();
  const { client } = agent;
  try {
    const quiet = await client.call("session/new", { cwd: home.workspace, mcpServers: [] });
    const quietId = (quiet.result as { sessionId: string }).sessionId;
    model.script.push({ text: ["Quiet."] });
    await client.call("session/prompt", { sessionId: quietId, prompt: [{ type: "text", text: "hi" }] });
    assert.equal(methodCalls(client, "_orvlet/tasks/snapshot").length, 0, "no task events unless the host asked");

    const created = await client.call("session/new", { cwd: home.workspace, mcpServers: [], _meta: { orvlet: { taskEvents: true } } });
    const sessionId = (created.result as { sessionId: string }).sessionId;
    model.script.push(
      { toolCall: { id: "call_bg", name: "Bash", arguments: { command: "sleep 3", description: "Wait a little", run_in_background: true } } },
      { text: ["Started it."] },
    );
    const response = await client.call("session/prompt", { sessionId, prompt: [{ type: "text", text: "Run something in the background" }], _meta: { orvlet: {} } });
    assert.equal(response.error, undefined, JSON.stringify(response.error));
    await client.waitFor(() => methodCalls(client, "_orvlet/tasks/snapshot").some((snapshot) => snapshot.sessionId === sessionId && snapshot.tasks.some((task: Json) => task.kind === "bash")), 30_000);
    const task = methodCalls(client, "_orvlet/tasks/snapshot").filter((snapshot) => snapshot.sessionId === sessionId).at(-1)!.tasks.find((entry: Json) => entry.kind === "bash");
    assert.equal(task.background, true);
    assert.equal(task.housekeeping, false);
    assert.equal(task.depth, 1);
    assert.equal(task.parentTaskId, undefined);
    assert.equal(task.title, "Wait a little");
    await client.call("session/close", { sessionId });
  } finally {
    await agent.stop();
  }
});

test("row 1778: invalid task event options are refused", { timeout: 60_000 }, async () => {
  const agent = await startAgent();
  try {
    for (const taskEvents of [{ progressIntervalMs: 5 }, { surprise: true }, { subagentText: "yes" }]) {
      const response = await agent.client.call("session/new", { cwd: home.workspace, mcpServers: [], _meta: { orvlet: { taskEvents } } });
      assert.equal((response.error as Json).code, -32602, JSON.stringify(taskEvents));
    }
  } finally {
    await agent.stop();
  }
});
