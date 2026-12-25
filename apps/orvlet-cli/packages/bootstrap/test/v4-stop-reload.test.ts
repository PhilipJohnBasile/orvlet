// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-stop-reload.test.ts
// Stop state after a restart (specs/stop.md "After a restart"): a stopped or interrupted turn
// is rebuilt from the store by a new agent process as Stopped / Interrupted, never as completed.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { PassThrough } from "node:stream";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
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

let model: Model;
let home: AcpHome;

before(async () => {
  model = await startModel();
  home = await createAcpHome(model.port);
});

after(async () => {
  await model.close();
  await home.cleanup();
});

function startAgent(): { host: FakeHost; agent: Promise<void> } {
  const host = new FakeHost();
  const agent = runOrvletProtocolAgent({
    cwd: home.workspace,
    env: home.env,
    input: host.input,
    output: host.output,
    presentationSurface: "desktop",
    version: "test",
  });
  return { host, agent };
}

async function subscribe(host: FakeHost, sessionId: string): Promise<void> {
  const subscribed = await host.call("v4/conversation/subscribe", {
    topic: `conversation/${sessionId}`,
    connectionId: `test-connection-${randomUUID()}`,
    clientMode: "desktop-continuous",
  });
  assert.equal(subscribed.error, undefined, JSON.stringify(subscribed.error));
}

/** Rows of the latest conversation snapshot, with later row deltas applied. */
function rows(host: FakeHost, sessionId: string): Array<Record<string, unknown>> {
  const byId = new Map<string, Record<string, unknown>>();
  for (const wire of host.frames) {
    if (wire.topic !== `conversation/${sessionId}`) continue;
    const payload = (wire as { frame?: { payload?: Record<string, unknown> } }).frame?.payload;
    if (!payload) continue;
    if (payload.kind === "snapshot") {
      byId.clear();
      const snapshot = payload.snapshot as
        | { rows?: { window?: Array<Record<string, unknown>> } }
        | undefined;
      for (const row of snapshot?.rows?.window ?? []) byId.set(String(row.rowId), row);
    }
    for (const delta of (payload.deltas ?? []) as Array<Record<string, unknown>>) {
      const row = delta.row as Record<string, unknown> | undefined;
      if ((delta.op === "row.upserted" || delta.op === "row.appended") && row) {
        byId.set(String(row.rowId), row);
      }
    }
  }
  return [...byId.values()];
}

async function sessionWithRunningTool(host: FakeHost, marker: string): Promise<string> {
  model.script.push({
    kind: "toolCall",
    id: `call_${randomUUID().slice(0, 8)}`,
    name: "Bash",
    arguments: {
      command: `${JSON.stringify(process.execPath)} -e "setTimeout(() => {}, 600000)" -- ${marker}`,
      description: "Wait",
    },
  });
  const ack = await host.command("createSession", null, {
    workspaceId: home.workspace,
    config: { mode: "yolo" },
  });
  const sessionId = (ack.result as { sessionId: string }).sessionId;
  await subscribe(host, sessionId);
  await host.command("sendText", sessionId, { text: "Run the command" });
  await host.waitFor(
    () =>
      rows(host, sessionId).some(
        (row) => row.kind === "toolCall" || (row as { tool?: unknown }).tool !== undefined,
      ) && host.control(sessionId)?.canStop === true,
    20_000,
    "the running tool",
  );
  await new Promise((done) => setTimeout(done, 300));
  return sessionId;
}

test("a turn stopped during a tool call is Stopped after a restart", { timeout: 60_000 }, async () => {
  const first = startAgent();
  const sessionId = await sessionWithRunningTool(first.host, `reload-stop.${process.pid}`);
  const works = (first.host.control(sessionId)?.activeWorks ?? []) as Array<{
    foregroundExecutionId?: string;
  }>;
  const expected = works.find((work) => work.foregroundExecutionId)?.foregroundExecutionId;
  await first.host.command("stop", sessionId, expected ? { expectedForegroundExecutionId: expected } : {});
  await first.host.waitFor(
    () => first.host.control(sessionId)?.canStop !== true,
    10_000,
    "the run to end after Stop",
  );
  const live = rows(first.host, sessionId);
  first.host.input.end();
  await first.agent.catch(() => undefined);

  const second = startAgent();
  try {
    await subscribe(second.host, sessionId);
    await second.host.waitFor(() => rows(second.host, sessionId).length > 0, 10_000, "the snapshot");
    const reloaded = rows(second.host, sessionId);
    if (process.env.V4_STOP_DEBUG) {
      console.error("LIVE", JSON.stringify(live.filter((r) => r.kind !== "userInput"), null, 1).slice(0, 6000));
      console.error("RELOADED", JSON.stringify(reloaded.filter((r) => r.kind !== "userInput"), null, 1).slice(0, 6000));
    }
    const header = reloaded.find((row) => row.kind === "turnHeader");
    assert.equal(header?.state, "completedInterrupted", JSON.stringify(header));
    const tool = reloaded.find((row) => row.kind === "toolCall");
    assert.equal(tool?.status, "cancelled", JSON.stringify(tool));
  } finally {
    second.host.input.end();
    await second.agent.catch(() => undefined);
  }
});

async function killDuringRun(step: Step, text: string): Promise<void> {
  model.script.push(step);
  const tsx = fileURLToPath(new URL("../../../../../node_modules/.bin/tsx", import.meta.url));
  const fixture = fileURLToPath(new URL("./v4-stdio-agent-fixture.ts", import.meta.url));
  const child = spawn(tsx, [fixture], {
    cwd: home.workspace,
    env: home.env,
    stdio: ["pipe", "pipe", "ignore"],
    detached: true,
  });
  const host = new FakeHost();
  host.input.pipe(child.stdin!);
  child.stdout!.pipe(host.output);
  let sessionId: string;
  try {
    const before = model.turnRequests;
    const ack = await host.command("createSession", null, {
      workspaceId: home.workspace,
      config: { mode: "yolo" },
    });
    sessionId = (ack.result as { sessionId: string }).sessionId;
    await subscribe(host, sessionId);
    await host.command("sendText", sessionId, { text });
    await host.waitFor(() => model.turnRequests > before, 30_000, "the model request");
    await new Promise((done) => setTimeout(done, 800));
  } finally {
    // SIGKILL the whole process group: no shutdown code of the agent runs.
    try {
      process.kill(-child.pid!, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
    await once(child, "exit").catch(() => undefined);
  }

  const second = startAgent();
  try {
    await subscribe(second.host, sessionId);
    await second.host.waitFor(() => rows(second.host, sessionId).length > 0, 10_000, "the snapshot");
    const reloaded = rows(second.host, sessionId);
    if (process.env.V4_STOP_DEBUG) {
      console.error("KILLED", JSON.stringify(reloaded, null, 1).slice(0, 6000));
      console.error("CONTROL", JSON.stringify(second.host.control(sessionId)));
    }
    const header = reloaded.find((row) => row.kind === "turnHeader");
    assert.equal(header?.state, "completedInterrupted", JSON.stringify(header));
    assert.notEqual(second.host.control(sessionId)?.phase, "running");
  } finally {
    second.host.input.end();
    await second.agent.catch(() => undefined);
  }
}

test("a turn waiting for the model when the agent process was killed is Interrupted after a restart", { timeout: 60_000 }, async () => {
  await killDuringRun({ kind: "hang" }, "Say hello");
});

test("a turn running a tool when the agent process was killed is Interrupted after a restart", { timeout: 60_000 }, async () => {
  await killDuringRun(
    {
      kind: "toolCall",
      id: "call_killed",
      name: "Bash",
      arguments: { command: `sleep 5 # reload-kill.${process.pid}`, description: "Wait" },
    },
    "Run the command",
  );
});
