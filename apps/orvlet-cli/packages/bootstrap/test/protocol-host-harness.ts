// Shared by protocol end-to-end tests: a scripted OpenAI-compatible model on 127.0.0.1 that records
// requests with tools, and a fake desktop Host that drives the real Orvlet protocol agent over
// in-memory NDJSON (v4 commands, conversation frames, runtime-preference answers).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { PassThrough } from "node:stream";

export type Step =
  /** `logprob`: each part is streamed as one token with this log-probability (specs/loop-monitor.md). */
  | { kind: "deltas"; parts: string[]; logprob?: number }
  | { kind: "toolCall"; id: string; name: string; arguments: Record<string, unknown> };

export interface RecordedRequest {
  messages: Array<{ role: string; content: unknown }>;
  tools: string[];
  /** The request's `logprobs` field, when it had one. */
  logprobs?: unknown;
}

export interface Model {
  port: number;
  script: Step[];
  requests: RecordedRequest[];
  close(): Promise<void>;
}

export const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((part) => (part && typeof part === "object" && "text" in part ? String(part.text) : "")).join("")
      : "";

export async function startModel(): Promise<Model> {
  const model: Model = {
    port: 0,
    script: [],
    requests: [],
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
  const base = { id: "fixture", created: 1, model: "fixture-model", object: "chat.completion.chunk" };
  const server: Server = createServer((request, response) => {
    void handle(request, response).catch(() => response.destroy());
  });
  async function handle(request: IncomingMessage, response: ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    const tools: string[] = Array.isArray(body.tools) ? body.tools.map((tool: { function?: { name?: string } }) => tool.function?.name ?? "") : [];
    // Title generation is the only non-streamed request. A streamed request without tools is a real
    // step: the compaction summary drops its tools above 100 (compact-active-model.ts), and classifying
    // it as a title by "no tools" once hid the compaction request from `requests` (2026-10-20).
    if (!body.stream) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          ...base,
          object: "chat.completion",
          choices: [{ index: 0, message: { role: "assistant", content: "Fixture title" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
      return;
    }
    model.requests.push({ messages: body.messages ?? [], tools, ...("logprobs" in body ? { logprobs: body.logprobs } : {}) });
    const step = model.script.shift() ?? { kind: "deltas", parts: ["Done."] };
    const send = (delta: Record<string, unknown>, finish: string | null = null) =>
      response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.flushHeaders();
    let open = true;
    request.socket.once("close", () => (open = false));
    if (step.kind === "deltas") {
      for (const part of step.parts) {
        if (!open) return;
        if (step.logprob === undefined) send({ role: "assistant", content: part });
        else
          response.write(
            `data: ${JSON.stringify({
              ...base,
              choices: [
                {
                  index: 0,
                  delta: { role: "assistant", content: part },
                  logprobs: { content: [{ token: part, logprob: step.logprob, bytes: null, top_logprobs: [] }] },
                  finish_reason: null,
                },
              ],
            })}\n\n`,
          );
        await new Promise((done) => setTimeout(done, 30));
      }
      send({}, "stop");
    } else {
      send({
        role: "assistant",
        tool_calls: [{ index: 0, id: step.id, type: "function", function: { name: step.name, arguments: JSON.stringify(step.arguments) } }],
      });
      send({}, "tool_calls");
    }
    if (!open) return;
    response.write(`data: ${JSON.stringify({ ...base, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`);
    response.end("data: [DONE]\n\n");
  }
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  model.port = address.port;
  return model;
}

export type Message = Record<string, unknown> & { id?: number | string; method?: string };
export type Row = Record<string, unknown> & { rowId: number; kind: string };

export class FakeHost {
  readonly input = new PassThrough();
  readonly output = new PassThrough();
  readonly frames: Array<Record<string, unknown>> = [];
  readonly clientId = randomUUID();
  private buffer = "";
  private nextId = 1;
  private readonly waiting = new Map<number | string, (message: Message) => void>();

  constructor(private readonly onRequest?: (message: Message) => Promise<unknown>) {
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
      if (this.onRequest) {
        void this.onRequest(message).then(
          (result) => this.input.write(`${JSON.stringify({ id: message.id, result })}\n`),
          () => this.input.write(`${JSON.stringify({ id: message.id, error: { code: -32004, message: "Fixture request refused" } })}\n`),
        );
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

  async command(type: string, sessionId: string | null, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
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

  private payloads(sessionId: string): Array<Record<string, unknown>> {
    return this.frames
      .filter((wire) => wire.topic === `conversation/${sessionId}`)
      .map((wire) => (wire as { frame?: { payload?: Record<string, unknown> } }).frame?.payload)
      .filter((payload): payload is Record<string, unknown> => Boolean(payload));
  }

  control(sessionId: string): Record<string, unknown> | undefined {
    let control: Record<string, unknown> | undefined;
    for (const payload of this.payloads(sessionId)) {
      const snapshot = payload.snapshot as { control?: Record<string, unknown> } | undefined;
      if (payload.kind === "snapshot" && snapshot?.control) control = { ...snapshot.control };
      for (const delta of (payload.deltas ?? []) as Array<Record<string, unknown>>) {
        const patch = (delta as { patch?: { control?: Record<string, unknown> } }).patch;
        if (delta.op === "state.updated" && patch?.control) control = { ...control, ...patch.control };
      }
    }
    return control;
  }

  /** Rows folded from snapshots and row deltas. */
  rows(sessionId: string): Row[] {
    const rows = new Map<number, Row>();
    for (const payload of this.payloads(sessionId)) {
      const snapshot = payload.snapshot as { rows?: { window?: Row[] } } | undefined;
      if (payload.kind === "snapshot" && snapshot?.rows?.window) {
        rows.clear();
        for (const row of snapshot.rows.window) rows.set(row.rowId, { ...row });
      }
      for (const delta of (payload.deltas ?? []) as Array<Record<string, unknown>>) {
        if (delta.op === "row.appended" || delta.op === "row.upserted") {
          const row = delta.row as Row;
          rows.set(row.rowId, { ...row });
        } else if (delta.op === "row.delta") {
          const row = rows.get(delta.rowId as number);
          const path = String(delta.path);
          if (row) row[path] = `${String(row[path] ?? "")}${String(delta.append)}`;
        } else if (delta.op === "row.removed") {
          for (const rowId of [...rows.keys()]) if (rowId >= (delta.fromRowId as number)) rows.delete(rowId);
        }
      }
    }
    return [...rows.values()].toSorted((left, right) => left.rowId - right.rowId);
  }

  async waitFor(predicate: () => boolean, timeoutMs: number, what: string): Promise<void> {
    const started = Date.now();
    while (!predicate()) {
      if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for ${what}`);
      await new Promise((done) => setTimeout(done, 20));
    }
  }
}
