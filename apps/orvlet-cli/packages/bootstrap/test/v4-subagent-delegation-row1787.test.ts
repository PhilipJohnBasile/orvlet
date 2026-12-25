// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-subagent-delegation-row1787.test.ts
// specs/subagent-delegation-controls.md (row 1787): the v4 command setSubagentDelegation changes
// which tools the task's next model request offers, end to end through the agent over stdio.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { PassThrough } from "node:stream";
import test, { after, before } from "node:test";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.ts";
import { createAcpHome, type AcpHome } from "./acp-harness.ts";

type Step = { kind: "text"; text: string } | { kind: "toolCall"; id: string; name: string; arguments: Record<string, unknown> };

interface Model {
  port: number;
  bodies: Array<Record<string, unknown>>;
  script: Step[];
  close(): Promise<void>;
}

async function startModel(): Promise<Model> {
  const state: Model = { port: 0, bodies: [], script: [], close: async () => undefined };
  const base = { id: "fixture", created: 1, model: "fixture-model", object: "chat.completion.chunk" };
  const server: Server = createServer((request, response) => void handle(request, response).catch(() => response.destroy()));
  async function handle(request: IncomingMessage, response: ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
    const offersTools = Array.isArray(body.tools) && body.tools.length > 0;
    const step: Step = offersTools ? (state.script.shift() ?? { kind: "text", text: "Done." }) : { kind: "text", text: "Fixture title" };
    if (offersTools) state.bodies.push(body);
    if (!body.stream) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "Fixture" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    const send = (delta: Record<string, unknown>, finish: string | null = null) =>
      response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    if (step.kind === "text") {
      send({ role: "assistant", content: step.text });
      send({}, "stop");
    } else {
      send({ role: "assistant", tool_calls: [{ index: 0, id: step.id, type: "function", function: { name: step.name, arguments: JSON.stringify(step.arguments) } }] });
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
      // Settings turn project memory on (the Host's runtime preferences).
      const result =
        message.method === "session/requestRuntimePreferences"
          ? { nativeSearchEnhancementsEnabled: false, memoryEnabled: true }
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

let model: Model;
let home: AcpHome;

before(async () => {
  model = await startModel();
  // The full prompt profile offers the Agent tool; the compact one (small models) does not.
  home = await createAcpHome(model.port, undefined, { modelProperties: { promptProfile: "full" } });
});

after(async () => {
  await model.close();
  await home.cleanup();
});

function startAgent() {
  const host = new FakeHost();
  const agent = runOrvletProtocolAgent({ cwd: home.workspace, env: home.env, input: host.input, output: host.output, presentationSurface: "desktop", version: "test" });
  return { host, stop: async () => { host.input.end(); await agent.catch(() => undefined); } };
}

async function subscribe(host: FakeHost, sessionId: string): Promise<void> {
  const subscribed = await host.call("v4/conversation/subscribe", { topic: `conversation/${sessionId}`, connectionId: `c-${randomUUID()}`, clientMode: "desktop-continuous" });
  assert.equal(subscribed.error, undefined, JSON.stringify(subscribed.error));
}

function ranSince(host: FakeHost, fromFrame: number): boolean {
  return host.frames.slice(fromFrame).some((wire) => {
    const payload = (wire as { frame?: { payload?: Record<string, unknown> } }).frame?.payload;
    return ((payload?.deltas ?? []) as Array<{ op?: string; patch?: { control?: { canStop?: boolean } } }>).some(
      (delta) => delta.op === "state.updated" && delta.patch?.control?.canStop === true,
    );
  });
}

async function runTurn(host: FakeHost, sessionId: string, text: string): Promise<void> {
  const before = model.bodies.length;
  const fromFrame = host.frames.length;
  await host.command("sendText", sessionId, { text });
  await host.waitFor(() => model.bodies.length > before && ranSince(host, fromFrame), 30_000, "the turn to start");
  await host.waitFor(() => host.state<{ canStop?: boolean }>(sessionId, "control")?.canStop === false, 30_000, "the turn to finish");
}

async function create(host: FakeHost, extra: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  return host.command("createSession", null, { workspaceId: home.workspace, config: { mode: "yolo" }, ...extra });
}


test("the per-task delegation mode (setSubagentDelegation) changes the tools offered from the next request", { timeout: 120_000 }, async () => {
  const agent = startAgent();
  const tools = () => (model.bodies.at(-1)!.tools ?? []) as Array<{ function?: { name?: string; description?: string } }>;
  const names = () => tools().map((tool) => tool.function?.name);
  const agentDescription = () => tools().find((tool) => tool.function?.name === "Agent")?.function?.description ?? "";
  try {
    const created = await create(agent.host);
    const sessionId = (created.result as { sessionId: string }).sessionId;
    await subscribe(agent.host, sessionId);
    await runTurn(agent.host, sessionId, "Hello");
    assert.ok(names().includes("Agent"), `proactive by default: Agent is offered: ${JSON.stringify(names())}`);
    assert.match(agentDescription(), /proactive/u);

    const off = await agent.host.command("setSubagentDelegation", sessionId, { mode: "off" });
    assert.equal(off.status, "accepted", JSON.stringify(off));
    const again = await agent.host.command("setSubagentDelegation", sessionId, { mode: "off" });
    assert.equal(again.status, "noop");
    await runTurn(agent.host, sessionId, "Next");
    assert.equal(names().includes("Agent"), false, "off: the model is not offered the Agent tool");

    const onRequest = await agent.host.command("setSubagentDelegation", sessionId, { mode: "on_request" });
    assert.equal(onRequest.status, "accepted", JSON.stringify(onRequest));
    await runTurn(agent.host, sessionId, "Again");
    assert.ok(names().includes("Agent"));
    assert.match(agentDescription(), /only when the user explicitly asks/u);

    const invalid = await agent.host.command("setSubagentDelegation", sessionId, { mode: "sometimes" });
    assert.equal(invalid.status === "accepted", false, "an unknown mode is refused");
  } finally {
    await agent.stop();
  }
});
