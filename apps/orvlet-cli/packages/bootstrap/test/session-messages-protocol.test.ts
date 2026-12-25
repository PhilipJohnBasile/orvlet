// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/session-messages-protocol.test.ts
// `session/messages` returns protocol messages (messageId/sessionId), the same shape as the session
// snapshot, so the Host's strict `orvletSessionMessagesResultSchema` accepts it. The /heartbeat loop
// reads the model's "Next check-in" line through this method (specs/task-loops.md, "Iterations").
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";
import test, { after, before } from "node:test";
import { orvletSessionMessagesResultSchema } from "@orvlet/shared";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.ts";
import { createAcpHome, startFakeModel, type AcpHome, type FakeModel } from "./acp-harness.ts";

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
    if (typeof message.method === "string") {
      if (message.id !== undefined) {
        const result =
          message.method === "session/requestRuntimePreferences" ? { nativeSearchEnhancementsEnabled: false } : {};
        this.input.write(`${JSON.stringify({ id: message.id, result })}\n`);
      }
      return;
    }
    if (message.id === undefined || message.id === null) return;
    this.waiting.get(message.id)?.(message);
    this.waiting.delete(message.id);
  }

  call(method: string, params?: unknown, timeoutMs = 20_000): Promise<Message> {
    const id = this.nextId++;
    const response = new Promise<Message>((done, fail) => {
      const timer = setTimeout(() => fail(new Error(`${method} got no response`)), timeoutMs);
      this.waiting.set(id, (message) => {
        clearTimeout(timer);
        done(message);
      });
    });
    this.input.write(`${JSON.stringify({ id, method, ...(params === undefined ? {} : { params }) })}\n`);
    return response;
  }

  async command(type: string, sessionId: string | null, payload: Record<string, unknown>) {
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
  model = await startFakeModel([{ text: ["Checked.\nNext check-in: 15s"] }]);
  home = await createAcpHome(model.port);
});

after(async () => {
  await model.close();
  // Background plugin preparation of the stopped agent can still be writing into the home.
  for (let attempt = 0; ; attempt += 1) {
    try {
      await home.cleanup();
      return;
    } catch (error) {
      if (attempt >= 20) throw error;
      await new Promise((done) => setTimeout(done, 100));
    }
  }
});

test("session/messages returns protocol-shaped messages the Host schema accepts", { timeout: 60_000 }, async () => {
  const host = new FakeHost();
  const agent = runOrvletProtocolAgent({
    cwd: home.workspace,
    env: home.env,
    input: host.input,
    output: host.output,
    presentationSurface: "desktop",
    version: "test",
  });
  const ack = await host.command("createSession", null, { workspaceId: home.workspace, config: { mode: "yolo" } });
  const sessionId = (ack.result as { sessionId: string }).sessionId;
  await host.command("sendText", sessionId, { text: "Check on the work" });

  let parsed: ReturnType<typeof orvletSessionMessagesResultSchema.parse> | undefined;
  const started = Date.now();
  while (Date.now() - started < 30_000) {
    const response = await host.call("session/messages", { sessionId });
    assert.equal(response.error, undefined, JSON.stringify(response.error));
    const result = orvletSessionMessagesResultSchema.safeParse(response.result);
    assert.ok(result.success, result.success ? "" : JSON.stringify(result.error.issues.slice(0, 3)));
    parsed = result.data;
    const assistant = parsed.messages.find((message) => message.info.role === "assistant");
    if (assistant?.parts.some((part) => part.type === "text" && part.text.includes("Next check-in"))) break;
    await new Promise((done) => setTimeout(done, 100));
  }
  const assistant = parsed?.messages.find((message) => message.info.role === "assistant");
  assert.ok(assistant, "the assistant reply is listed");
  assert.equal(assistant.info.sessionId, sessionId);
  assert.ok(assistant.info.messageId);
  assert.ok(
    assistant.parts.some((part) => part.type === "text" && part.text.includes("Next check-in: 15s")),
    "the reply text is readable",
  );

  // `limit` keeps the newest messages in the same shape.
  const limited = await host.call("session/messages", { sessionId, limit: 1 });
  const limitedResult = orvletSessionMessagesResultSchema.parse(limited.result);
  assert.equal(limitedResult.messages.length, 1);
  assert.equal(limitedResult.messages[0]!.info.role, "assistant");

  host.input.end();
  await agent.catch(() => undefined);
});
