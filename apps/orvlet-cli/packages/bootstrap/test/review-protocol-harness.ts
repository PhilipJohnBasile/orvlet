// Test harness for workspace review requests (rows 1655, 1666): a scripted OpenAI-compatible model
// on 127.0.0.1 whose answer to a reviewer request is chosen per test, and a minimal Host speaking
// the agent protocol over in-memory stdio to the real protocol agent.
import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { PassThrough } from "node:stream";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.ts";

export interface ScriptedModel {
  port: number;
  /** System prompts of the reviewer requests, in order. */
  systems: string[];
  /** Full request bodies of the reviewer requests. */
  bodies: Array<Record<string, unknown>>;
  /** The answer for reviewer requests (a function receives the request body). */
  answer: string | ((body: Record<string, unknown>) => string);
  close(): Promise<void>;
}

export async function startScriptedModel(isReviewer: (system: string) => boolean): Promise<ScriptedModel> {
  const model: ScriptedModel = { port: 0, systems: [], bodies: [], answer: "", close: async () => undefined };
  const server: Server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown> & { stream?: boolean; messages?: Array<{ content?: unknown }> };
      const system = String(body.messages?.[0]?.content ?? "");
      const reviewer = isReviewer(system);
      if (reviewer) {
        model.systems.push(system);
        model.bodies.push(body);
      }
      const text = reviewer ? (typeof model.answer === "function" ? model.answer(body) : model.answer) : "Fixture";
      const base = { id: "x", created: 1, model: String(body.model ?? "fixture-model") };
      const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
      if (!body.stream) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }], usage }));
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
      response.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [], usage })}\n\n`);
      response.end("data: [DONE]\n\n");
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  model.port = (server.address() as { port: number }).port;
  model.close = async () => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  };
  return model;
}

type Message = Record<string, unknown> & { id?: number | string; method?: string };

export interface ProtocolHost {
  call(method: string, params: unknown, timeoutMs?: number): Promise<Message>;
  close(): Promise<void>;
}

export function startProtocolHost(options: { cwd: string; env: NodeJS.ProcessEnv }): ProtocolHost {
  const input = new PassThrough();
  const output = new PassThrough();
  const waiting = new Map<number | string, (message: Message) => void>();
  let buffer = "";
  let nextId = 1;
  output.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let index: number;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (!line.trim()) continue;
      const message = JSON.parse(line) as Message;
      if (typeof message.method === "string" && message.id !== undefined) {
        const result = message.method === "session/requestRuntimePreferences" ? { nativeSearchEnhancementsEnabled: false } : {};
        input.write(`${JSON.stringify({ id: message.id, result })}\n`);
        continue;
      }
      if (typeof message.method === "string" || message.id === undefined || message.id === null) continue;
      waiting.get(message.id)?.(message);
      waiting.delete(message.id);
    }
  });
  const agent = runOrvletProtocolAgent({ cwd: options.cwd, env: options.env, input, output, presentationSurface: "desktop", version: "test" });
  return {
    call(method, params, timeoutMs = 60_000) {
      const id = nextId++;
      const response = new Promise<Message>((done, fail) => {
        const timer = setTimeout(() => fail(new Error(`${method} timed out`)), timeoutMs);
        waiting.set(id, (message) => {
          clearTimeout(timer);
          done(message);
        });
      });
      input.write(`${JSON.stringify({ id, method, params })}\n`);
      return response;
    },
    async close() {
      input.end();
      await agent.catch(() => undefined);
    },
  };
}
