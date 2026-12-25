// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/workspace-cancel-generate-text.test.ts
// `workspace/cancelGenerateText` (specs/stop.md) must not be held behind a text generation that waits
// for a busy model server, and a cancel that arrives before its request starts must still apply.
// A fake Host drives the real Orvlet protocol agent over in-memory NDJSON against a model server
// that accepts every request and never answers.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { Socket } from "node:net";
import { PassThrough } from "node:stream";
import test, { after, before } from "node:test";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.ts";
import { createAcpHome, type AcpHome } from "./acp-harness.ts";

type Message = Record<string, unknown> & { id?: number | string; method?: string };

const CANCEL_BUDGET_MS = 2_000;

let server: Server;
let modelRequests = 0;
const sockets = new Set<Socket>();
let home: AcpHome;
let agent: Promise<void>;
const input = new PassThrough();
const output = new PassThrough();
const waiting = new Map<number | string, (message: Message) => void>();
let nextId = 1;

function call(method: string, params: unknown, timeoutMs = 10_000): Promise<Message> {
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

function generate(operationId: string): Promise<Message> {
  return call(
    "workspace/generateText",
    {
      workspace: { workspacePath: home.workspace, workspaceKey: home.workspace },
      selection: {
        providerId: "fixture",
        modelId: "fixture-model",
        options: { reasoningLevel: "default" },
      },
      prompt: "Write a commit message",
      querySource: "git_commit_message",
      operationId,
    },
    30_000,
  );
}

async function waitFor(predicate: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

before(async () => {
  // A local server with one busy slot: every request is accepted and nothing is ever sent.
  server = createServer((request) => {
    modelRequests += 1;
    request.resume();
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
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
      if (typeof message.method === "string") {
        if (message.id !== undefined) input.write(`${JSON.stringify({ id: message.id, result: {} })}\n`);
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
  for (const socket of sockets) socket.destroy();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await home.cleanup();
});

test("cancelGenerateText is not held behind a hanging generation and applies to a queued one", { timeout: 60_000 }, async () => {
  // The first generation reaches the model server and hangs there.
  const first = generate("first-operation");
  let firstSettled = false;
  void first.then(() => (firstSettled = true));
  await waitFor(() => modelRequests >= 1, 20_000, "the first model request");

  // The second generation queues behind the first on the same stdio connection.
  const second = generate("second-operation");
  let secondSettled = false;
  void second.then(() => (secondSettled = true));
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(firstSettled, false, "the first generation is still in flight");
  assert.equal(secondSettled, false, "the second generation is still queued");

  // Cancelling the queued request answers at once, although its request has not started.
  let startedAt = Date.now();
  const earlyCancel = await call("workspace/cancelGenerateText", { operationId: "second-operation" });
  assert.ok(Date.now() - startedAt < CANCEL_BUDGET_MS, "the early cancel was answered promptly");
  assert.deepEqual(earlyCancel.result, { operationId: "second-operation", cancelled: true });

  // Cancelling the hanging request ends it within the budget.
  startedAt = Date.now();
  const cancel = await call("workspace/cancelGenerateText", { operationId: "first-operation" });
  assert.deepEqual(cancel.result, { operationId: "first-operation", cancelled: true });
  const firstResponse = await first;
  assert.ok(Date.now() - startedAt < CANCEL_BUDGET_MS, "the hanging generation ended promptly");
  assert.ok(firstResponse.error, "the cancelled generation answers with an error");

  // The queued request starts afterwards and ends immediately without reaching the model server.
  const secondResponse = await second;
  assert.ok(Date.now() - startedAt < CANCEL_BUDGET_MS, "the queued generation ended promptly");
  assert.ok(secondResponse.error, "the pre-cancelled generation answers with an error");
  assert.equal(modelRequests, 1, "the pre-cancelled generation never reached the model server");
});

test("an early cancel is used once: a later request with a new id still runs to the model", { timeout: 60_000 }, async () => {
  const before = modelRequests;
  const third = generate("third-operation");
  await waitFor(() => modelRequests > before, 20_000, "the third model request");
  const cancel = await call("workspace/cancelGenerateText", { operationId: "third-operation" });
  assert.deepEqual(cancel.result, { operationId: "third-operation", cancelled: true });
  assert.ok((await third).error, "the cancelled generation answers with an error");
});
