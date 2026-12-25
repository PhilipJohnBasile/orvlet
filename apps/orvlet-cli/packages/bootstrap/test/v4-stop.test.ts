// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-stop.test.ts
// End-to-end tests for Stop (specs/stop.md): a fake desktop Host drives the real Orvlet protocol
// agent over in-memory NDJSON against a scripted OpenAI-compatible model server in an isolated home.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { PassThrough } from "node:stream";
import test, { after, before } from "node:test";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.ts";
import { createAcpHome, type AcpHome } from "./acp-harness.ts";

type Step =
  | { kind: "hang" }
  | { kind: "headersOnly" }
  | { kind: "slow" }
  | { kind: "text"; text: string }
  | { kind: "toolCall"; id: string; name: string; arguments: Record<string, unknown> };

interface Model {
  port: number;
  script: Step[];
  turnRequests: number;
  sideRequests: number;
  sideStep: Step;
  openSockets: Set<import("node:net").Socket>;
  close(): Promise<void>;
}

async function startModel(): Promise<Model> {
  const openSockets = new Set<import("node:net").Socket>();
  const model: Model = {
    port: 0,
    script: [],
    turnRequests: 0,
    sideRequests: 0,
    sideStep: { kind: "text", text: "Fixture title" },
    openSockets,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
  const base = { id: "fixture", created: 1, model: "fixture-model", object: "chat.completion.chunk" };
  const server: Server = createServer((request, response) => {
    void handle(request, response).catch(() => response.destroy());
  });
  server.on("connection", (socket) => {
    openSockets.add(socket);
    socket.once("close", () => openSockets.delete(socket));
  });
  async function handle(request: IncomingMessage, response: ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    const offersTools = Array.isArray(body.tools) && body.tools.length > 0;
    let step: Step;
    if (offersTools) {
      model.turnRequests += 1;
      step = model.script.shift() ?? { kind: "text", text: "Done." };
    } else {
      model.sideRequests += 1;
      step = model.sideStep;
    }
    const send = (delta: Record<string, unknown>, finish: string | null = null) =>
      response.write(
        `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`,
      );
    const closed = new Promise<void>((done) => request.socket.once("close", () => done()));
    if (step.kind === "hang") {
      // A local server with one busy slot: the request is accepted and nothing is ever sent.
      await closed;
      return;
    }
    if (!body.stream) {
      response.writeHead(200, { "content-type": "application/json" });
      const text = step.kind === "text" ? step.text : "Fixture";
      response.end(
        JSON.stringify({
          ...base,
          object: "chat.completion",
          choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.flushHeaders();
    if (step.kind === "headersOnly") {
      await closed;
      return;
    }
    if (step.kind === "slow") {
      let open = true;
      void closed.then(() => (open = false));
      for (let index = 0; open && index < 10_000; index += 1) {
        send({ content: `token${index} ` });
        await new Promise((done) => setTimeout(done, 250));
      }
      return;
    }
    if (step.kind === "text") {
      send({ role: "assistant", content: step.text });
      send({}, "stop");
    } else {
      send({
        role: "assistant",
        tool_calls: [
          {
            index: 0,
            id: step.id,
            type: "function",
            function: { name: step.name, arguments: JSON.stringify(step.arguments) },
          },
        ],
      });
      send({}, "tool_calls");
    }
    response.write(
      `data: ${JSON.stringify({ ...base, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`,
    );
    response.end("data: [DONE]\n\n");
  }
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  model.port = address.port;
  return model;
}

type Message = Record<string, unknown> & { id?: number | string; method?: string };

/** The desktop Local Host side of the stdio connection. */
class FakeHost {
  readonly input = new PassThrough();
  readonly output = new PassThrough();
  readonly frames: Array<Record<string, unknown>> = [];
  readonly serverRequests: Message[] = [];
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
      this.serverRequests.push(message);
      // The user never answers an approval: it stays pending until Stop.
      if (message.method === "interaction/requestPermission") return;
      const result =
        message.method === "session/requestRuntimePreferences"
          ? { nativeSearchEnhancementsEnabled: false }
          : {};
      this.input.write(`${JSON.stringify({ id: message.id, result })}\n`);
      return;
    }
    if (typeof message.method === "string") return;
    if (message.id === undefined || message.id === null) return;
    this.waiting.get(message.id)?.(message);
    this.waiting.delete(message.id);
  }

  /** Sends a request; a response that takes longer than `timeoutMs` fails the call. */
  call(method: string, params?: unknown, timeoutMs = 60_000): Promise<Message> {
    const id = this.nextId++;
    const response = new Promise<Message>((done, fail) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        fail(new Error(`${method} got no response within ${timeoutMs}ms`));
      }, timeoutMs);
      this.waiting.set(id, (message) => {
        clearTimeout(timer);
        done(message);
      });
    });
    this.input.write(`${JSON.stringify({ id, method, ...(params === undefined ? {} : { params }) })}\n`);
    return response;
  }

  async command(
    type: string,
    sessionId: string | null,
    payload: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const response = await this.call("v4/command", {
      commandId: randomUUID(),
      clientId: this.clientId,
      sessionId,
      type,
      payload,
      issuedAt: Date.now(),
    });
    assert.equal(response.error, undefined, JSON.stringify(response.error));
    return response.result as Record<string, unknown>;
  }

  /** Latest control state of a conversation, folded from snapshot and delta frames. */
  control(sessionId: string): Record<string, unknown> | undefined {
    let control: Record<string, unknown> | undefined;
    for (const wire of this.frames) {
      if (wire.topic !== `conversation/${sessionId}`) continue;
      const payload = (wire as { frame?: { payload?: Record<string, unknown> } }).frame?.payload;
      if (!payload) continue;
      const snapshot = payload.snapshot as { control?: Record<string, unknown> } | undefined;
      if (payload.kind === "snapshot" && snapshot?.control) control = { ...snapshot.control };
      const deltas = (payload.deltas ?? []) as Array<Record<string, unknown>>;
      for (const delta of deltas) {
        const patch = (delta as { patch?: { control?: Record<string, unknown> } }).patch;
        if (delta.op === "state.updated" && patch?.control) {
          control = { ...control, ...patch.control };
        }
      }
    }
    return control;
  }

  async waitFor(predicate: () => boolean, timeoutMs: number, what: string): Promise<void> {
    const started = Date.now();
    while (!predicate()) {
      if (Date.now() - started > timeoutMs) {
        if (process.env.V4_STOP_DEBUG) {
          console.error("DEBUG", what, JSON.stringify(this.serverRequests.map((m) => m.method)));
          console.error("DEBUG frames", JSON.stringify(this.frames.slice(-6)).slice(0, 5000));
        }
        throw new Error(`Timed out waiting for ${what}`);
      }
      await new Promise((done) => setTimeout(done, 20));
    }
  }
}

const STOP_BUDGET_MS = 2_000;

let model: Model;
let home: AcpHome;
let host: FakeHost;
let agent: Promise<void>;

before(async () => {
  model = await startModel();
  home = await createAcpHome(model.port);
  host = new FakeHost();
  agent = runOrvletProtocolAgent({
    cwd: home.workspace,
    env: home.env,
    input: host.input,
    output: host.output,
    presentationSurface: "desktop",
    version: "test",
  });
});

after(async () => {
  host.input.end();
  await agent.catch(() => undefined);
  await model.close();
  await home.cleanup();
});

async function startRunningSession(text: string, mode = "yolo"): Promise<string> {
  const ack = await host.command("createSession", null, {
    workspaceId: home.workspace,
    config: { mode },
  });
  assert.equal(ack.status, "accepted", JSON.stringify(ack));
  const sessionId = (ack.result as { sessionId: string }).sessionId;
  const subscribed = await host.call("v4/conversation/subscribe", {
    topic: `conversation/${sessionId}`,
    connectionId: "test-connection",
    clientMode: "desktop-continuous",
  });
  assert.equal(subscribed.error, undefined, JSON.stringify(subscribed.error));
  const sent = await host.command("sendText", sessionId, { text });
  assert.equal(sent.status, "accepted", JSON.stringify(sent));
  return sessionId;
}

function activeExecutionId(sessionId: string): string | undefined {
  const works = (host.control(sessionId)?.activeWorks ?? []) as Array<{
    foregroundExecutionId?: string;
  }>;
  return works.find((work) => work.foregroundExecutionId)?.foregroundExecutionId;
}

async function stopAndMeasure(sessionId: string): Promise<number> {
  await host.waitFor(() => host.control(sessionId)?.canStop === true, 20_000, "a stoppable run");
  const expected = activeExecutionId(sessionId);
  if (process.env.V4_STOP_DEBUG) console.error("DEBUG Stop control", JSON.stringify(host.control(sessionId)));
  const stoppedAt = Date.now();
  const ack = await host.command(
    "stop",
    sessionId,
    expected ? { expectedForegroundExecutionId: expected } : {},
  );
  assert.ok(ack.status === "accepted", `stop ack ${JSON.stringify(ack)}`);
  await host.waitFor(
    () => host.control(sessionId)?.phase !== "running" && host.control(sessionId)?.canStop !== true,
    10_000,
    "the run to end after Stop",
  );
  const elapsed = Date.now() - stoppedAt;
  if (process.env.V4_STOP_DEBUG) console.error(`DEBUG stop-to-idle ${elapsed}ms`);
  return elapsed;
}

test("Stop ends a run whose model server accepted the request and never answers", { timeout: 60_000 }, async () => {
  model.script.push({ kind: "hang" });
  const before = model.turnRequests;
  const sessionId = await startRunningSession("Say hello");
  await host.waitFor(() => model.turnRequests > before, 20_000, "the model request");
  const elapsed = await stopAndMeasure(sessionId);
  assert.ok(elapsed < STOP_BUDGET_MS, `run ended ${elapsed}ms after Stop`);
});

test("Stop ends a run whose model server sent headers and then nothing", { timeout: 60_000 }, async () => {
  model.script.push({ kind: "headersOnly" });
  const before = model.turnRequests;
  const sessionId = await startRunningSession("Say hello");
  await host.waitFor(() => model.turnRequests > before, 20_000, "the model request");
  const elapsed = await stopAndMeasure(sessionId);
  assert.ok(elapsed < STOP_BUDGET_MS, `run ended ${elapsed}ms after Stop`);
});

test("Stop ends a run while the model streams very slowly", { timeout: 60_000 }, async () => {
  model.script.push({ kind: "slow" });
  const before = model.turnRequests;
  const sessionId = await startRunningSession("Write a long story");
  await host.waitFor(() => model.turnRequests > before, 20_000, "the model request");
  await new Promise((done) => setTimeout(done, 1_000));
  const elapsed = await stopAndMeasure(sessionId);
  assert.ok(elapsed < STOP_BUDGET_MS, `run ended ${elapsed}ms after Stop`);
});

async function processesMatching(pattern: string): Promise<string[]> {
  const { execFile } = await import("node:child_process");
  return await new Promise((resolve) =>
    execFile("ps", ["-A", "-o", "pid=,command="], (_error, stdout) =>
      resolve(
        String(stdout)
          .split("\n")
          .filter((line) => line.includes(pattern) && !line.includes("ps -A")),
      ),
    ),
  );
}

test("Stop ends a run while a shell command hangs and leaves no process behind", { timeout: 60_000 }, async () => {
  const marker = `stop-hang.${process.pid}`;
  model.script.push({
    kind: "toolCall",
    id: "call_sleep",
    name: "Bash",
    arguments: {
      command: `${JSON.stringify(process.execPath)} -e "setTimeout(() => {}, 600000)" -- ${marker}`,
      description: "Wait",
    },
  });
  const sessionId = await startRunningSession("Run the command");
  const started = Date.now();
  while ((await processesMatching(marker)).length === 0) {
    if (Date.now() - started > 20_000) throw new Error("the shell command never started");
    await new Promise((done) => setTimeout(done, 100));
  }
  const elapsed = await stopAndMeasure(sessionId);
  assert.ok(elapsed < STOP_BUDGET_MS, `run ended ${elapsed}ms after Stop`);
  const deadline = Date.now() + STOP_BUDGET_MS;
  let left = await processesMatching(marker);
  while (left.length > 0 && Date.now() < deadline) {
    await new Promise((done) => setTimeout(done, 100));
    left = await processesMatching(marker);
  }
  assert.deepEqual(left, [], "the shell command was terminated");
});

test("Stop ends a run that waits for a tool approval", { timeout: 60_000 }, async () => {
  model.script.push({
    kind: "toolCall",
    id: "call_approval",
    name: "Bash",
    arguments: { command: "echo needs-approval > approved.txt", description: "Write" },
  });
  const before = host.serverRequests.length;
  const sessionId = await startRunningSession("Run the command", "build");
  await host.waitFor(
    () =>
      host.serverRequests
        .slice(before)
        .some((request) => request.method === "interaction/requestPermission"),
    20_000,
    "the approval request",
  );
  const elapsed = await stopAndMeasure(sessionId);
  assert.ok(elapsed < STOP_BUDGET_MS, `run ended ${elapsed}ms after Stop`);
});

test("Stop is not held behind another request that is still waiting for the model", { timeout: 60_000 }, async () => {
  model.script.push({ kind: "hang" });
  const before = model.turnRequests;
  const sessionId = await startRunningSession("Say hello");
  await host.waitFor(() => model.turnRequests > before, 20_000, "the model request");
  // A side request (for example a commit message) to the same single-slot server that never answers.
  model.sideStep = { kind: "hang" };
  const side = host.call(
    "workspace/generateText",
    {
    workspace: { workspacePath: home.workspace, workspaceKey: home.workspace },
    selection: { providerId: "fixture", modelId: "fixture-model", options: { reasoningLevel: "default" } },
    prompt: "Write a commit message",
    querySource: "git_commit_message",
      operationId: "side-operation",
    },
    30_000,
  );
  // It either waits for the busy endpoint or for the server; both keep the request in flight.
  let sideSettled = false;
  void side.then((response) => {
    sideSettled = true;
    if (process.env.V4_STOP_DEBUG) console.error("DEBUG side", JSON.stringify(response));
  });
  await new Promise((done) => setTimeout(done, 300));
  assert.equal(sideSettled, false, "the side request is still in flight");
  // An ordinary request the Host sends meanwhile queues behind the side request.
  const routine = host
    .call("v4/commands/query", { commands: [{ sessionId, commandId: randomUUID() }] }, 30_000)
    .catch(() => undefined);
  try {
    const elapsed = await stopAndMeasure(sessionId);
    assert.ok(elapsed < STOP_BUDGET_MS, `run ended ${elapsed}ms after Stop`);
  } finally {
    // Let the model server drop the side request so the requests queued behind it can finish.
    model.sideStep = { kind: "text", text: "Fixture title" };
    for (const socket of model.openSockets) socket.destroy();
    await side.catch(() => undefined);
    await routine;
  }
});

test("a second Stop still ends a run and never throws", { timeout: 60_000 }, async () => {
  model.script.push({ kind: "hang" });
  const before = model.turnRequests;
  const sessionId = await startRunningSession("Say hello");
  await host.waitFor(() => model.turnRequests > before, 20_000, "the model request");
  const expected = activeExecutionId(sessionId);
  const [first, second] = await Promise.all([
    host.command("stop", sessionId, expected ? { expectedForegroundExecutionId: expected } : {}),
    host.command("stop", sessionId, expected ? { expectedForegroundExecutionId: expected } : {}),
  ]);
  assert.ok(["accepted", "noop"].includes(String(first.status)), JSON.stringify(first));
  assert.ok(["accepted", "noop"].includes(String(second.status)), JSON.stringify(second));
  await host.waitFor(
    () => host.control(sessionId)?.phase !== "running" && host.control(sessionId)?.canStop !== true,
    STOP_BUDGET_MS,
    "the run to end after Stop",
  );
});

test("Stop ends a run while a subagent waits for the model", { timeout: 60_000 }, async () => {
  model.script.push(
    {
      kind: "toolCall",
      id: "call_agent",
      name: "Agent",
      arguments: { description: "Look around", prompt: "List the files" },
    },
    { kind: "hang" },
  );
  const before = model.turnRequests;
  const sessionId = await startRunningSession("Delegate the work");
  await host.waitFor(() => model.turnRequests >= before + 2, 20_000, "the subagent model request");
  const elapsed = await stopAndMeasure(sessionId);
  assert.ok(elapsed < STOP_BUDGET_MS, `run ended ${elapsed}ms after Stop`);
});

test("Stop ends a run while the title request also waits on the same server", { timeout: 60_000 }, async () => {
  model.sideStep = { kind: "hang" };
  try {
    model.script.push({ kind: "hang" });
    const before = model.turnRequests;
    const sessionId = await startRunningSession("Say hello once more");
    await host.waitFor(() => model.turnRequests > before, 20_000, "the model request");
    const elapsed = await stopAndMeasure(sessionId);
    assert.ok(elapsed < STOP_BUDGET_MS, `run ended ${elapsed}ms after Stop`);
  } finally {
    model.sideStep = { kind: "text", text: "Fixture title" };
  }
});

test("Stop ends a manual compaction that waits for the model", { timeout: 60_000 }, async () => {
  const before = model.turnRequests;
  model.script.push({ kind: "text", text: "First answer." });
  const sessionId = await startRunningSession("Say something");
  await host.waitFor(() => model.turnRequests > before, 20_000, "the initial model request");
  await host.waitFor(
    () => host.control(sessionId)?.phase !== undefined && host.control(sessionId)?.phase !== "running",
    20_000,
    "the first turn to finish",
  );
  const previous = stopStates(sessionId).length;
  model.sideStep = { kind: "hang" };
  model.script.push({ kind: "hang" });
  try {
    const sideBefore = model.sideRequests;
    const turnBefore = model.turnRequests;
    const ack = await host.command("compact", sessionId, {});
    assert.equal(ack.status, "accepted", JSON.stringify(ack));
    await host.waitFor(
      () => (model.sideRequests > sideBefore || model.turnRequests > turnBefore) &&
        (host.control(sessionId)?.activeWorks as Array<{ kind: string }> | undefined)
          ?.some((work) => work.kind === "compact") === true,
      20_000,
      "a running compaction with a model request",
    );
    assert.ok(activeExecutionId(sessionId), "manual compaction names the execution it will stop");
    const elapsed = await stopAndMeasure(sessionId);
    assert.ok(elapsed < STOP_BUDGET_MS, `compaction ended ${elapsed}ms after Stop`);
    const states = stopStates(sessionId).slice(previous);
    assert.ok(states.includes("stopping"), JSON.stringify(states));
    assert.equal(states.at(-1), "idle");
  } finally {
    model.sideStep = { kind: "text", text: "Fixture title" };
  }
});

/** Every projected `stopState` of a conversation in frame order (snapshot and delta frames). */
function stopStates(sessionId: string): string[] {
  const states: string[] = [];
  for (const wire of host.frames) {
    if (wire.topic !== `conversation/${sessionId}`) continue;
    const payload = (wire as { frame?: { payload?: Record<string, unknown> } }).frame?.payload;
    if (!payload) continue;
    const snapshot = payload.snapshot as { control?: { stopState?: string } } | undefined;
    if (payload.kind === "snapshot" && snapshot?.control?.stopState) states.push(snapshot.control.stopState);
    for (const delta of (payload.deltas ?? []) as Array<{ op?: string; patch?: { control?: { stopState?: string } } }>) {
      if (delta.op === "state.updated" && delta.patch?.control?.stopState) states.push(delta.patch.control.stopState);
    }
  }
  return states;
}

test("an accepted Stop is projected as stopping until the run ends; a stale Stop never marks the next run", { timeout: 60_000 }, async () => {
  // specs/stop.md, "Feedback": the CLI records the stop request, so every subscriber reads it.
  model.script.push({ kind: "hang" });
  const before = model.turnRequests;
  const sessionId = await startRunningSession("Say hello");
  await host.waitFor(() => model.turnRequests > before, 20_000, "the model request");
  await host.waitFor(() => host.control(sessionId)?.canStop === true, 20_000, "a stoppable run");
  const firstRun = activeExecutionId(sessionId);
  assert.ok(firstRun, "the run names its foreground execution");
  const ack = await host.command("stop", sessionId, { expectedForegroundExecutionId: firstRun });
  assert.equal(ack.status, "accepted", JSON.stringify(ack));
  await host.waitFor(
    () => host.control(sessionId)?.canStop !== true,
    STOP_BUDGET_MS,
    "the run to end after Stop",
  );
  const states = stopStates(sessionId);
  const stoppingAt = states.indexOf("stopping");
  assert.ok(stoppingAt >= 0, `stopping was projected: ${JSON.stringify(states)}`);
  assert.equal(states.at(-1), "idle", "the end of the run clears stopping");
  assert.ok(states.slice(0, stoppingAt).includes("stoppable"), "stopping follows the stoppable run");

  // A reconnecting window reads the ended run as idle, never stopping.
  const resubscribed = await host.call("v4/conversation/subscribe", {
    topic: `conversation/${sessionId}`,
    connectionId: "test-connection-reconnect",
    clientMode: "desktop-continuous",
  });
  assert.equal(resubscribed.error, undefined, JSON.stringify(resubscribed.error));
  await new Promise((done) => setTimeout(done, 100));
  assert.equal(host.control(sessionId)?.stopState, "idle");

  // The next run: a late Stop for the first run is a noop and the new run stays stoppable.
  model.script.push({ kind: "hang" });
  const secondBefore = model.turnRequests;
  const sent = await host.command("sendText", sessionId, { text: "Say hello again" });
  assert.equal(sent.status, "accepted", JSON.stringify(sent));
  await host.waitFor(() => model.turnRequests > secondBefore, 20_000, "the second model request");
  await host.waitFor(
    () => host.control(sessionId)?.canStop === true && activeExecutionId(sessionId) !== firstRun,
    20_000,
    "the second stoppable run",
  );
  const late = await host.command("stop", sessionId, { expectedForegroundExecutionId: firstRun });
  assert.equal(late.status, "noop", JSON.stringify(late));
  await new Promise((done) => setTimeout(done, 100));
  assert.equal(host.control(sessionId)?.stopState, "stoppable", "a stale Stop never marks the next run");
  const elapsed = await stopAndMeasure(sessionId);
  assert.ok(elapsed < STOP_BUDGET_MS, `second run ended ${elapsed}ms after Stop`);
});
