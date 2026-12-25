// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-queue-unloaded-thread-row2418.test.ts
// Row 2418 (specs/queue-to-unloaded-thread.md) through the real agent over stdio against a fake
// OpenAI-compatible model on 127.0.0.1: a message sent to a saved task that a fresh agent has not loaded
// resumes the task and runs it with its earlier history; an unknown task is still refused.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";
import test, { after, before } from "node:test";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.ts";
import { createAcpHome, startFakeModel, type AcpHome, type FakeModel } from "./acp-harness.ts";

const WAIT_MS = 60_000;
type Message = Record<string, unknown> & { id?: number | string; method?: string };

class FakeHost {
  readonly input = new PassThrough();
  readonly output = new PassThrough();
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
    if (typeof message.method === "string" && message.id !== undefined) {
      const result = message.method === "session/requestRuntimePreferences" ? { nativeSearchEnhancementsEnabled: false } : {};
      this.input.write(`${JSON.stringify({ id: message.id, result })}\n`);
      return;
    }
    if (typeof message.method === "string" || message.id === undefined || message.id === null) return;
    this.waiting.get(message.id)?.(message);
    this.waiting.delete(message.id);
  }

  call(method: string, params?: unknown): Promise<Message> {
    const id = this.nextId++;
    const response = new Promise<Message>((done, fail) => {
      const timer = setTimeout(() => fail(new Error(`${method} got no response within ${WAIT_MS}ms`)), WAIT_MS);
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
}

let model: FakeModel;
let home: AcpHome;

before(async () => {
  model = await startFakeModel([], { skipMemoryExtraction: true });
  home = await createAcpHome(model.port);
});

after(async () => {
  await model.close();
  await home.cleanup();
});

function startAgent(): { host: FakeHost; stop(): Promise<void> } {
  const host = new FakeHost();
  const agent = runOrvletProtocolAgent({
    cwd: home.workspace,
    env: home.env,
    input: host.input,
    output: host.output,
    presentationSurface: "desktop",
    version: "test",
  });
  return {
    host,
    stop: async () => {
      host.input.end();
      await agent.catch(() => undefined);
    },
  };
}

async function waitFor(predicate: () => boolean, what: string): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > WAIT_MS) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 25));
  }
}

const bodyText = (body: Record<string, unknown>): string => JSON.stringify(body.messages ?? body.input ?? body);

test("a message to a saved task that is not loaded resumes it and runs it with the earlier history", async () => {
  model.script.push({ text: ["First answer."] }, { text: ["Second answer."] });
  const first = startAgent();
  const created = await first.host.command("createSession", null, { workspaceId: home.workspace, config: { mode: "yolo" } });
  const sessionId = (created.result as { sessionId: string }).sessionId;
  await first.host.command("sendText", sessionId, { text: "Remember the code word MARIGOLD." });
  await waitFor(() => model.turnRequests.length >= 1, "the first turn");
  await new Promise((done) => setTimeout(done, 1500));
  await first.stop();

  const second = startAgent();
  try {
    const ack = await second.host.command("sendText", sessionId, { text: "What was the code word? (queued later)" });
    assert.equal(ack.status, "accepted", JSON.stringify(ack));
    await waitFor(() => model.turnRequests.length >= 2, "the resumed turn");
    const resumed = bodyText(model.turnRequests[1]!);
    assert.match(resumed, /queued later/u, "the queued message reached the model");
    assert.match(resumed, /MARIGOLD/u, "the earlier history came with it");
  } finally {
    await second.stop();
  }
});

test("a message to a task that was never saved is still refused", async () => {
  const agent = startAgent();
  try {
    const ack = await agent.host.command("sendText", `ses_${randomUUID()}`, { text: "Hello?" });
    assert.equal(ack.status, "rejected", JSON.stringify(ack));
    assert.equal(ack.reasonCode, "proto.sessionNotFound");
  } finally {
    await agent.stop();
  }
});
