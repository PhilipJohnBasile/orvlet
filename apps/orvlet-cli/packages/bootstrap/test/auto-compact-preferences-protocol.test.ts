// The real NDJSON agent changes an already loaded session's compaction policy. The model is a
// scripted local endpoint; this verifies protocol/runtime behavior, not model summary quality.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";
import test from "node:test";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.js";
import { createAcpHome, startFakeModel } from "./acp-harness.js";

type Message = Record<string, unknown> & { id?: number | string; method?: string };
// The same NDJSON Host envelope as session-messages-protocol.test.ts, with bounded requests.
class OrvletHost {
  readonly input = new PassThrough();
  readonly output = new PassThrough();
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
    if (typeof message.method === "string") {
      if (message.id !== undefined) {
        const result = message.method === "session/requestRuntimePreferences"
          ? { nativeSearchEnhancementsEnabled: false, autoCompactThresholdPercent: 100 } : {};
        this.input.write(`${JSON.stringify({ id: message.id, result })}\n`);
      }
      return;
    }
    if (message.id === undefined || message.id === null) return;
    this.waiting.get(message.id)?.(message);
    this.waiting.delete(message.id);
  }

  call(method: string, params?: unknown): Promise<Message> {
    const id = this.nextId++;
    const response = new Promise<Message>((done, fail) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        fail(new Error(`${method} got no response`));
      }, 10_000);
      this.waiting.set(id, (message) => { clearTimeout(timer); done(message); });
    });
    this.input.write(`${JSON.stringify({ id, method, ...(params === undefined ? {} : { params }) })}\n`);
    return response;
  }
}

test("saved Host policy sync makes the next user turn compact in an already running agent", { timeout: 60_000 }, async () => {
  const model = await startFakeModel([]);
  const home = await createAcpHome(model.port);
  const host = new OrvletHost();
  const running = runOrvletProtocolAgent({
    cwd: home.workspace, env: home.env, input: host.input, output: host.output,
    presentationSurface: "desktop", version: "test",
  });
  let cleanupFailure: { error: unknown } | undefined;
  const clientId = randomUUID();
  const command = async (type: string, sessionId: string | null, payload: Record<string, unknown>) => {
    const response = await host.call("v4/command", {
      commandId: randomUUID(), clientId, sessionId, type, payload, issuedAt: Date.now(),
    });
    assert.equal(response.error, undefined, JSON.stringify(response.error));
    const ack = response.result as { status: string; result?: { sessionId: string } };
    assert.equal(ack.status, "accepted", JSON.stringify(ack));
    return ack;
  };
  const messages = async (sessionId: string) => {
    const response = await host.call("session/messages", { sessionId });
    assert.equal(response.error, undefined, JSON.stringify(response.error));
    return (response.result as { messages: Array<{ parts: Array<{ type: string; auto?: boolean; metadata?: { trigger?: string } }> }> }).messages;
  };
  const completeTurn = async (sessionId: string, text: string, count: number) => {
    await command("sendText", sessionId, { text });
    const deadline = Date.now() + 25_000;
    while (Date.now() < deadline) {
      const response = await host.call("session/events", { sessionId });
      assert.equal(response.error, undefined, JSON.stringify(response.error));
      const events = (response.result as { events: Array<{ type: string; payload?: unknown }> }).events;
      assert.equal(events.filter((event) => event.type === "turn.failed").length, 0, JSON.stringify(events.at(-1)));
      if (events.filter((event) => event.type === "turn.completed").length >= count) return;
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    throw new Error("The scripted agent turn did not complete");
  };
  try {
    const created = await command("createSession", null, { workspaceId: home.workspace, config: { mode: "edit" } });
    const sessionId = created.result!.sessionId;
    await completeTurn(sessionId, "Read these observations. " + "A fact. ".repeat(1800), 1);
    await completeTurn(sessionId, "Keep working from the previous observations.", 2);
    assert.equal((await messages(sessionId)).flatMap((message) => message.parts).some((part) => part.type === "compaction"), false);
    const updated = await host.call("workspace/updateCompactionPreferences", {
      workspace: { workspacePath: home.workspace, workspaceKey: home.workspace },
      preferences: { thresholdPercent: 1 },
    });
    assert.equal(updated.error, undefined, JSON.stringify(updated.error));
    assert.deepEqual(updated.result, {
      workspace: { workspacePath: home.workspace, workspaceKey: home.workspace },
      thresholdPercent: 1, updatedSessionCount: 1,
    });
    await completeTurn(sessionId, "More observations: " + "Another fact. ".repeat(1200), 3);
    assert.ok((await messages(sessionId)).flatMap((message) => message.parts).some(
      (part) => part.type === "compaction" && (part.auto === true || part.metadata?.trigger === "auto"),
    ), "the transcript contains an automatic compaction after live preference sync");
  } finally {
    host.input.end();
    await running.catch(() => undefined);
    await model.close();
    for (let attempt = 0; ; attempt += 1) {
      try { await home.cleanup(); break; }
      catch (error) {
        // A cleanup failure is reported after the test body, never in place of its own failure.
        if (attempt >= 20) { cleanupFailure = { error }; break; }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  }
  if (cleanupFailure) throw cleanupFailure.error;
});
