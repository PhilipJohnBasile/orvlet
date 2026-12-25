// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-advisor.test.ts
// Advisor model (specs/advisor-model.md) through the real agent over stdio: the working model on one
// fake OpenAI-compatible server consults an advisor on a second one. The advisor request carries no
// tools, the tool is offered only while an advisor is set, the choice survives a restart, and the
// advisor's cost uses the advisor model's own price.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { PassThrough } from "node:stream";
import test, { after, before } from "node:test";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.ts";
import { createAcpHome, type AcpHome } from "./acp-harness.ts";

type Step = { kind: "text"; text: string } | { kind: "toolCall"; id: string; name: string; arguments: Record<string, unknown> };

interface Server2 {
  port: number;
  bodies: Array<Record<string, unknown>>;
  script: Step[];
  close(): Promise<void>;
}

/** Working model: streams; requests that offer tools are turns. */
async function startWorking(): Promise<Server2> {
  const state: Server2 = { port: 0, bodies: [], script: [], close: async () => undefined };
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

/** Advisor model: answers every request (streamed or not) with fixed advice and usage. */
async function startAdvisor(): Promise<Server2> {
  const state: Server2 = { port: 0, bodies: [], script: [], close: async () => undefined };
  const base = { id: "advice", created: 1, model: "advisor-model" };
  const advice = "Prefer the migration: it keeps the API stable. Check the CI logs first.";
  const server: Server = createServer((request, response) => void handle(request, response).catch(() => response.destroy()));
  async function handle(request: IncomingMessage, response: ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
    state.bodies.push(body);
    const usage = { prompt_tokens: 1_000, completion_tokens: 200, total_tokens: 1_200 };
    if (!body.stream) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: advice }, finish_reason: "stop" }], usage }));
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: advice }, finish_reason: null }] })}\n\n`);
    response.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
    response.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [], usage })}\n\n`);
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
  call(method: string, params?: unknown, timeoutMs = 60_000): Promise<Message> {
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

let working: Server2;
let advisor: Server2;
let home: AcpHome;

before(async () => {
  working = await startWorking();
  advisor = await startAdvisor();
  home = await createAcpHome(working.port);
  await writeFile(
    home.env.ORVLET_PERSONAL_PROVIDER_CONFIG_FILE!,
    JSON.stringify({
      schemaVersion: 1,
      config: {
        providerConfigRules: {
          providerRules: [
            {
              providerId: "fixture",
              templateId: "local-openai-compatible",
              providerName: "Fixture",
              enabled: true,
              config: {
                group: "standard-personal",
                access: { type: "api-key" },
                api: { type: "openai-chat-completions", baseUrl: `http://127.0.0.1:${working.port}/v1` },
                personalModelIds: ["fixture-model"],
              },
            },
            {
              providerId: "advisorprov",
              templateId: "local-openai-compatible",
              providerName: "Advisor",
              enabled: true,
              config: {
                group: "standard-personal",
                access: { type: "api-key" },
                api: { type: "openai-chat-completions", baseUrl: `http://127.0.0.1:${advisor.port}/v1` },
                personalModelIds: ["advisor-model"],
              },
            },
          ],
        },
        modelConfigRules: {
          providerModelRules: [
            {
              providerId: "advisorprov",
              modelId: "advisor-model",
              config: { properties: { price: { inputPerMillion: 2, outputPerMillion: 10 } } },
            },
          ],
          manualProviderModelRules: [],
        },
        defaultModelSelection: { providerId: "fixture", modelId: "fixture-model" },
      },
    }),
  );
});

after(async () => {
  await working.close();
  await advisor.close();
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

function toolNames(body: Record<string, unknown>): string[] {
  return ((body.tools ?? []) as Array<{ function?: { name?: string } }>).map((tool) => tool.function?.name ?? "");
}

/** True once a frame after `fromFrame` patched the control state to canStop: true (the turn ran). */
function ranSince(host: FakeHost, fromFrame: number): boolean {
  return host.frames.slice(fromFrame).some((wire) => {
    const payload = (wire as { frame?: { payload?: Record<string, unknown> } }).frame?.payload;
    return ((payload?.deltas ?? []) as Array<{ op?: string; patch?: { control?: { canStop?: boolean } } }>).some(
      (delta) => delta.op === "state.updated" && delta.patch?.control?.canStop === true,
    );
  });
}

async function runTurn(host: FakeHost, sessionId: string, text: string): Promise<void> {
  const before = working.bodies.length;
  const fromFrame = host.frames.length;
  await host.command("sendText", sessionId, { text });
  await host.waitFor(() => working.bodies.length > before && ranSince(host, fromFrame), 20_000, "the turn to start");
  await host.waitFor(() => host.state<{ canStop?: boolean }>(sessionId, "control")?.canStop === false, 20_000, "the turn to finish");
}

test("the advisor is off by default, set per task, consulted without tools, priced, and kept across restarts", { timeout: 120_000 }, async () => {
  const first = startAgent();
  let sessionId = "";
  try {
    const ack = await first.host.command("createSession", null, { workspaceId: home.workspace, config: { mode: "yolo" } });
    sessionId = (ack.result as { sessionId: string }).sessionId;
    await subscribe(first.host, sessionId);

    // Off by default: not offered.
    await runTurn(first.host, sessionId, "Hello");
    assert.ok(!toolNames(working.bodies.at(-1)!).includes("AskAdvisor"));
    assert.equal(first.host.state<{ advisorModel?: unknown }>(sessionId, "config")?.advisorModel, undefined);

    // A model that is not configured is refused.
    const refused = await first.host.command("setAdvisorModel", sessionId, { modelSelection: { providerId: "advisorprov", modelId: "missing" } });
    assert.equal(refused.status, "failed");
    assert.equal(refused.reasonCode, "fault.advisor.modelUnavailable");

    const set = await first.host.command("setAdvisorModel", sessionId, { modelSelection: { providerId: "advisorprov", modelId: "advisor-model" } });
    assert.equal(set.status, "accepted", JSON.stringify(set));
    await first.host.waitFor(
      () => first.host.state<{ advisorModel?: { modelId: string } }>(sessionId, "config")?.advisorModel?.modelId === "advisor-model",
      5_000,
      "config.advisorModel",
    );

    working.script.push(
      { kind: "toolCall", id: "call_advice", name: "AskAdvisor", arguments: { question: "Migration or rewrite?", context: "CI fails on the rewrite." } },
      { kind: "text", text: "Going with the migration." },
    );
    const advisorBefore = advisor.bodies.length;
    await runTurn(first.host, sessionId, "Fix it");
    const offered = working.bodies.at(-2)!;
    assert.ok(toolNames(offered).includes("AskAdvisor"), "offered once an advisor is set");
    assert.equal(advisor.bodies.length, advisorBefore + 1, "exactly one advisor request");
    const advisorBody = advisor.bodies.at(-1)!;
    assert.ok(!Array.isArray(advisorBody.tools) || (advisorBody.tools as unknown[]).length === 0, "the advisor gets no tools");
    const advisorMessages = advisorBody.messages as Array<{ role: string; content: string }>;
    assert.equal(advisorMessages[0]?.role, "system");
    assert.match(advisorMessages[0]?.content ?? "", /You have no tools/u);
    assert.match(advisorMessages.at(-1)?.content ?? "", /Migration or rewrite\?/u);
    assert.match(advisorMessages.at(-1)?.content ?? "", /CI fails on the rewrite\./u);
    // The advice and its cost (1,000 in × $2/M + 200 out × $10/M = $0.004) reach the working model.
    const followUp = JSON.stringify(working.bodies.at(-1)!.messages);
    assert.match(followUp, /Prefer the migration/u);
    assert.match(followUp, /Advisor advisorprov\/advisor-model · 1,000 in, 200 out · cost \$0\.004/u);
  } finally {
    await first.stop();
  }

  // The choice survives a restart.
  const second = startAgent();
  try {
    await subscribe(second.host, sessionId);
    await second.host.waitFor(() => second.host.state(sessionId, "config") !== undefined, 15_000, "the snapshot");
    assert.equal(second.host.state<{ advisorModel?: { modelId: string } }>(sessionId, "config")?.advisorModel?.modelId, "advisor-model");
    await runTurn(second.host, sessionId, "Again");
    assert.ok(toolNames(working.bodies.at(-1)!).includes("AskAdvisor"));

    const off = await second.host.command("setAdvisorModel", sessionId, { modelSelection: null });
    assert.equal(off.status, "accepted");
    await second.host.waitFor(
      () => second.host.state<{ advisorModel?: unknown }>(sessionId, "config")?.advisorModel === undefined,
      5_000,
      "the advisor to be off",
    );
    await runTurn(second.host, sessionId, "Without advice");
    assert.ok(!toolNames(working.bodies.at(-1)!).includes("AskAdvisor"));
  } finally {
    await second.stop();
  }
});
