// Test harness: a fake desktop Local Host that drives the real Orvlet protocol agent over in-memory
// NDJSON, and a scripted OpenAI-compatible model on 127.0.0.1 whose answers a responder chooses from
// each request. Everything runs in an isolated home (acp-harness createAcpHome).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { PassThrough } from "node:stream";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.ts";
import { createAcpHome, type AcpHome } from "./acp-harness.ts";
import { writeSseErrorStep } from "./v4-sse-error-step.ts";

export type ModelStep =
  /** `streamDelaysMs`: stream the text one character per delta, waiting that long before each. */
  | { text: string; streamDelaysMs?: number[]; /** "length" is a reply cut off at the output limit (default "stop"). */ finishReason?: "stop" | "length" }
  /** `sseError`: HTTP 200 and an SSE stream whose first event is a provider error (for example `server_is_overloaded`). */
  | { toolCall: { name: string; arguments: Record<string, unknown> } } | { sseError: { code: string; message: string; type?: string } };

export type ModelResponder = (body: Record<string, unknown>, index: number) => ModelStep | Promise<ModelStep>;

export interface ScriptedModel {
  port: number;
  /** Agent-turn requests (those that offer tools), in arrival order. */
  turnRequests: Record<string, unknown>[];
  /** Every chat completion request (turns, titles and other side requests), in arrival order. */
  requests: Record<string, unknown>[];
  /** Orvlet Engine control requests (`/orvlet/...`), in arrival order, with the headers they carried. */
  engineRequests: Array<{ method: string; path: string; authorization: string | undefined; body: Record<string, unknown> }>;
  close(): Promise<void>;
}

export async function startScriptedModel(
  responder: ModelResponder,
  options: {
    reportPromptTokensFromBody?: boolean;
    /** Answers requests that offer no tools (titles, reviewers); undefined keeps "Fixture title". */
    auxiliaryResponder?: (body: Record<string, unknown>) => string | undefined;
    sideResponder?: ModelResponder;
    /** The answer to a request that offers no tools (titles, workspace/generateText). */
    sideText?: (body: Record<string, unknown>) => string;
    /** The `model` every answer reports (llama-server reports its GGUF path); default "fixture-model". */
    reportedModel?: string;
  } = {},
): Promise<ScriptedModel> {
  const turnRequests: Record<string, unknown>[] = [];
  const requests: Record<string, unknown>[] = [];
  const engineRequests: ScriptedModel["engineRequests"] = [];
  let callId = 0;
  const base = { id: "fixture", created: 1, model: options.reportedModel ?? "fixture-model", object: "chat.completion.chunk" };
  const server: Server = createServer((request, response) => {
    void handle(request, response).catch(() => response.destroy());
  });
  async function handle(request: IncomingMessage, response: ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const rawBody = Buffer.concat(chunks).toString("utf8");
    const body = JSON.parse(rawBody || "{}") as Record<string, unknown>;
    // Optionally report a prompt size that follows the request (about four characters a token).
    const promptTokens = options.reportPromptTokensFromBody ? Math.ceil(rawBody.length / 4) : 10;
    if (String(request.url).startsWith("/orvlet/")) {
      engineRequests.push({
        method: String(request.method),
        path: String(request.url),
        authorization: request.headers.authorization,
        body,
      });
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          object: "orvlet.cache_wipe",
          memory: { kept_entries_dropped: 1, kept_tokens_dropped: 8, retained_bytes_before: 100, retained_bytes_after: 0, overwritten: false },
          disk: { files: 0, bytes: 0, verified_zero: 0, failed: 0, scratch_files: 0, overwritten_and_verified: true },
        }),
      );
      return;
    }
    if (!String(request.url).includes("/chat/completions")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ object: "list", data: [{ id: "fixture-model", object: "model" }] }));
      return;
    }
    requests.push(body);
    const offersTools = Array.isArray(body.tools) && body.tools.length > 0;
    let step: ModelStep = { text: options.sideText?.(body) ?? ((!offersTools && options.auxiliaryResponder?.(body)) || "Fixture title") };
    if (offersTools) {
      turnRequests.push(body);
      step = await responder(body, turnRequests.length - 1);
    } else if (options.sideResponder) {
      // Requests without tools (titles, workspace/generateText) answered by the test.
      step = await options.sideResponder(body, requests.length - 1);
    }
    if ("sseError" in step) return writeSseErrorStep(response, Boolean(body.stream), step.sseError);
    if (!body.stream) {
      // Non-streaming requests (for example the memory-extraction agent) get tool calls too.
      const message =
        "text" in step
          ? { role: "assistant", content: step.text }
          : {
              role: "assistant",
              content: "",
              tool_calls: [
                {
                  id: `call_${(callId += 1)}`,
                  type: "function",
                  function: { name: step.toolCall.name, arguments: JSON.stringify(step.toolCall.arguments) },
                },
              ],
            };
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          ...base,
          object: "chat.completion",
          choices: [{ index: 0, message, finish_reason: "text" in step ? "stop" : "tool_calls" }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    const send = (delta: Record<string, unknown>, finish: string | null = null) =>
      response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    if ("text" in step && step.streamDelaysMs) {
      const characters = [...step.text];
      for (const [index, character] of characters.entries()) {
        const delay = step.streamDelaysMs[index] ?? 0;
        if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
        send(index === 0 ? { role: "assistant", content: character } : { content: character });
      }
      send({}, "stop");
    } else if ("text" in step) {
      send({ role: "assistant", content: step.text });
      send({}, step.finishReason ?? "stop");
    } else {
      callId += 1;
      send({
        role: "assistant",
        tool_calls: [
          {
            index: 0,
            id: `call_${callId}`,
            type: "function",
            function: { name: step.toolCall.name, arguments: JSON.stringify(step.toolCall.arguments) },
          },
        ],
      });
      send({}, "tool_calls");
    }
    response.write(
      `data: ${JSON.stringify({ ...base, choices: [], usage: { prompt_tokens: promptTokens, completion_tokens: 5, total_tokens: promptTokens + 5 } })}\n\n`,
    );
    response.end("data: [DONE]\n\n");
  }
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  return {
    port: address.port,
    turnRequests,
    requests,
    engineRequests,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

type Message = Record<string, unknown> & { id?: number | string; method?: string };

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return typeof (value as { then?: unknown } | null | undefined)?.then === "function";
}

/** `{ code, message, data? }` from a rejected responder; anything else is an internal error (-32603). */
function toJsonRpcError(error: unknown): { code: number; message: string; data?: unknown } {
  const candidate = error as { code?: unknown; message?: unknown; data?: unknown } | null | undefined;
  return {
    code: typeof candidate?.code === "number" ? candidate.code : -32603,
    message: typeof candidate?.message === "string" ? candidate.message : String(error),
    ...(candidate?.data !== undefined ? { data: candidate.data } : {}),
  };
}

/** The desktop Local Host side of the stdio connection. */
export class FakeHost {
  readonly input = new PassThrough();
  readonly output = new PassThrough();
  readonly frames: Array<Record<string, unknown>> = [];
  readonly serverRequests: Message[] = [];
  /** Agent → Host notifications other than conversation frames, in arrival order. */
  readonly notifications: Message[] = [];
  readonly clientId = randomUUID();
  /** Called with each `v4/conversation/frame` notification's params as it arrives. */
  readonly frameListeners = new Set<(wire: Record<string, unknown>) => void>();
  /** Agent requests with these methods are recorded and never answered. */
  readonly heldServerRequestMethods = new Set<string>();
  /** The Host's answer to `session/requestRuntimePreferences` (for example `memoryEnabled: true`). */
  runtimePreferences: Record<string, unknown> = { nativeSearchEnhancementsEnabled: false };
  /**
   * Answers for other agent → Host requests by method (default `{}`). A responder may return a
   * promise: its value is the result, and a rejection with `{ code, message, data? }` the error.
   */
  readonly serverResponders = new Map<string, (params: unknown) => unknown>();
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
      for (const listener of this.frameListeners) listener(message.params as Record<string, unknown>);
      return;
    }
    if (typeof message.method === "string" && message.id !== undefined) {
      this.serverRequests.push(message);
      // A request the user has not answered yet (for example an approval) stays pending.
      if (this.heldServerRequestMethods.has(message.method)) return;
      const responder = this.serverResponders.get(message.method);
      const result = responder
        ? responder(message.params)
        : message.method === "session/requestRuntimePreferences"
          ? this.runtimePreferences
          : {};
      if (isPromiseLike(result)) {
        // An asynchronous responder (for example the real Host handler of a request) answers when it
        // settles; a rejection answers the JSON-RPC error it carries.
        void Promise.resolve(result).then(
          (value) => this.answer({ id: message.id, result: value }),
          (error: unknown) => this.answer({ id: message.id, error: toJsonRpcError(error) }),
        );
        return;
      }
      this.input.write(`${JSON.stringify({ id: message.id, result })}\n`);
      return;
    }
    if (typeof message.method === "string") {
      this.notifications.push(message);
      return;
    }
    if (message.id === undefined || message.id === null) return;
    this.waiting.get(message.id)?.(message);
    this.waiting.delete(message.id);
  }

  /** A late answer after the agent's input closed is dropped (the agent is gone). */
  private answer(response: Record<string, unknown>): void {
    if (this.input.writableEnded) return;
    this.input.write(`${JSON.stringify(response)}\n`);
  }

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

  async command(
    type: string,
    sessionId: string | null,
    payload: Record<string, unknown>,
    envelope: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    const response = await this.call("v4/command", {
      commandId: randomUUID(),
      clientId: this.clientId,
      sessionId,
      type,
      payload,
      issuedAt: Date.now(),
      ...envelope,
    });
    assert.equal(response.error, undefined, JSON.stringify(response.error));
    return response.result as Record<string, unknown>;
  }

  async subscribe(sessionId: string): Promise<void> {
    const subscribed = await this.call("v4/conversation/subscribe", {
      topic: `conversation/${sessionId}`,
      connectionId: `test-connection-${randomUUID()}`,
      clientMode: "desktop-continuous",
    });
    assert.equal(subscribed.error, undefined, JSON.stringify(subscribed.error));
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
      for (const delta of (payload.deltas ?? []) as Array<Record<string, unknown>>) {
        const patch = (delta as { patch?: { control?: Record<string, unknown> } }).patch;
        if (delta.op === "state.updated" && patch?.control) control = { ...control, ...patch.control };
      }
    }
    return control;
  }

  /** Rows of the latest conversation snapshot with later row deltas applied, in row order. */
  rows(sessionId: string): Array<Record<string, unknown>> {
    const byId = new Map<number, Record<string, unknown>>();
    for (const wire of this.frames) {
      if (wire.topic !== `conversation/${sessionId}`) continue;
      const payload = (wire as { frame?: { payload?: Record<string, unknown> } }).frame?.payload;
      if (!payload) continue;
      if (payload.kind === "snapshot") {
        byId.clear();
        const snapshot = payload.snapshot as { rows?: { window?: Array<Record<string, unknown>> } } | undefined;
        for (const row of snapshot?.rows?.window ?? []) byId.set(Number(row.rowId), row);
      }
      for (const delta of (payload.deltas ?? []) as Array<Record<string, unknown>>) {
        const row = delta.row as Record<string, unknown> | undefined;
        if ((delta.op === "row.upserted" || delta.op === "row.appended") && row) byId.set(Number(row.rowId), row);
        if (delta.op === "row.removed") {
          for (const id of [...byId.keys()]) if (id >= Number(delta.fromRowId)) byId.delete(id);
        }
      }
    }
    return [...byId.entries()].sort(([left], [right]) => left - right).map(([, row]) => row);
  }

  async waitFor(predicate: () => boolean, timeoutMs: number, what: string): Promise<void> {
    const started = Date.now();
    while (!predicate()) {
      if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for ${what}`);
      await new Promise((done) => setTimeout(done, 20));
    }
  }

  /** Waits until the conversation has an assistant row with this text and is no longer running. */
  async waitForAnswer(sessionId: string, text: string, timeoutMs = 20_000): Promise<void> {
    await this.waitFor(
      () =>
        this.rows(sessionId).some((row) => row.kind === "assistantText" && row.text === text && row.state === "complete") &&
        this.control(sessionId)?.phase !== "running",
      timeoutMs,
      `the answer "${text}" in ${sessionId}`,
    );
  }
}

export interface ProtocolAgentHarness {
  home: AcpHome;
  host: FakeHost;
  model: ScriptedModel;
  close(): Promise<void>;
}

/** `modelProperties` are the fixture model's settings (for example `{ promptProfile: "full" }` offers every tool). */
export async function startProtocolAgent(
  responder: ModelResponder,
  options: {
    modelProperties?: Record<string, unknown>;
    reportPromptTokensFromBody?: boolean;
    auxiliaryResponder?: (body: Record<string, unknown>) => string | undefined;
    templateId?: string;
    sideResponder?: ModelResponder;
    /** Runs after the isolated home exists and before the agent starts (for example to write hooks). */
    prepareHome?: (home: AcpHome) => Promise<void>;
    extraModelIds?: string[];
    sideText?: (body: Record<string, unknown>) => string;
    apiExtra?: Record<string, unknown>;
    extraModelProperties?: Record<string, Record<string, unknown>>;
    providerId?: string;
    reportedModel?: string;
  } = {},
): Promise<ProtocolAgentHarness> {
  const model = await startScriptedModel(responder, {
    ...(options.reportedModel ? { reportedModel: options.reportedModel } : {}),
    ...(options.reportPromptTokensFromBody ? { reportPromptTokensFromBody: true } : {}),
    ...(options.auxiliaryResponder ? { auxiliaryResponder: options.auxiliaryResponder } : {}),
    ...(options.sideResponder ? { sideResponder: options.sideResponder } : {}),
    ...(options.sideText ? { sideText: options.sideText } : {}),
  });
  const home = await createAcpHome(model.port, undefined, {
    ...(options.modelProperties ? { modelProperties: options.modelProperties } : {}),
    ...(options.templateId ? { templateId: options.templateId } : {}),
    ...(options.providerId ? { providerId: options.providerId } : {}),
    ...(options.extraModelIds ? { extraModelIds: options.extraModelIds } : {}),
    ...(options.apiExtra ? { apiExtra: options.apiExtra } : {}),
    ...(options.extraModelProperties ? { extraModelProperties: options.extraModelProperties } : {}),
  });
  await options.prepareHome?.(home);
  const host = new FakeHost();
  const agent = runOrvletProtocolAgent({
    cwd: home.workspace,
    env: home.env,
    input: host.input,
    output: host.output,
    presentationSurface: "orvlet_desktop",
    version: "test",
  });
  return {
    home,
    host,
    model,
    close: async () => {
      host.input.end();
      await agent.catch(() => undefined);
      await model.close();
      await home.cleanup();
    },
  };
}

/** Text of every message the model received in one request. */
export function requestText(body: Record<string, unknown>): string {
  return JSON.stringify(body.messages ?? []);
}
