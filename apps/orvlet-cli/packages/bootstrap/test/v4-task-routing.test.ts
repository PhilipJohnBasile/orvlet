// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-task-routing.test.ts
// Model routing and review loops (specs/model-routing-and-review-loops.md) through the real agent
// over stdio. Three scripted OpenAI-compatible servers on 127.0.0.1 stand for three providers: the
// task's own model ("fixture"), a strong model ("strong": lead, planner, advisor) and a retry model
// ("retry"). Every assertion is about requests the servers really received and frames the agent
// really published.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test, { after, before } from "node:test";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.ts";
import { createAcpHome, type AcpHome } from "./acp-harness.ts";
import { calibrationFilePath, readCalibration } from "@orvlet/shared/confidence-calibration-node";

type Reply =
  /** `logprob`: every word of the text is sent as one token with this log-probability (specs/confidence-aware-handoff.md). */
  | { kind: "text"; text: string; logprob?: number }
  | { kind: "toolCall"; id: string; name: string; arguments: Record<string, unknown> }
  | { kind: "refuse"; text: string };

interface ScriptedServer {
  name: string;
  port: number;
  /** Bodies of requests that offered tools (agent steps). */
  turnBodies: Array<Record<string, unknown>>;
  /** Bodies of requests without tools (reviews, titles). */
  sideBodies: Array<Record<string, unknown>>;
  /** Replies to agent steps, in order. */
  script: Reply[];
  /** Replies to review requests, by the reviewer's system prompt. */
  reviews: { selfCritique: string[]; toolCall: string[]; advisor: string[] };
  /** Tool-call review requests answered with HTTP 503 (counted in failedToolReviews). */
  failToolReviews: boolean;
  failedToolReviews: number;
  close(): Promise<void>;
}

function systemText(body: Record<string, unknown>): string {
  const first = (body.messages as Array<{ role: string; content: unknown }> | undefined)?.[0];
  return first?.role === "system" && typeof first.content === "string" ? first.content : "";
}

async function startScripted(name: string): Promise<ScriptedServer> {
  const state: ScriptedServer = {
    name,
    port: 0,
    turnBodies: [],
    sideBodies: [],
    script: [],
    reviews: { selfCritique: [], toolCall: [], advisor: [] },
    failToolReviews: false,
    failedToolReviews: 0,
    close: async () => undefined,
  };
  const base = { id: name, created: 1, model: `${name}-model`, object: "chat.completion.chunk" };
  const server: Server = createServer((request, response) => void handle(request, response).catch(() => response.destroy()));
  function sideReply(body: Record<string, unknown>): string {
    const system = systemText(body);
    if (system.includes("You check your own change")) return state.reviews.selfCritique.shift() ?? '{"satisfied": true, "violations": []}';
    if (system.includes("You review one tool call")) return state.reviews.toolCall.shift() ?? '{"decision": "allow", "reason": "fine"}';
    if (system.includes("You review the finished turn")) return state.reviews.advisor.shift() ?? '{"verdict": "ok", "notes": ""}';
    return "Fixture title";
  }
  async function handle(request: IncomingMessage, response: ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
    const offersTools = Array.isArray(body.tools) && body.tools.length > 0;
    if (!offersTools && state.failToolReviews && systemText(body).includes("You review one tool call")) {
      state.failedToolReviews += 1;
      response.writeHead(503, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "Service unavailable", type: "server_error" } }));
      return;
    }
    let reply: Reply;
    if (offersTools) {
      state.turnBodies.push(body);
      reply = state.script.shift() ?? { kind: "text", text: "Done." };
    } else {
      state.sideBodies.push(body);
      reply = { kind: "text", text: sideReply(body) };
    }
    const usage = { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 };
    if (!body.stream) {
      response.writeHead(200, { "content-type": "application/json" });
      const text = reply.kind === "toolCall" ? "" : reply.text;
      const finish = reply.kind === "refuse" ? "content_filter" : "stop";
      response.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: finish }], usage }));
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    const send = (delta: Record<string, unknown>, finish: string | null = null) =>
      response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    if (reply.kind === "toolCall") {
      send({ role: "assistant", tool_calls: [{ index: 0, id: reply.id, type: "function", function: { name: reply.name, arguments: JSON.stringify(reply.arguments) } }] });
      send({}, "tool_calls");
    } else if (reply.kind === "text" && reply.logprob !== undefined) {
      // One chunk per word, each with its token log-probability, as OpenAI-compatible servers stream them.
      const words = reply.text.split(/(?<= )/u);
      for (const [index, word] of words.entries()) {
        response.write(
          `data: ${JSON.stringify({
            ...base,
            choices: [
              {
                index: 0,
                delta: index === 0 ? { role: "assistant", content: word } : { content: word },
                logprobs: { content: [{ token: word, logprob: reply.logprob, bytes: null, top_logprobs: [] }] },
                finish_reason: null,
              },
            ],
          })}\n\n`,
        );
      }
      send({}, "stop");
    } else {
      send({ role: "assistant", content: reply.text });
      send({}, reply.kind === "refuse" ? "content_filter" : "stop");
    }
    response.write(`data: ${JSON.stringify({ ...base, choices: [], usage })}\n\n`);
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
  readonly permissionRequests: Message[] = [];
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
      // Approvals wait for the test, like a user who has not answered yet.
      if (message.method === "interaction/requestPermission") {
        this.permissionRequests.push(message);
        return;
      }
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
  /** The revision and log epoch the client last saw, as row-targeting (CAS) commands must send. */
  casBase(sessionId: string): { baseRevision: number; baseLogEpoch: string } {
    let baseRevision = 0;
    let baseLogEpoch = "";
    for (const wire of this.frames) {
      if (wire.topic !== `conversation/${sessionId}`) continue;
      const payload = (wire as { frame?: { payload?: Record<string, unknown> } }).frame?.payload;
      if (!payload) continue;
      const snapshot = payload.snapshot as { revision?: number; logEpoch?: string } | undefined;
      if (payload.kind === "snapshot" && snapshot) {
        baseRevision = snapshot.revision ?? baseRevision;
        baseLogEpoch = snapshot.logEpoch ?? baseLogEpoch;
      }
      for (const delta of (payload.deltas ?? []) as Array<Record<string, unknown>>) {
        const revision = (delta as { patch?: { revision?: number } }).patch?.revision;
        if (delta.op === "state.updated" && typeof revision === "number") baseRevision = revision;
      }
    }
    return { baseRevision, baseLogEpoch };
  }
  /** The row that currently offers Retry, as the renderer would target it. */
  retryTarget(sessionId: string): { rowId: number; entityId: string } | undefined {
    const rows = new Map<number, { rowId: number; kind?: string; entityId?: string; actions?: { canRetry?: boolean } }>();
    for (const wire of this.frames) {
      if (wire.topic !== `conversation/${sessionId}`) continue;
      const payload = (wire as { frame?: { payload?: Record<string, unknown> } }).frame?.payload;
      if (!payload) continue;
      if (payload.kind === "snapshot") {
        rows.clear();
        const snapshot = payload.snapshot as { rows?: { window?: Array<{ rowId: number }> } } | undefined;
        for (const row of snapshot?.rows?.window ?? []) rows.set(row.rowId, row);
      }
      for (const delta of (payload.deltas ?? []) as Array<{ op?: string; row?: { rowId: number }; fromRowId?: number }>) {
        if ((delta.op === "row.appended" || delta.op === "row.upserted") && delta.row) rows.set(delta.row.rowId, delta.row);
        if (delta.op === "row.removed") {
          for (const id of [...rows.keys()]) if (id >= Number(delta.fromRowId)) rows.delete(id);
        }
      }
    }
    const candidates = [...rows.values()].filter((row) => row.actions?.canRetry === true && row.entityId);
    const last = candidates.at(-1);
    return last ? { rowId: last.rowId, entityId: last.entityId! } : undefined;
  }
  /** Timeline markers appended since frame `from`, in order. */
  markers(sessionId: string, from = 0): Array<Record<string, unknown>> {
    const found: Array<Record<string, unknown>> = [];
    for (const wire of this.frames.slice(from)) {
      if (wire.topic !== `conversation/${sessionId}`) continue;
      const payload = (wire as { frame?: { payload?: Record<string, unknown> } }).frame?.payload;
      for (const delta of (payload?.deltas ?? []) as Array<{ op?: string; row?: { kind?: string; marker?: Record<string, unknown> } }>) {
        if (delta.op === "row.appended" && delta.row?.kind === "timelineMarker" && delta.row.marker) found.push(delta.row.marker);
      }
    }
    return found;
  }
  async waitFor(predicate: () => boolean, timeoutMs: number, what: string): Promise<void> {
    const started = Date.now();
    while (!predicate()) {
      if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for ${what}`);
      await new Promise((done) => setTimeout(done, 25));
    }
  }
}

let fixture: ScriptedServer;
let strong: ScriptedServer;
let retry: ScriptedServer;
let home: AcpHome;

function providerRule(providerId: string, server: ScriptedServer, modelIds: string[]) {
  return {
    providerId,
    templateId: "local-openai-compatible",
    providerName: providerId,
    enabled: true,
    config: {
      group: "standard-personal",
      access: { type: "api-key" },
      api: { type: "openai-chat-completions", baseUrl: `http://127.0.0.1:${server.port}/v1` },
      personalModelIds: modelIds,
    },
  };
}

before(async () => {
  fixture = await startScripted("fixture");
  strong = await startScripted("strong");
  retry = await startScripted("retry");
  home = await createAcpHome(fixture.port);
  await writeFile(
    home.env.ORVLET_PERSONAL_PROVIDER_CONFIG_FILE!,
    JSON.stringify({
      schemaVersion: 1,
      config: {
        providerConfigRules: {
          providerRules: [
            providerRule("fixture", fixture, ["fixture-model"]),
            providerRule("strong", strong, ["lead-model", "planner-model", "advisor-model"]),
            providerRule("retry", retry, ["retry-model"]),
          ],
        },
        modelConfigRules: {
          providerModelRules: [
            { providerId: "strong", modelId: "advisor-model", config: { properties: { price: { inputPerMillion: 2, outputPerMillion: 10 } } } },
          ],
          manualProviderModelRules: [],
        },
        defaultModelSelection: { providerId: "fixture", modelId: "fixture-model" },
      },
    }),
  );
  await writeFile(join(home.workspace, "notes.txt"), "hello\n");
});

after(async () => {
  await fixture.close();
  await strong.close();
  await retry.close();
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

async function newSession(host: FakeHost, mode = "yolo"): Promise<string> {
  const ack = await host.command("createSession", null, { workspaceId: home.workspace, config: { mode } });
  const sessionId = (ack.result as { sessionId: string }).sessionId;
  await subscribe(host, sessionId);
  // Task settings are offered once the task exists (after its first message), as in the composer.
  await runTurn(host, sessionId, "Hello");
  return sessionId;
}

function turnRequestCount(): number {
  return fixture.turnBodies.length + strong.turnBodies.length + retry.turnBodies.length;
}

function ranSince(host: FakeHost, fromFrame: number): boolean {
  return host.frames.slice(fromFrame).some((wire) => {
    const payload = (wire as { frame?: { payload?: Record<string, unknown> } }).frame?.payload;
    return ((payload?.deltas ?? []) as Array<{ op?: string; patch?: { control?: { canStop?: boolean } } }>).some(
      (delta) => delta.op === "state.updated" && delta.patch?.control?.canStop === true,
    );
  });
}

async function runTurn(host: FakeHost, sessionId: string, text: string): Promise<number> {
  const before = turnRequestCount();
  const fromFrame = host.frames.length;
  await host.command("sendText", sessionId, { text });
  await host.waitFor(() => turnRequestCount() > before && ranSince(host, fromFrame), 20_000, "the turn to start");
  await host.waitFor(() => host.state<{ canStop?: boolean }>(sessionId, "control")?.canStop === false, 30_000, "the turn to finish");
  return fromFrame;
}

function lastMessages(body: Record<string, unknown> | undefined): string {
  return JSON.stringify(body?.messages ?? []);
}

async function setRouting(host: FakeHost, sessionId: string, routing: Record<string, unknown> | null): Promise<Record<string, unknown>> {
  return host.command("setTaskRouting", sessionId, { routing });
}

test("routing is validated, lead turns run on the lead model, then the worker; the setting survives a restart", { timeout: 120_000 }, async () => {
  const first = startAgent();
  let sessionId = "";
  try {
    sessionId = await newSession(first.host);
    const missing = await setRouting(first.host, sessionId, { lead: { model: { providerId: "strong", modelId: "missing" }, turns: 1 } });
    assert.equal(missing.status, "failed");
    assert.equal(missing.reasonCode, "fault.taskRouting.modelUnavailable");
    const noAdvisor = await setRouting(first.host, sessionId, { advisorReview: { mode: "concerns" } });
    assert.equal(noAdvisor.status, "failed");
    assert.equal(noAdvisor.reasonCode, "fault.taskRouting.noAdvisor");
    const invalid = await first.host.call("v4/command", { commandId: randomUUID(), clientId: first.host.clientId, sessionId, type: "setTaskRouting", payload: { routing: { lead: { model: { providerId: "strong", modelId: "lead-model" }, turns: 0 } } }, issuedAt: Date.now() });
    assert.ok(invalid.error !== undefined || (invalid.result as { status?: string }).status !== "accepted", "turns 0 is refused by the schema");

    const set = await setRouting(first.host, sessionId, { lead: { model: { providerId: "strong", modelId: "lead-model" }, turns: 1 } });
    assert.equal(set.status, "accepted", JSON.stringify(set));
    await first.host.waitFor(
      () => first.host.state<{ taskRouting?: { lead?: unknown } }>(sessionId, "config")?.taskRouting?.lead !== undefined,
      5_000,
      "config.taskRouting",
    );

    const strongBefore = strong.turnBodies.length;
    const fixtureBefore = fixture.turnBodies.length;
    const fromFrame = await runTurn(first.host, sessionId, "Plan the work");
    assert.equal(strong.turnBodies.length, strongBefore + 1, "the lead turn ran on the lead model");
    assert.equal(strong.turnBodies.at(-1)?.model, "lead-model");
    assert.equal(fixture.turnBodies.length, fixtureBefore, "the worker did not run the lead turn");
    const routed = first.host.markers(sessionId, fromFrame).filter((marker) => marker.type === "modelRouted");
    assert.deepEqual(routed.map((marker) => [marker.rule, marker.toModel]), [["lead", "lead-model"]]);
    assert.equal(first.host.state<{ taskRouting?: { leadTurnsUsed?: number } }>(sessionId, "config")?.taskRouting?.leadTurnsUsed, 1);

    await runTurn(first.host, sessionId, "Do it");
    assert.equal(strong.turnBodies.length, strongBefore + 1, "no second lead turn");
    assert.equal(fixture.turnBodies.at(-1)?.model, "fixture-model", "the worker runs after the lead turns");
  } finally {
    await first.stop();
  }

  const second = startAgent();
  try {
    await subscribe(second.host, sessionId);
    await second.host.waitFor(() => second.host.state(sessionId, "config") !== undefined, 15_000, "the snapshot");
    const restored = second.host.state<{ taskRouting?: { lead?: { turns: number }; leadTurnsUsed?: number } }>(sessionId, "config")?.taskRouting;
    assert.equal(restored?.lead?.turns, 1);
    assert.equal(restored?.leadTurnsUsed, 1);
    const strongBefore = strong.turnBodies.length;
    await runTurn(second.host, sessionId, "Again");
    assert.equal(strong.turnBodies.length, strongBefore, "the used lead turn is not given again after a restart");

    const off = await setRouting(second.host, sessionId, null);
    assert.equal(off.status, "accepted");
    await second.host.waitFor(() => second.host.state<{ taskRouting?: unknown }>(sessionId, "config")?.taskRouting === undefined, 5_000, "routing off");
  } finally {
    await second.stop();
  }
});

test("the planner runs step 0 of a turn and the task's model (editor) runs the following steps", { timeout: 120_000 }, async () => {
  const agent = startAgent();
  try {
    const sessionId = await newSession(agent.host);
    const set = await setRouting(agent.host, sessionId, { planner: { model: { providerId: "strong", modelId: "planner-model" } } });
    assert.equal(set.status, "accepted", JSON.stringify(set));
    strong.script.push({ kind: "toolCall", id: "call_read", name: "Read", arguments: { file_path: join(home.workspace, "notes.txt") } });
    fixture.script.push({ kind: "text", text: "notes.txt says hello." });
    const strongBefore = strong.turnBodies.length;
    const fixtureBefore = fixture.turnBodies.length;
    const fromFrame = await runTurn(agent.host, sessionId, "What does notes.txt say?");
    assert.equal(strong.turnBodies.length, strongBefore + 1, "step 0 on the planner");
    assert.equal(strong.turnBodies.at(-1)?.model, "planner-model");
    assert.equal(fixture.turnBodies.length, fixtureBefore + 1, "step 1 on the editor");
    assert.match(lastMessages(fixture.turnBodies.at(-1)).split("call_read").at(-1) ?? "", /hello/u, "the editor sees the planner.s tool result");
    const rules = agent.host.markers(sessionId, fromFrame).filter((marker) => marker.type === "modelRouted").map((marker) => marker.rule);
    assert.deepEqual(rules, ["planner", "editor"]);
  } finally {
    await agent.stop();
  }
});

test("a refused step is repeated once on the refusal retry model; without one the refusal is announced", { timeout: 120_000 }, async () => {
  const agent = startAgent();
  try {
    let sessionId = await newSession(agent.host);
    const set = await setRouting(agent.host, sessionId, { refusalRetry: { model: { providerId: "retry", modelId: "retry-model" } } });
    assert.equal(set.status, "accepted", JSON.stringify(set));
    fixture.script.push({ kind: "refuse", text: "I can't help with that." });
    retry.script.push({ kind: "text", text: "Here is the answer from the retry model." });
    const retryBefore = retry.turnBodies.length;
    const fromFrame = await runTurn(agent.host, sessionId, "Explain the lock file");
    assert.equal(retry.turnBodies.length, retryBefore + 1, "the step ran again on the retry model");
    assert.doesNotMatch(lastMessages(retry.turnBodies.at(-1)), /I can't help with that/u, "the refused output is discarded");
    const markers = agent.host.markers(sessionId, fromFrame);
    assert.ok(markers.some((marker) => marker.type === "modelRouted" && marker.rule === "refusal" && marker.toModel === "retry-model"));
    assert.ok(!markers.some((marker) => marker.type === "modelRefused"));

    // Without a retry model the refusal ends the turn and the notice offers another model.
    sessionId = await newSession(agent.host);
    fixture.script.push({ kind: "refuse", text: "I can't help with that." });
    const retryAfter = retry.turnBodies.length;
    const secondFrom = await runTurn(agent.host, sessionId, "Explain it again");
    assert.equal(retry.turnBodies.length, retryAfter, "no automatic retry without a retry model");
    const refused = agent.host.markers(sessionId, secondFrom).filter((marker) => marker.type === "modelRefused");
    assert.deepEqual(refused.map((marker) => marker.model), ["fixture-model"]);

    // "Retry with another model": the same message runs again on the chosen model.
    const target = agent.host.retryTarget(sessionId);
    assert.ok(target, "the refused turn offers Retry");
    retry.script.push({ kind: "text", text: "Answered on the other model." });
    const retryBeforeRetry = retry.turnBodies.length;
    const fromRetryFrame = agent.host.frames.length;
    const response = await agent.host.call("v4/command", {
      commandId: randomUUID(),
      clientId: agent.host.clientId,
      sessionId,
      type: "retryTurn",
      payload: { target, modelSelection: { providerId: "retry", modelId: "retry-model" } },
      issuedAt: Date.now(),
      ...agent.host.casBase(sessionId),
    });
    assert.equal((response.result as { status?: string }).status, "accepted", JSON.stringify(response));
    await agent.host.waitFor(() => retry.turnBodies.length > retryBeforeRetry && ranSince(agent.host, fromRetryFrame), 20_000, "the retry to start");
    await agent.host.waitFor(() => agent.host.state<{ canStop?: boolean }>(sessionId, "control")?.canStop === false, 20_000, "the retry to finish");
    assert.equal(retry.turnBodies.at(-1)?.model, "retry-model");
    assert.match(lastMessages(retry.turnBodies.at(-1)), /Explain it again/u, "the same message was sent again");
  } finally {
    await agent.stop();
  }
});

test("tool-call review blocks a call before it runs and lets an allowed call through the normal flow", { timeout: 120_000 }, async () => {
  const agent = startAgent();
  try {
    const sessionId = await newSession(agent.host);
    const set = await setRouting(agent.host, sessionId, { toolCallReview: { scope: "all", instructions: "Never touch notes.txt." } });
    assert.equal(set.status, "accepted", JSON.stringify(set));

    fixture.script.push(
      { kind: "toolCall", id: "call_write_blocked", name: "Write", arguments: { file_path: join(home.workspace, "notes.txt"), content: "overwritten\n" } },
      { kind: "text", text: "Understood." },
    );
    fixture.reviews.toolCall.push('{"decision": "block", "reason": "The user said never to touch notes.txt."}');
    const sideBefore = fixture.sideBodies.length;
    const fromFrame = await runTurn(agent.host, sessionId, "Tidy the notes");
    assert.equal(await readFile(join(home.workspace, "notes.txt"), "utf8"), "hello\n", "the blocked call never ran");
    assert.match(lastMessages(fixture.turnBodies.at(-1)), /Blocked by tool-call review: The user said never to touch notes\.txt\./u);
    const review = fixture.sideBodies.slice(sideBefore).find((body) => systemText(body).includes("You review one tool call"));
    assert.ok(review, "the step's own model reviewed the call");
    assert.ok(!Array.isArray(review.tools) || (review.tools as unknown[]).length === 0, "the reviewer gets no tools");
    assert.match(lastMessages(review), /Never touch notes\.txt\./u, "the user's instructions reach the reviewer");
    const blocked = agent.host.markers(sessionId, fromFrame).filter((marker) => marker.type === "reviewLoop" && marker.kind === "tool_call");
    assert.deepEqual(blocked.map((marker) => marker.outcome), ["blocked"]);

    fixture.script.push(
      { kind: "toolCall", id: "call_write_allowed", name: "Write", arguments: { file_path: join(home.workspace, "todo.txt"), content: "one\n" } },
      { kind: "text", text: "Wrote todo.txt." },
    );
    fixture.reviews.toolCall.push('{"decision": "allow", "reason": "Creating todo.txt matches the request."}');
    await runTurn(agent.host, sessionId, "Create todo.txt");
    assert.equal(await readFile(join(home.workspace, "todo.txt"), "utf8"), "one\n", "the allowed call ran");
  } finally {
    await agent.stop();
  }
});

test("a call the tool-call review allows still asks for approval in Ask before changes", { timeout: 120_000 }, async () => {
  const agent = startAgent();
  try {
    const sessionId = await newSession(agent.host, "build");
    const set = await setRouting(agent.host, sessionId, { toolCallReview: { scope: "changes" } });
    assert.equal(set.status, "accepted", JSON.stringify(set));
    fixture.script.push({ kind: "toolCall", id: "call_write_ask", name: "Write", arguments: { file_path: join(home.workspace, "asked.txt"), content: "x\n" } });
    fixture.reviews.toolCall.push('{"decision": "allow", "reason": "Matches the request."}');
    const before = fixture.turnBodies.length;
    await agent.host.command("sendText", sessionId, { text: "Create asked.txt" });
    await agent.host.waitFor(
      () => agent.host.permissionRequests.some((request) => (request.params as { toolName?: string }).toolName === "Write"),
      20_000,
      "the approval prompt",
    );
    assert.equal(fixture.turnBodies.length, before + 1);
    assert.equal(fixture.reviews.toolCall.length, 0, "the call was reviewed before the approval was asked");
    await assert.rejects(readFile(join(home.workspace, "asked.txt"), "utf8"), "nothing ran before the user answered");
    // The user declines: the allowed review did not grant anything.
    const request = agent.host.permissionRequests.find((candidate) => (candidate.params as { toolName?: string }).toolName === "Write")!;
    agent.host.input.write(`${JSON.stringify({ id: request.id, result: { decision: "deny" } })}\n`);
    await agent.host.waitFor(() => agent.host.state<{ canStop?: boolean }>(sessionId, "control")?.canStop === false, 20_000, "the turn to end");
    await assert.rejects(readFile(join(home.workspace, "asked.txt"), "utf8"), "a declined call never runs");
  } finally {
    await agent.stop();
  }
});

test("self-critique sends violations back once, and the advisor review can block and add concerns", { timeout: 180_000 }, async () => {
  const agent = startAgent();
  try {
    const sessionId = await newSession(agent.host);
    const advisor = await agent.host.command("setAdvisorModel", sessionId, { modelSelection: { providerId: "strong", modelId: "advisor-model" } });
    assert.equal(advisor.status, "accepted", JSON.stringify(advisor));
    const set = await setRouting(agent.host, sessionId, { selfCritique: { maxRounds: 1 }, advisorReview: { mode: "block" } });
    assert.equal(set.status, "accepted", JSON.stringify(set));

    fixture.script.push(
      { kind: "toolCall", id: "call_write_greet", name: "Write", arguments: { file_path: join(home.workspace, "greet.js"), content: "console.log('hi')\n" } },
      { kind: "text", text: "Added greet.js." },
      { kind: "text", text: "Now greet.js prints the name as asked." },
      { kind: "text", text: "Added a test note as the advisor asked." },
    );
    fixture.reviews.selfCritique.push(
      '{"satisfied": false, "violations": ["The user asked to print the name, but greet.js prints a constant."]}',
      '{"satisfied": true, "violations": []}',
      '{"satisfied": true, "violations": []}',
    );
    strong.reviews.advisor.push(
      'Thinking first. {"verdict": "block", "notes": "There is no test for greet.js."}',
      '{"verdict": "ok", "notes": ""}',
    );
    const fixtureTurnsBefore = fixture.turnBodies.length;
    const strongSideBefore = strong.sideBodies.length;
    const fromFrame = await runTurn(agent.host, sessionId, "Write greet.js that prints the user's name");
    // Step 0 (write), step 1 (answer) → self-critique fails → step 2 → critique ok, advisor blocks →
    // step 3 → critique ok, advisor ok.
    assert.equal(fixture.turnBodies.length, fixtureTurnsBefore + 4, "the turn continued twice");
    const bodies = fixture.turnBodies.slice(fixtureTurnsBefore);
    assert.match(lastMessages(bodies[2]), /greet\.js prints a constant/u, "the violation was sent back");
    assert.match(lastMessages(bodies[3]), /There is no test for greet\.js/u, "the advisor's block was sent back");
    const advisorRequests = strong.sideBodies.slice(strongSideBefore).filter((body) => systemText(body).includes("You review the finished turn"));
    assert.equal(advisorRequests.length, 2);
    assert.equal(advisorRequests[0]?.model, "advisor-model");
    assert.ok(!Array.isArray(advisorRequests[0]?.tools) || (advisorRequests[0]!.tools as unknown[]).length === 0);
    assert.match(lastMessages(advisorRequests[0]), /greet\.js/u, "the advisor sees the diff");
    const outcomes = agent.host
      .markers(sessionId, fromFrame)
      .filter((marker) => marker.type === "reviewLoop")
      .map((marker) => `${String(marker.kind)}:${String(marker.outcome)}`);
    assert.deepEqual(outcomes, [
      "self_critique:blocked",
      "self_critique:ok",
      "advisor:blocked",
      "self_critique:ok",
      "advisor:ok",
    ]);
    const advisorMarker = agent.host.markers(sessionId, fromFrame).find((marker) => marker.type === "reviewLoop" && marker.kind === "advisor");
    assert.ok(Math.abs(Number(advisorMarker?.costUsd) - 0.0003) < 1e-12, "priced with the advisor model price (100 in × $2/M + 10 out × $10/M)");

    // A concern ends the turn and reaches the next turn as advice.
    strong.reviews.advisor.push('{"verdict": "concern", "notes": "Consider logging to stderr."}');
    fixture.script.push({ kind: "text", text: "Nothing else to change." });
    await runTurn(agent.host, sessionId, "Anything else?");
    fixture.script.push({ kind: "text", text: "Ok." });
    await runTurn(agent.host, sessionId, "Thanks");
    assert.match(lastMessages(fixture.turnBodies.at(-1)), /Consider logging to stderr\./u, "the concern reached the next turn");
  } finally {
    await agent.stop();
  }
});

test("a failing review request is tried once, never retried by the transport", { timeout: 120_000 }, async () => {
  const agent = startAgent();
  try {
    const sessionId = await newSession(agent.host);
    assert.equal((await setRouting(agent.host, sessionId, { toolCallReview: { scope: "all" } })).status, "accepted");
    fixture.failToolReviews = true;
    fixture.failedToolReviews = 0;
    fixture.script.push(
      { kind: "toolCall", id: "call_read_once", name: "Read", arguments: { file_path: join(home.workspace, "notes.txt") } },
      { kind: "text", text: "Read it." },
    );
    const fromFrame = await runTurn(agent.host, sessionId, "Read the notes");
    assert.equal(fixture.failedToolReviews, 1, "exactly one attempt reached the server");
    const unavailable = agent.host.markers(sessionId, fromFrame).filter((marker) => marker.type === "reviewLoop" && marker.kind === "tool_call");
    assert.deepEqual(unavailable.map((marker) => marker.outcome), ["failed"]);
    assert.match(String(unavailable[0]!.summary), /^Tool-call review unavailable: /u);
  } finally {
    fixture.failToolReviews = false;
    await agent.stop();
  }
});

test("a call whose paths the tool-call review could only see rewritten asks the user; no review model is called", { timeout: 120_000 }, async () => {
  const agent = startAgent();
  try {
    const sessionId = await newSession(agent.host);
    assert.equal((await setRouting(agent.host, sessionId, { toolCallReview: { scope: "all" } })).status, "accepted");
    fixture.script.push(
      { kind: "toolCall", id: "call_write_other_home", name: "Write", arguments: { file_path: join(home.workspace, "paths.txt"), content: "see /Users/someone-else/notes\n" } },
      { kind: "text", text: "Done." },
    );
    const reviewsBefore = fixture.sideBodies.filter((body) => systemText(body).includes("You review one tool call")).length;
    const asksBefore = agent.host.permissionRequests.length;
    await agent.host.command("sendText", sessionId, { text: "Write the paths file" });
    await agent.host.waitFor(
      () => agent.host.permissionRequests.slice(asksBefore).some((request) => (request.params as { toolName?: string }).toolName === "Write"),
      20_000,
      "the approval prompt (yolo mode would otherwise run it)",
    );
    const reviewsAfter = fixture.sideBodies.filter((body) => systemText(body).includes("You review one tool call")).length;
    assert.equal(reviewsAfter, reviewsBefore, "no tool-call review request was made");
    const request = agent.host.permissionRequests.slice(asksBefore).find((candidate) => (candidate.params as { toolName?: string }).toolName === "Write")!;
    agent.host.input.write(`${JSON.stringify({ id: request.id, result: { decision: "deny" } })}\n`);
    await agent.host.waitFor(() => agent.host.state<{ canStop?: boolean }>(sessionId, "control")?.canStop === false, 20_000, "the turn to end");
  } finally {
    await agent.stop();
  }
});

test("an advisor review without an advisor model is announced as skipped", { timeout: 120_000 }, async () => {
  const agent = startAgent();
  try {
    const sessionId = await newSession(agent.host);
    assert.equal((await agent.host.command("setAdvisorModel", sessionId, { modelSelection: { providerId: "strong", modelId: "advisor-model" } })).status, "accepted");
    assert.equal((await setRouting(agent.host, sessionId, { advisorReview: { mode: "concerns" } })).status, "accepted");
    assert.equal((await agent.host.command("setAdvisorModel", sessionId, { modelSelection: null })).status, "accepted");
    const advisorBefore = strong.sideBodies.length;
    const fromFrame = await runTurn(agent.host, sessionId, "Anything?");
    assert.equal(strong.sideBodies.length, advisorBefore, "no advisor request");
    const skipped = agent.host.markers(sessionId, fromFrame).filter((marker) => marker.type === "reviewLoop" && marker.kind === "advisor");
    assert.deepEqual(skipped.map((marker) => marker.outcome), ["skipped"]);
    assert.match(String(skipped[0]!.summary), /no advisor model/u);
  } finally {
    await agent.stop();
  }
});

test("secrets in a turn's diff never reach the self-critique or advisor request", { timeout: 120_000 }, async () => {
  const agent = startAgent();
  try {
    const sessionId = await newSession(agent.host);
    assert.equal((await agent.host.command("setAdvisorModel", sessionId, { modelSelection: { providerId: "strong", modelId: "advisor-model" } })).status, "accepted");
    assert.equal((await setRouting(agent.host, sessionId, { selfCritique: { maxRounds: 1 }, advisorReview: { mode: "concerns" } })).status, "accepted");
    fixture.script.push(
      {
        kind: "toolCall",
        id: "call_write_env",
        name: "Write",
        arguments: { file_path: join(home.workspace, "config.json"), content: '{\n  "client_secret": "s3cr3tvalue123",\n  "password": "opensesame99"\n}\n' },
      },
      { kind: "text", text: "Wrote config.json." },
    );
    const fixtureSide = fixture.sideBodies.length;
    const strongSide = strong.sideBodies.length;
    await runTurn(agent.host, sessionId, "Write the config");
    const sent = [...fixture.sideBodies.slice(fixtureSide), ...strong.sideBodies.slice(strongSide)].map((body) => JSON.stringify(body.messages));
    assert.ok(sent.some((text) => text.includes("config.json")), "the diff was reviewed");
    for (const text of sent) {
      assert.doesNotMatch(text, /s3cr3tvalue123|opensesame99/u);
    }
  } finally {
    await agent.stop();
  }
});

test("a private !! command never reaches the self-critique, advisor or tool-call review", { timeout: 120_000 }, async () => {
  // specs/composer-context-references.md, "Private shell messages": the reviewers read the transcript
  // through the model-visible accessor. The private command is the task's first message, which the
  // advisor and self-critique would otherwise quote as "the user's first request".
  const agent = startAgent();
  try {
    const ack = await agent.host.command("createSession", null, { workspaceId: home.workspace, config: { mode: "yolo" } });
    const sessionId = (ack.result as { sessionId: string }).sessionId;
    await subscribe(agent.host, sessionId);
    const turnsBefore = turnRequestCount();
    await agent.host.command("sendText", sessionId, { text: "!!printf PRIV%s MARKER" });
    await agent.host.waitFor(() => JSON.stringify(agent.host.frames).includes("PRIVMARKER"), 20_000, "the private command output");
    await agent.host.waitFor(() => agent.host.state<{ canStop?: boolean }>(sessionId, "control")?.canStop === false, 20_000, "the command to finish");
    assert.equal(turnRequestCount(), turnsBefore, "the private command made no model request");
    assert.equal((await agent.host.command("setAdvisorModel", sessionId, { modelSelection: { providerId: "strong", modelId: "advisor-model" } })).status, "accepted");
    const set = await setRouting(agent.host, sessionId, { selfCritique: { maxRounds: 1 }, advisorReview: { mode: "concerns" }, toolCallReview: { scope: "all" } });
    assert.equal(set.status, "accepted", JSON.stringify(set));
    // A second private command while every helper is on (tool-call review, self-critique, advisor).
    const framesBefore = agent.host.frames.length;
    await agent.host.command("sendText", sessionId, { text: "!!printf PRIV%s MARKER2" });
    await agent.host.waitFor(() => JSON.stringify(agent.host.frames.slice(framesBefore)).includes("PRIVMARKER2"), 20_000, "the second private command output");
    await agent.host.waitFor(() => agent.host.state<{ canStop?: boolean }>(sessionId, "control")?.canStop === false, 20_000, "the second command to finish");
    assert.equal(turnRequestCount(), turnsBefore, "the private commands made no model request");
    fixture.script.push(
      { kind: "toolCall", id: "call_write_private_check", name: "Write", arguments: { file_path: join(home.workspace, "reviewed.txt"), content: "ok\n" } },
      { kind: "text", text: "Wrote reviewed.txt." },
    );
    const fixtureSide = fixture.sideBodies.length;
    const strongSide = strong.sideBodies.length;
    await runTurn(agent.host, sessionId, "Write reviewed.txt");
    const sent = [...fixture.sideBodies.slice(fixtureSide), ...strong.sideBodies.slice(strongSide)];
    const kinds = sent.map((body) => systemText(body));
    assert.ok(kinds.some((text) => text.includes("You check your own change")), "self-critique ran");
    assert.ok(kinds.some((text) => text.includes("You review one tool call")), "tool-call review ran");
    assert.ok(kinds.some((text) => text.includes("You review the finished turn")), "the advisor review ran");
    for (const body of sent) assert.doesNotMatch(JSON.stringify(body.messages), /PRIVMARKER|printf PRIV/u);
    for (const body of [...fixture.turnBodies, ...strong.turnBodies]) assert.doesNotMatch(JSON.stringify(body.messages), /PRIVMARKER|printf PRIV/u);
  } finally {
    await agent.stop();
  }
});

// ── Confidence parts (specs/confidence-aware-handoff.md, specs/confidence-step-pruning.md) ──

const UNSURE = "Maybe it is the lock file or perhaps the cache or something else entirely";
const SURE = "The build fails because the lock file pins an old compiler version";

type Receipt = { action: string; estimate?: number; confidence?: number; calibrated: boolean; evidence: number; toModel?: { modelId: string } };

function receipts(host: FakeHost, sessionId: string): Receipt[] {
  return host.state<{ taskRouting?: { confidenceReceipts?: Receipt[] } }>(sessionId, "config")?.taskRouting?.confidenceReceipts ?? [];
}

test("an unsure step hands the turn to the handoff model; a sure one is kept; receipts persist", { timeout: 180_000 }, async () => {
  const dataRoot = join(home.home, ".orvlet");
  await rm(join(dataRoot, "calibration"), { recursive: true, force: true });
  const first = startAgent();
  let sessionId = "";
  try {
    sessionId = await newSession(first.host);
    assert.ok(fixture.turnBodies.every((body) => !("logprobs" in body)), "no log-probabilities without a confidence part");
    const set = await setRouting(first.host, sessionId, { confidenceHandoff: { model: { providerId: "strong", modelId: "lead-model" }, threshold: 0.5 } });
    assert.equal(set.status, "accepted", JSON.stringify(set));

    fixture.script.push({ kind: "text", text: UNSURE, logprob: -2.5 });
    strong.script.push({ kind: "text", text: SURE });
    const strongBefore = strong.turnBodies.length;
    const fromFrame = await runTurn(first.host, sessionId, "Why does the build fail?");
    assert.equal(fixture.turnBodies.at(-1)?.logprobs, true, "the step asked for token log-probabilities");
    assert.equal(strong.turnBodies.length, strongBefore + 1, "the step ran again on the handoff model");
    assert.equal(strong.turnBodies.at(-1)?.model, "lead-model");
    assert.doesNotMatch(lastMessages(strong.turnBodies.at(-1)), /Maybe it is the lock file/u, "the unsure text was discarded");
    const markers = first.host.markers(sessionId, fromFrame);
    assert.ok(markers.some((marker) => marker.type === "modelRouted" && marker.rule === "confidence" && marker.toModel === "lead-model"));
    const notice = markers.find((marker) => marker.type === "reviewLoop" && marker.kind === "confidence");
    assert.match(String(notice?.summary), /Handed off from fixture-model: 0\.08 < 0\.50 \(uncalibrated; token confidence 0\.08\) → lead-model/u);
    const handoff = receipts(first.host, sessionId);
    assert.equal(handoff.length, 1);
    assert.equal(handoff[0]!.action, "handoff");
    assert.equal(handoff[0]!.toModel?.modelId, "lead-model");
    assert.ok(Math.abs(handoff[0]!.confidence! - Math.exp(-2.5)) < 1e-9);
    assert.equal(handoff[0]!.calibrated, false);

    // A sure answer is kept on the task's model, and the next turn starts on it again.
    fixture.script.push({ kind: "text", text: SURE, logprob: -0.05 });
    const strongAfter = strong.turnBodies.length;
    await runTurn(first.host, sessionId, "And now?");
    assert.equal(strong.turnBodies.length, strongAfter, "no handoff for a confident step");
    assert.equal(receipts(first.host, sessionId).length, 1);

    // A provider that returns no log-probabilities gives no signal: kept, reported once.
    fixture.script.push({ kind: "text", text: SURE });
    await runTurn(first.host, sessionId, "Once more");
    assert.deepEqual(receipts(first.host, sessionId).map((receipt) => receipt.action), ["handoff", "noSignal"]);
  } finally {
    await first.stop();
  }

  // Receipts are part of the persisted routing state.
  const second = startAgent();
  try {
    await subscribe(second.host, sessionId);
    await second.host.waitFor(() => second.host.state(sessionId, "config") !== undefined, 15_000, "the snapshot");
    assert.deepEqual(receipts(second.host, sessionId).map((receipt) => receipt.action), ["handoff", "noSignal"]);
  } finally {
    await second.stop();
  }
});

test("pruning samples an unsure step again on the same model; retries are bounded", { timeout: 120_000 }, async () => {
  const agent = startAgent();
  try {
    const sessionId = await newSession(agent.host);
    const set = await setRouting(agent.host, sessionId, { confidencePruning: { threshold: 0.5, maxRetries: 1 } });
    assert.equal(set.status, "accepted", JSON.stringify(set));
    fixture.script.push({ kind: "text", text: UNSURE, logprob: -2 }, { kind: "text", text: SURE, logprob: -0.1 });
    const before = fixture.turnBodies.length;
    const fromFrame = await runTurn(agent.host, sessionId, "Why does the build fail?");
    assert.equal(fixture.turnBodies.length, before + 2, "the step was sampled again on the same model");
    assert.doesNotMatch(lastMessages(fixture.turnBodies.at(-1)), /Maybe it is the lock file/u, "the pruned text never reaches the history");
    const notice = agent.host.markers(sessionId, fromFrame).find((marker) => marker.type === "reviewLoop" && marker.kind === "confidence");
    assert.match(String(notice?.summary), /^Pruned an unsure step of fixture-model: 0\.14 < 0\.50/u);
    assert.deepEqual(receipts(agent.host, sessionId).map((receipt) => receipt.action), ["prune"]);

    // With every sample unsure, the retry is used once and the second answer is kept.
    fixture.script.push({ kind: "text", text: UNSURE, logprob: -2 }, { kind: "text", text: `${UNSURE} again`, logprob: -2 });
    const again = fixture.turnBodies.length;
    await runTurn(agent.host, sessionId, "Try again");
    assert.equal(fixture.turnBodies.length, again + 2);
    assert.deepEqual(receipts(agent.host, sessionId).map((receipt) => receipt.action), ["prune", "prune"]);
  } finally {
    await agent.stop();
  }
});

test("advisor verdicts calibrate the confidence, and a calibrated estimate decides the handoff", { timeout: 180_000 }, async () => {
  const dataRoot = join(home.home, ".orvlet");
  const fixtureModel = { providerId: "fixture", modelId: "fixture-model" };
  await rm(join(dataRoot, "calibration"), { recursive: true, force: true });
  const agent = startAgent();
  try {
    const sessionId = await newSession(agent.host);
    const advisor = await agent.host.command("setAdvisorModel", sessionId, { modelSelection: { providerId: "strong", modelId: "advisor-model" } });
    assert.equal(advisor.status, "accepted", JSON.stringify(advisor));
    // A high threshold for pruning keeps nothing from being handed off here; pruning is off.
    const set = await setRouting(agent.host, sessionId, {
      advisorReview: { mode: "concerns" },
      confidenceHandoff: { model: { providerId: "strong", modelId: "lead-model" }, threshold: 0.05 },
    });
    assert.equal(set.status, "accepted", JSON.stringify(set));
    fixture.script.push({ kind: "text", text: SURE, logprob: -0.2 });
    strong.reviews.advisor.push('{"verdict": "ok", "notes": ""}');
    await runTurn(agent.host, sessionId, "Why does the build fail?");
    const entries = await readCalibration(dataRoot, fixtureModel);
    assert.equal(entries.length, 1);
    assert.ok(Math.abs(entries[0]!.confidence - Math.exp(-0.2)) < 1e-9);
    assert.equal(entries[0]!.ok, true);
    const fileText = await readFile(calibrationFilePath(dataRoot, fixtureModel), "utf8");
    assert.doesNotMatch(fileText, /lock file|build/u, "numbers only");

    // Evidence says this model's low-probability answers are usually accepted: 24 accepted of 25
    // in the 0.0–0.1 bin. A raw 0.08 is then no reason to hand off at 0.5.
    const history = Array.from({ length: 25 }, (_, index) => JSON.stringify({ at: index, confidence: 0.05, ok: index !== 0 }));
    await mkdir(join(dataRoot, "calibration"), { recursive: true });
    await writeFile(calibrationFilePath(dataRoot, fixtureModel), `${history.join("\n")}\n`);
    const raised = await setRouting(agent.host, sessionId, {
      advisorReview: { mode: "concerns" },
      confidenceHandoff: { model: { providerId: "strong", modelId: "lead-model" }, threshold: 0.5 },
    });
    assert.equal(raised.status, "accepted");
    fixture.script.push({ kind: "text", text: UNSURE, logprob: -2.5 });
    strong.reviews.advisor.push('{"verdict": "ok", "notes": ""}');
    const strongBefore = strong.turnBodies.length;
    await runTurn(agent.host, sessionId, "Sure?");
    assert.equal(strong.turnBodies.length, strongBefore, "the calibrated estimate (25/27) keeps the step");
    assert.equal(receipts(agent.host, sessionId).filter((receipt) => receipt.action === "handoff").length, 0);
    assert.equal((await readCalibration(dataRoot, fixtureModel)).length, 26, "the new verdict was added");
  } finally {
    await agent.stop();
  }
});
