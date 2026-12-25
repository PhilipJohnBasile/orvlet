// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-background-tasks-pane.row1581.test.ts
// Background tasks pane sources (specs/background-tasks.md) through the real agent over stdio, as
// the desktop reads them: a shell command started in the background, a Monitor watching it (its
// own task of kind "monitor", finished when the command is stopped) and a background agent whose
// own session reports the model and tokens the pane shows. The model is a scripted
// OpenAI-compatible server on 127.0.0.1; nothing else is contacted.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { PassThrough } from "node:stream";
import test, { after, before } from "node:test";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.ts";
import { createAcpHome, type AcpHome } from "./acp-harness.ts";

type Reply = { text: string } | { toolCall: { name: string; arguments: Record<string, unknown> } };
type Responder = (body: Record<string, unknown>) => Promise<Reply>;

interface FakeModel {
  port: number;
  respond: Responder;
  close(): Promise<void>;
}

async function startModel(): Promise<FakeModel> {
  const state: FakeModel = { port: 0, respond: async () => ({ text: "Done." }), close: async () => undefined };
  const base = { id: "fixture", created: 1, model: "fixture-model", object: "chat.completion.chunk" };
  const server: Server = createServer((request, response) => void handle(request, response).catch(() => response.destroy()));
  async function handle(request: IncomingMessage, response: ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
    const offersTools = Array.isArray(body.tools) && body.tools.length > 0;
    if (!body.stream || !offersTools) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "Fixture title" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
      return;
    }
    const reply = await state.respond(body);
    response.writeHead(200, { "content-type": "text/event-stream" });
    const send = (delta: Record<string, unknown>, finish: string | null = null) =>
      response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    if ("text" in reply) {
      send({ role: "assistant", content: reply.text });
      send({}, "stop");
    } else {
      send({ role: "assistant", tool_calls: [{ index: 0, id: `call_${randomUUID().slice(0, 8)}`, type: "function", function: { name: reply.toolCall.name, arguments: JSON.stringify(reply.toolCall.arguments) } }] });
      send({}, "tool_calls");
    }
    response.write(`data: ${JSON.stringify({ ...base, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`);
    response.end("data: [DONE]\n\n");
  }
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  state.port = (server.address() as { port: number }).port;
  state.close = async () => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  };
  return state;
}

type Message = Record<string, unknown> & { id?: number | string; method?: string };

class FakeHost {
  readonly input = new PassThrough();
  readonly output = new PassThrough();
  readonly frames: Array<Record<string, unknown>> = [];
  readonly clientId = randomUUID();
  private buffer = "";
  private nextId = 1;
  private readonly waiting = new Map<number | string, (message: Message) => void>();
  constructor() {
    this.output.on("data", (chunk: Buffer) => {
      this.buffer += chunk.toString("utf8");
      let index: number;
      while ((index = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, index);
        this.buffer = this.buffer.slice(index + 1);
        if (line.trim()) this.receive(JSON.parse(line) as Message);
      }
    });
  }
  private receive(message: Message): void {
    if (message.method === "v4/conversation/frame") {
      this.frames.push(message.params as Record<string, unknown>);
      return;
    }
    if (typeof message.method === "string" && message.id !== undefined) {
      // Confirming a workflow approves running its script: the Host answers the permission request.
      const result =
        message.method === "session/requestRuntimePreferences"
          ? { nativeSearchEnhancementsEnabled: false }
          : message.method === "interaction/requestPermission"
            ? { decision: "allow" }
            : {};
      this.input.write(`${JSON.stringify({ id: message.id, result })}\n`);
      return;
    }
    if (typeof message.method === "string" || message.id === undefined || message.id === null) return;
    this.waiting.get(message.id)?.(message);
    this.waiting.delete(message.id);
  }
  call(method: string, params?: unknown, timeoutMs = 20_000): Promise<Message> {
    const id = this.nextId++;
    const response = new Promise<Message>((done, fail) => {
      const timer = setTimeout(() => fail(new Error(`${method} timed out`)), timeoutMs);
      this.waiting.set(id, (message) => {
        clearTimeout(timer);
        done(message);
      });
    });
    this.input.write(`${JSON.stringify({ id, method, ...(params === undefined ? {} : { params }) })}\n`);
    return response;
  }
  async command(type: string, sessionId: string | null, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const response = await this.call("v4/command", { commandId: randomUUID(), clientId: this.clientId, sessionId, type, payload, issuedAt: Date.now() });
    assert.equal(response.error, undefined, JSON.stringify(response.error));
    return response.result as Record<string, unknown>;
  }
  state<T>(sessionId: string, key: string): T | undefined {
    let value: unknown;
    for (const wire of this.frames) {
      if (wire.topic !== `conversation/${sessionId}`) continue;
      const payload = (wire as { frame?: { payload?: Record<string, unknown> } }).frame?.payload;
      if (!payload) continue;
      const snapshot = payload.snapshot as Record<string, unknown> | undefined;
      if (payload.kind === "snapshot" && snapshot && key in snapshot) value = snapshot[key];
      for (const delta of (payload.deltas ?? []) as Array<Record<string, unknown>>) {
        const patch = (delta as { patch?: Record<string, unknown> }).patch;
        if (delta.op === "state.updated" && patch && key in patch) {
          value = key === "control" ? { ...(value as object), ...(patch[key] as object) } : patch[key];
        }
      }
    }
    return value as T | undefined;
  }
  async waitFor(predicate: () => boolean, timeoutMs: number, what: string): Promise<void> {
    const started = Date.now();
    while (!predicate()) {
      if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for ${what}`);
      await new Promise((done) => setTimeout(done, 25));
    }
  }
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

const CHILD_MARKER = "CHILD-TASK-7b19";
const PARENT_MARKER = "Start the background work";

let model: FakeModel;
let home: AcpHome;

before(async () => {
  model = await startModel();
  home = await createAcpHome(model.port, undefined, { modelProperties: { contextWindow: 200_000, promptProfile: "full" } });
  await writeFile(`${home.workspace}/package.json`, '{"scripts":{"test":"node --test"}}');
});

after(async () => {
  await model.close();
  await home.cleanup();
});

type BackgroundWork = {
  workId: string;
  kind: string;
  title: string;
  status: string;
  startedAt: number;
  endedAt?: number;
  childSessionId?: string;
  cancellable?: boolean;
  totalTokens?: number;
};

test("a command, its monitor and an agent are listed with kind, state, time, tokens and model", { timeout: 150_000 }, async () => {
  const host = new FakeHost();
  let sessionId = "";
  const works = () => (sessionId ? (host.state<BackgroundWork[]>(sessionId, "backgroundWorks") ?? []) : []);
  let parentRequests = 0;
  model.respond = async (body) => {
    const sent = JSON.stringify(body.messages ?? []);
    if (sent.includes(CHILD_MARKER) && !sent.includes(PARENT_MARKER)) return { text: "Child finished." };
    parentRequests += 1;
    if (parentRequests === 1) {
      return { toolCall: { name: "Bash", arguments: { command: "echo started; sleep 120", run_in_background: true, description: "Long sleeper" } } };
    }
    if (parentRequests === 2) {
      await host.waitFor(() => works().some((work) => work.kind === "bash" && work.status === "running"), 20_000, "the background command");
      const command = works().find((work) => work.kind === "bash")!;
      return { toolCall: { name: "Monitor", arguments: { task_id: command.workId, filter: "never-matches" } } };
    }
    if (parentRequests === 3) {
      return {
        toolCall: {
          name: "Agent",
          arguments: { description: "Helper task", prompt: `${CHILD_MARKER}: report done.`, subagent_type: "general-purpose", run_in_background: true },
        },
      };
    }
    return { text: "Parent noted." };
  };

  const agent = runOrvletProtocolAgent({ cwd: home.workspace, env: home.env, input: host.input, output: host.output, presentationSurface: "desktop", version: "test" });
  try {
    const created = await host.command("createSession", null, { workspaceId: home.workspace, config: { mode: "yolo" } });
    sessionId = (created.result as { sessionId: string }).sessionId;
    const subscribed = await host.call("v4/conversation/subscribe", { topic: `conversation/${sessionId}`, connectionId: `c-${randomUUID()}`, clientMode: "desktop-continuous" });
    assert.equal(subscribed.error, undefined, JSON.stringify(subscribed.error));

    await host.command("sendText", sessionId, { text: PARENT_MARKER });
    await host.waitFor(() => works().some((work) => work.kind === "monitor" && work.status === "running"), 60_000, "the monitor task");
    const command = works().find((work) => work.kind === "bash")!;
    const monitor = works().find((work) => work.kind === "monitor")!;
    assert.equal(command.status, "running");
    assert.match(monitor.title, /^Monitor /u);
    assert.equal(monitor.cancellable, false, "a monitor has no stop of its own");
    assert.equal(typeof command.startedAt, "number");

    // The background agent reports through its own session: model and cumulative tokens.
    await host.waitFor(() => works().some((work) => work.kind === "subagent" && work.childSessionId), 60_000, "the background agent");
    const childSessionId = works().find((work) => work.kind === "subagent")!.childSessionId!;
    const childTopic = `conversation/${childSessionId}`;
    const childSub = await host.call("v4/conversation/subscribe", { topic: childTopic, connectionId: `c-${randomUUID()}`, clientMode: "desktop-continuous" });
    assert.equal(childSub.error, undefined, JSON.stringify(childSub.error));
    // Once the agent finishes, its summary carries what it spent (the pane's token figure).
    const spent = () => {
      let tokens: number | undefined;
      for (const wire of host.frames) {
        if (wire.topic !== `conversation/${sessionId}`) continue;
        const payload = (wire as { frame?: { payload?: Record<string, unknown> } }).frame?.payload;
        const lists: unknown[] = [];
        const snapshot = payload?.snapshot as { backgroundWorks?: unknown } | undefined;
        if (snapshot?.backgroundWorks) lists.push(snapshot.backgroundWorks);
        for (const delta of (payload?.deltas ?? []) as Array<{ patch?: { backgroundWorks?: unknown } }>) {
          if (delta.patch?.backgroundWorks) lists.push(delta.patch.backgroundWorks);
        }
        for (const list of lists) {
          for (const work of list as BackgroundWork[]) {
            if (work.kind === "subagent" && typeof work.totalTokens === "number") tokens = work.totalTokens;
          }
        }
      }
      return tokens;
    };
    await host.waitFor(() => (spent() ?? 0) > 0, 60_000, "the finished agent's token total");
    const config = host.state<{ model?: string }>(childSessionId, "config");
    assert.ok(config?.model && config.model.length > 0, "the agent's session names its model");

    // Stopping the command through the pane's command ends the monitor and keeps both listed.
    const stop = await host.command("cancelBackgroundWork", sessionId, { workId: command.workId });
    assert.equal(stop.status, "accepted", JSON.stringify(stop));
    await host.waitFor(() => works().find((work) => work.kind === "monitor")?.status !== "running", 30_000, "the monitor to finish");
    const finishedMonitor = works().find((work) => work.kind === "monitor")!;
    assert.notEqual(finishedMonitor.status, "running");
    assert.equal(typeof finishedMonitor.endedAt, "number");
    assert.ok(finishedMonitor.endedAt! >= finishedMonitor.startedAt);
    assert.notEqual(works().find((work) => work.kind === "bash")?.status, "running");
  } finally {
    host.input.end();
    await agent.catch(() => undefined);
  }
});

const WORKFLOW_MARKER = "WORKFLOW-ASK-5f2a";

type WorkflowNode = {
  siteId: string;
  ordinal: number;
  phase: string;
  outcome?: string;
  startedAt?: number;
  endedAt?: number;
  tokens?: number;
};
type WorkflowRun = {
  runId: string;
  status: string;
  usage: { spentTokens: number; nodesUsed: number };
  nodes: WorkflowNode[];
  phases?: Array<{ name: string; rounds: number }>;
  phaseNames?: string[];
};

test("a workflow run reports phases and per-agent time and tokens that add up to the run", { timeout: 150_000 }, async () => {
  const host = new FakeHost();
  let sessionId = "";
  let parentRequests = 0;
  model.respond = async (body) => {
    const sent = JSON.stringify(body.messages ?? []);
    if (sent.includes(WORKFLOW_MARKER) && !sent.includes("Run the review flow")) {
      return { text: "Reviewed: all good." };
    }
    parentRequests += 1;
    if (parentRequests === 1) {
      return {
        toolCall: {
          name: "CreateWorkflow",
          arguments: {
            name: "Review flow",
            script: [
              'phase("Plan");',
              `const answer = await agent("reader", { system: "You review." }).ask("${WORKFLOW_MARKER}: review the change.");`,
              'phase("Wrap up");',
              "return answer;",
            ].join("\n"),
          },
        },
      };
    }
    return { text: "Workflow noted." };
  };
  const agent = runOrvletProtocolAgent({ cwd: home.workspace, env: home.env, input: host.input, output: host.output, presentationSurface: "desktop", version: "test" });
  try {
    // The Host's gate (specs/dynamic-workflows.md, "Availability"): the workflow tools exist for
    // sessions created after the Host reports the feature on.
    const policy = await host.call("workspace/updateDynamicWorkflowPolicy", { workspace: { workspacePath: home.workspace, workspaceKey: home.workspace }, enabled: true });
    assert.equal(policy.error, undefined, JSON.stringify(policy.error));
    const created = await host.command("createSession", null, { workspaceId: home.workspace, config: { mode: "yolo" } });
    sessionId = (created.result as { sessionId: string }).sessionId;
    const subscribed = await host.call("v4/conversation/subscribe", { topic: `conversation/${sessionId}`, connectionId: `c-${randomUUID()}`, clientMode: "desktop-continuous" });
    assert.equal(subscribed.error, undefined, JSON.stringify(subscribed.error));
    await host.command("sendText", sessionId, { text: "Run the review flow" });
    const runs = () => host.state<{ runs?: WorkflowRun[] }>(sessionId, "workflowRuns")?.runs ?? [];
    await host.waitFor(() => runs().some((run) => run.status === "completed"), 60_000, "the workflow run to complete");
    const run = runs().find((candidate) => candidate.status === "completed")!;
    assert.deepEqual(
      (run.phases ?? []).map((phase) => phase.name),
      ["Plan", "Wrap up"],
    );
    assert.ok((run.usage.spentTokens ?? 0) > 0, "the run spent tokens");
    const agents = run.nodes.filter((node) => node.phase === "settled");
    assert.equal(agents.length, 1);
    const [node] = agents;
    assert.equal(node!.outcome, "ok");
    assert.equal(typeof node!.startedAt, "number");
    assert.equal(typeof node!.endedAt, "number");
    assert.ok(node!.endedAt! >= node!.startedAt!);
    assert.ok((node!.tokens ?? 0) > 0, "the agent's tokens are attributed to it");
    assert.equal(
      run.nodes.reduce((sum, candidate) => sum + (candidate.tokens ?? 0), 0),
      run.usage.spentTokens,
      "per-agent tokens add up to the run total",
    );
  } finally {
    host.input.end();
    await agent.catch(() => undefined);
  }
});

const RUNNING_CHILD_MARKER = "CHILD-RUNNING-3c71";

test("a running background agent's own session reports its tokens before it finishes", { timeout: 150_000 }, async () => {
  const host = new FakeHost();
  let sessionId = "";
  const works = () => (sessionId ? (host.state<BackgroundWork[]>(sessionId, "backgroundWorks") ?? []) : []);
  const release = deferred();
  let parentRequests = 0;
  let childRequests = 0;
  model.respond = async (body) => {
    const sent = JSON.stringify(body.messages ?? []);
    if (sent.includes(RUNNING_CHILD_MARKER) && !sent.includes("Start the running agent")) {
      childRequests += 1;
      // First request: a tool step, so one model request completes while the agent keeps running.
      if (childRequests === 1) return { toolCall: { name: "Read", arguments: { file_path: `${home.workspace}/package.json` } } };
      // Second request: held until the test has read the running agent's tokens.
      await release.promise;
      return { text: "Running child finished." };
    }
    parentRequests += 1;
    if (parentRequests === 1) {
      return {
        toolCall: {
          name: "Agent",
          arguments: { description: "Long helper", prompt: `${RUNNING_CHILD_MARKER}: read package.json.`, subagent_type: "general-purpose", run_in_background: true },
        },
      };
    }
    return { text: "Parent noted." };
  };
  const agent = runOrvletProtocolAgent({ cwd: home.workspace, env: home.env, input: host.input, output: host.output, presentationSurface: "desktop", version: "test" });
  try {
    const created = await host.command("createSession", null, { workspaceId: home.workspace, config: { mode: "yolo" } });
    sessionId = (created.result as { sessionId: string }).sessionId;
    const subscribed = await host.call("v4/conversation/subscribe", { topic: `conversation/${sessionId}`, connectionId: `c-${randomUUID()}`, clientMode: "desktop-continuous" });
    assert.equal(subscribed.error, undefined, JSON.stringify(subscribed.error));
    await host.command("sendText", sessionId, { text: "Start the running agent" });
    await host.waitFor(() => works().some((work) => work.kind === "subagent" && work.childSessionId), 60_000, "the background agent");
    const childSessionId = works().find((work) => work.kind === "subagent")!.childSessionId!;
    const childSub = await host.call("v4/conversation/subscribe", { topic: `conversation/${childSessionId}`, connectionId: `c-${randomUUID()}`, clientMode: "desktop-continuous" });
    assert.equal(childSub.error, undefined, JSON.stringify(childSub.error));
    type Usage = { cumulative: { inputTokens: number; outputTokens: number } };
    const childTokens = () => {
      const usage = host.state<Usage>(childSessionId, "usage");
      return usage ? usage.cumulative.inputTokens + usage.cumulative.outputTokens : 0;
    };
    await host.waitFor(() => childRequests >= 2 && childTokens() > 0, 60_000, "the running agent's own session to report tokens");
    // Still running: the token figure comes from the agent's session, not from its finished summary.
    const work = works().find((candidate) => candidate.kind === "subagent")!;
    assert.equal(work.status, "running");
    assert.equal(work.totalTokens, undefined);
    assert.equal(childTokens(), 15, "one completed model request of 10 input and 5 output tokens");
    // The parent's own usage is not inflated by the agent's requests.
    await host.waitFor(() => parentRequests >= 2, 30_000, "the parent's closing request");
    await host.waitFor(() => {
      const parentUsage = host.state<Usage>(sessionId, "usage");
      return (parentUsage?.cumulative.inputTokens ?? 0) + (parentUsage?.cumulative.outputTokens ?? 0) >= 15 * parentRequests;
    }, 30_000, "the parent's own usage");
    const parentUsage = host.state<Usage>(sessionId, "usage")!;
    assert.equal(parentUsage.cumulative.inputTokens + parentUsage.cumulative.outputTokens, 15 * parentRequests, "the parent counts only its own requests");
    release.resolve();
    await host.waitFor(() => works().find((candidate) => candidate.kind === "subagent")?.status !== "running", 60_000, "the agent to finish");
    assert.ok(childTokens() >= 30, "the second request adds to the agent's total");
  } finally {
    release.resolve();
    host.input.end();
    await agent.catch(() => undefined);
  }
});
