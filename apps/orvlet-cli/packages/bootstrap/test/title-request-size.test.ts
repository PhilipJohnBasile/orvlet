// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/title-request-size.test.ts
// specs/provider-neutral-models.md "Title requests": the session title request sends only the title
// instruction and the first user message, asks for a short answer and adds no reasoning or tools.
// A fake Host drives the real Orvlet protocol agent over in-memory NDJSON against a fake
// OpenAI-compatible server on loopback (a local server, like llama.cpp or Ollama).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { PassThrough } from "node:stream";
import test, { after, before } from "node:test";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.ts";
import { createAcpHome, type AcpHome } from "./acp-harness.ts";

type Message = Record<string, unknown> & { id?: number | string; method?: string };
type Body = Record<string, unknown> & { messages?: Array<{ role: string; content: unknown }> };

const FIRST_MESSAGE = "Name one color and explain why it is calming in the context of interior design";

let server: Server;
const turnBodies: string[] = [];
const titleBodies: string[] = [];
let home: AcpHome;
let agent: Promise<void>;
const input = new PassThrough();
const output = new PassThrough();
const waiting = new Map<number | string, (message: Message) => void>();
let nextId = 1;
const frames: Array<Record<string, unknown>> = [];
const clientId = randomUUID();

function call(method: string, params: unknown, timeoutMs = 20_000): Promise<Message> {
  const id = nextId++;
  const response = new Promise<Message>((resolve, reject) => {
    const timer = setTimeout(() => {
      waiting.delete(id);
      reject(new Error(`${method} got no response within ${timeoutMs}ms`));
    }, timeoutMs);
    waiting.set(id, (message) => {
      clearTimeout(timer);
      resolve(message);
    });
  });
  input.write(`${JSON.stringify({ id, method, params })}\n`);
  return response;
}

async function command(type: string, sessionId: string | null, payload: Record<string, unknown>) {
  const response = await call("v4/command", {
    commandId: randomUUID(),
    clientId,
    sessionId,
    type,
    payload,
    issuedAt: Date.now(),
  });
  assert.equal(response.error, undefined, JSON.stringify(response.error));
  return response.result as Record<string, unknown>;
}

before(async () => {
  const base = { id: "fixture", created: 1, model: "fixture-model" };
  server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const body = JSON.parse(text || "{}") as Body;
      const isTurn = Array.isArray(body.tools) && body.tools.length > 0;
      const system = body.messages?.[0]?.content;
      const isTitle =
        !isTurn && typeof system === "string" && system.startsWith("Generate a concise title");
      if (isTurn) turnBodies.push(text);
      else if (isTitle) titleBodies.push(text);
      const answer = isTurn ? "Blue." : '{"title":"Calming interior color"}';
      const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
      if (!body.stream) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            ...base,
            object: "chat.completion",
            choices: [
              { index: 0, message: { role: "assistant", content: answer }, finish_reason: "stop" },
            ],
            usage,
          }),
        );
        return;
      }
      response.writeHead(200, { "content-type": "text/event-stream" });
      const chunk = (choices: unknown[], extra: Record<string, unknown> = {}) =>
        response.write(
          `data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices, ...extra })}\n\n`,
        );
      chunk([{ index: 0, delta: { role: "assistant", content: answer }, finish_reason: null }]);
      chunk([{ index: 0, delta: {}, finish_reason: "stop" }]);
      chunk([], { usage });
      response.end("data: [DONE]\n\n");
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  home = await createAcpHome(address.port);
  let buffer = "";
  output.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let index: number;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (!line.trim()) continue;
      const message = JSON.parse(line) as Message;
      if (message.method === "v4/conversation/frame") {
        frames.push(message.params as Record<string, unknown>);
        continue;
      }
      if (typeof message.method === "string") {
        if (message.id !== undefined) {
          const result =
            message.method === "session/requestRuntimePreferences"
              ? { nativeSearchEnhancementsEnabled: false }
              : {};
          input.write(`${JSON.stringify({ id: message.id, result })}\n`);
        }
        continue;
      }
      if (message.id === undefined || message.id === null) continue;
      waiting.get(message.id)?.(message);
      waiting.delete(message.id);
    }
  });
  agent = runOrvletProtocolAgent({
    cwd: home.workspace,
    env: home.env,
    input,
    output,
    presentationSurface: "desktop",
    version: "test",
  });
});

after(async () => {
  input.end();
  await agent.catch(() => undefined);
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await home.cleanup();
});

test("the session title request is small: instruction, first message, short answer, no reasoning", { timeout: 60_000 }, async () => {
  const ack = await command("createSession", null, {
    workspaceId: home.workspace,
    config: { mode: "yolo" },
  });
  assert.equal(ack.status, "accepted", JSON.stringify(ack));
  const sessionId = (ack.result as { sessionId: string }).sessionId;
  const sent = await command("sendText", sessionId, { text: FIRST_MESSAGE });
  assert.equal(sent.status, "accepted", JSON.stringify(sent));

  const started = Date.now();
  while (titleBodies.length === 0) {
    if (Date.now() - started > 30_000) throw new Error("no title request was sent");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const raw = titleBodies[0]!;
  const body = JSON.parse(raw) as Body;
  if (process.env.TITLE_REQUEST_DEBUG) console.error("DEBUG title request", raw);

  // Only the title instruction and the first user message.
  assert.equal(body.messages?.length, 2, "two messages");
  assert.equal(body.messages?.[0]?.role, "system");
  assert.equal(body.messages?.[1]?.role, "user");
  assert.equal(body.messages?.[1]?.content, FIRST_MESSAGE);
  // No tools, no reasoning request for a model without reasoning levels.
  assert.ok(!Array.isArray(body.tools) || body.tools.length === 0, "no tools");
  assert.equal(body.reasoning_effort, undefined, "no reasoning field");
  // A short answer.
  const maxTokens = Number(body.max_tokens ?? body.max_completion_tokens);
  assert.ok(Number.isFinite(maxTokens) && maxTokens > 0 && maxTokens <= 512, `max tokens ${maxTokens}`);
  // Much smaller than the turn request that carries the agent prompt and tools.
  assert.ok(raw.length < 4_000, `title request is ${raw.length} bytes`);
  assert.ok(turnBodies.length > 0, "the turn request was sent");
  assert.ok(raw.length * 5 < turnBodies[0]!.length, "title request is far smaller than the turn");
});

/** The latest goal state of a conversation, folded from snapshot and delta frames. */
function goalOf(sessionId: string): Record<string, unknown> | null | undefined {
  let goal: Record<string, unknown> | null | undefined;
  for (const wire of frames) {
    if (wire.topic !== `conversation/${sessionId}`) continue;
    const payload = (wire as { frame?: { payload?: Record<string, unknown> } }).frame?.payload;
    if (!payload) continue;
    const snapshot = payload.snapshot as { goal?: Record<string, unknown> | null } | undefined;
    if (payload.kind === "snapshot" && snapshot && "goal" in snapshot) goal = snapshot.goal;
    for (const delta of (payload.deltas ?? []) as Array<Record<string, unknown>>) {
      const patch = (delta as { patch?: { goal?: Record<string, unknown> | null } }).patch;
      if (delta.op === "state.updated" && patch && "goal" in patch) goal = patch.goal;
    }
  }
  return goal;
}

test("a goal's title and projection carry the objective without budget flags", { timeout: 60_000 }, async () => {
  const ack = await command("createSession", null, {
    workspaceId: home.workspace,
    config: { mode: "yolo" },
  });
  const sessionId = (ack.result as { sessionId: string }).sessionId;
  const subscribed = await call("v4/conversation/subscribe", {
    topic: `conversation/${sessionId}`,
    connectionId: "title-test",
    clientMode: "desktop-continuous",
  });
  assert.equal(subscribed.error, undefined, JSON.stringify(subscribed.error));
  const before = titleBodies.length;
  const sent = await command("sendGoalCommand", sessionId, {
    text: "--tokens 50k --cost $0.001 Name one color",
    displayText: "/goal --tokens 50k --cost $0.001 Name one color",
  });
  assert.equal(sent.status, "accepted", JSON.stringify(sent));

  const started = Date.now();
  while (titleBodies.length === before) {
    if (Date.now() - started > 30_000) throw new Error("no title request was sent for the goal");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const body = JSON.parse(titleBodies[before]!) as Body;
  assert.equal(body.messages?.[1]?.content, "Name one color");

  const goal = goalOf(sessionId);
  assert.equal(goal?.objective, "Name one color");
  assert.equal(goal?.tokenBudget, 50_000);
  assert.equal(goal?.costBudgetUsd, 0.001);
  assert.ok(!String(goal?.summaryTitle ?? "").includes("--"), `summary title ${goal?.summaryTitle}`);
});
