// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-subagent-message.test.ts
// Roster steer and revive (specs/agent-teams.md, "Subagent roster actions") through the real agent
// over stdio, as the desktop sends them: a background subagent started by the model is steered by
// the user's `messageSubagent` while its turn runs, stopped with `cancelBackgroundWork`, and revived
// by a later `messageSubagent` that resumes its stored transcript. A message to an unknown child is
// rejected with a reason. The model is a scripted OpenAI-compatible server on 127.0.0.1.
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
      const result = message.method === "session/requestRuntimePreferences" ? { nativeSearchEnhancementsEnabled: false } : {};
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

const CHILD_MARKER = "CHILD-TASK-4e21";
const STEER_MARKER = "USER-STEER-8d0c";
const REVIVE_MARKER = "USER-REVIVE-a7f3";

let model: FakeModel;
let home: AcpHome;

before(async () => {
  model = await startModel();
  // The full prompt profile offers the agent tools (a loopback fixture defaults to compact).
  home = await createAcpHome(model.port, undefined, { modelProperties: { contextWindow: 200_000, promptProfile: "full" } });
  await writeFile(`${home.workspace}/package.json`, '{"scripts":{"test":"node --test"}}');
});

after(async () => {
  await model.close();
  await home.cleanup();
});

type RunningSubagent = { childSessionId: string; agentId?: string };
type BackgroundWork = { workId: string; kind: string; childSessionId?: string; status: string };

test("the user steers a running subagent, stops it and revives it from the roster", { timeout: 120_000 }, async () => {
  const releaseChild = deferred();
  const childSawSteer = deferred<string>();
  const childRevived = deferred<string>();
  const shutdown = deferred<Reply>();
  let childRequests = 0;
  let parentRequests = 0;
  model.respond = async (body) => {
    const sent = JSON.stringify(body.messages ?? []);
    const isChild = sent.includes(CHILD_MARKER) && !sent.includes("Spawn a helper");
    if (isChild) {
      childRequests += 1;
      if (sent.includes(REVIVE_MARKER)) {
        childRevived.resolve(sent);
        return { text: "Child finished after revival." };
      }
      if (childRequests === 1) {
        await releaseChild.promise;
        return { toolCall: { name: "Read", arguments: { file_path: "package.json" } } };
      }
      if (childRequests === 2) childSawSteer.resolve(sent);
      // Stay running until the user stops it.
      return shutdown.promise;
    }
    parentRequests += 1;
    if (parentRequests === 1) {
      return {
        toolCall: {
          name: "Agent",
          arguments: {
            description: "Helper task",
            prompt: `${CHILD_MARKER}: read package.json and report the scripts.`,
            subagent_type: "general-purpose",
            run_in_background: true,
          },
        },
      };
    }
    return { text: "Parent noted." };
  };

  const host = new FakeHost();
  const agent = runOrvletProtocolAgent({ cwd: home.workspace, env: home.env, input: host.input, output: host.output, presentationSurface: "desktop", version: "test" });
  try {
    const created = await host.command("createSession", null, { workspaceId: home.workspace, config: { mode: "yolo" } });
    const sessionId = (created.result as { sessionId: string }).sessionId;
    const subscribed = await host.call("v4/conversation/subscribe", { topic: `conversation/${sessionId}`, connectionId: `c-${randomUUID()}`, clientMode: "desktop-continuous" });
    assert.equal(subscribed.error, undefined, JSON.stringify(subscribed.error));

    await host.command("sendText", sessionId, { text: "Spawn a helper" });
    const running = () => host.state<{ running?: RunningSubagent[] }>(sessionId, "subagents")?.running ?? [];
    await host.waitFor(() => running().length === 1, 30_000, "the background subagent in the roster");
    const childSessionId = running()[0]!.childSessionId;

    // An unknown child is rejected with a reason, and nothing is delivered.
    const unknown = await host.command("messageSubagent", sessionId, { childSessionId: "subagent_missing", message: "hello" });
    assert.notEqual(unknown.status, "accepted", JSON.stringify(unknown));
    assert.equal(unknown.reasonCode, "fault.command.subagentMessageRejected.not_found", JSON.stringify(unknown));

    // Steer: the running child's next model request carries the user's message.
    const steer = await host.command("messageSubagent", sessionId, { childSessionId, message: STEER_MARKER });
    assert.equal(steer.status, "accepted", JSON.stringify(steer));
    const steerResult = steer.result as { type: string; delivery: string; childSessionId: string };
    assert.equal(steerResult.type, "messageSubagent");
    assert.equal(steerResult.childSessionId, childSessionId);
    assert.ok(["steered", "queued"].includes(steerResult.delivery), steerResult.delivery);
    releaseChild.resolve();
    const steered = await childSawSteer.promise;
    assert.ok(steered.includes(STEER_MARKER), "the steer reaches the child's next model request");
    assert.ok(steered.includes("Message from the user"), "the child sees that the user sent it");

    // Stop through the existing Background tasks command.
    const works = () => host.state<BackgroundWork[]>(sessionId, "backgroundWorks") ?? [];
    await host.waitFor(() => works().some((work) => work.kind === "subagent" && work.childSessionId === childSessionId && work.status === "running"), 10_000, "the subagent's control work");
    const control = works().find((work) => work.kind === "subagent" && work.childSessionId === childSessionId)!;
    const stop = await host.command("cancelBackgroundWork", sessionId, { workId: control.workId });
    assert.equal(stop.status, "accepted", JSON.stringify(stop));
    await host.waitFor(() => running().length === 0, 20_000, "the subagent to leave the running roster");

    // Revive: a message to the stopped child resumes it from its stored transcript.
    const revive = await host.command("messageSubagent", sessionId, { childSessionId, message: REVIVE_MARKER });
    assert.equal(revive.status, "accepted", JSON.stringify(revive));
    assert.equal((revive.result as { delivery: string }).delivery, "resumed_background");
    const revived = await childRevived.promise;
    assert.ok(revived.includes(REVIVE_MARKER), "the revived child receives the message");
    assert.ok(revived.includes(CHILD_MARKER), "the revived child keeps its original task");
    assert.ok(revived.includes(STEER_MARKER), "the revived child keeps the earlier steer in its transcript");
  } finally {
    releaseChild.resolve();
    shutdown.resolve({ text: "Stopped." });
    host.input.end();
    await agent.catch(() => undefined);
  }
});
