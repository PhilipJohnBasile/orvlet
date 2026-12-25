// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-interrupted-terminal-receipt.test.ts
// specs/interrupted-terminal-scrollback-v153-row-1230.md: the real agent runs over stdio against a
// scripted model on 127.0.0.1 and is SIGKILLed while a Bash call runs. The reopened task is
// Interrupted; the agent asks its Host once (interaction/interruptedTerminalSnapshot) for the
// project's terminal receipt with the session's own workspace, stores it, and the conversation
// snapshot carries it as interruption.terminals. Reopening again reuses the stored receipt without
// asking. A Host that does not know the method gives no receipt and the interruption still works.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import test, { after, before } from "node:test";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.ts";
import { createAcpHome, type AcpHome } from "./acp-harness.ts";

type Step =
  | { kind: "hang" }
  | { kind: "slow" }
  | { kind: "text"; text: string }
  | { kind: "toolCall"; id: string; name: string; arguments: Record<string, unknown>; delayMs?: number };

interface Model {
  port: number;
  script: Step[];
  turnBodies: Array<Record<string, unknown>>;
  close(): Promise<void>;
}

async function startModel(): Promise<Model> {
  const model: Model = {
    port: 0,
    script: [],
    turnBodies: [],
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
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
    const offersTools = Array.isArray(body.tools) && body.tools.length > 0;
    const step: Step = offersTools ? (model.script.shift() ?? { kind: "text", text: "Done." }) : { kind: "text", text: "Fixture title" };
    if (offersTools) model.turnBodies.push(body);
    const closed = new Promise<void>((done) => request.socket.once("close", () => done()));
    if (!body.stream) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          ...base,
          object: "chat.completion",
          choices: [{ index: 0, message: { role: "assistant", content: step.kind === "text" ? step.text : "Fixture" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
      return;
    }
    if (step.kind === "hang") {
      await closed;
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.flushHeaders();
    const send = (delta: Record<string, unknown>, finish: string | null = null) =>
      response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    if (step.kind === "slow") {
      let open = true;
      void closed.then(() => (open = false));
      for (let index = 0; open && index < 10_000; index += 1) {
        send(index === 0 ? { role: "assistant", content: "Line 0.\n" } : { content: `Line ${index}.\n` });
        await new Promise((done) => setTimeout(done, 200));
      }
      if (open) {
        send({}, "stop");
        response.end("data: [DONE]\n\n");
      }
      return;
    }
    if (step.kind === "toolCall" && step.delayMs) await new Promise((done) => setTimeout(done, step.delayMs));
    if (step.kind === "text") {
      send({ role: "assistant", content: step.text });
      send({}, "stop");
    } else {
      send({
        role: "assistant",
        tool_calls: [{ index: 0, id: step.id, type: "function", function: { name: step.name, arguments: JSON.stringify(step.arguments) } }],
      });
      send({}, "tool_calls");
    }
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

type Message = Record<string, unknown> & { id?: number | string; method?: string };

class FakeHost {
  readonly input = new PassThrough();
  readonly output = new PassThrough();
  readonly frames: Array<Record<string, unknown>> = [];
  readonly clientId = randomUUID();
  readonly terminalRequests: Array<Record<string, unknown>> = [];
  terminalAnswer: unknown = "method-not-found";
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
    if (message.method === "interaction/interruptedTerminalSnapshot" && message.id !== undefined) {
      this.terminalRequests.push(message.params as Record<string, unknown>);
      const answer = this.terminalAnswer;
      this.input.write(
        `${JSON.stringify(answer === "method-not-found" ? { id: message.id, error: { code: -32601, message: "Method not found" } } : { id: message.id, result: answer })}\n`,
      );
      return;
    }
    if (typeof message.method === "string" && message.id !== undefined) {
      const result =
        message.method === "session/requestRuntimePreferences" ? { nativeSearchEnhancementsEnabled: false } : {};
      this.input.write(`${JSON.stringify({ id: message.id, result })}\n`);
      return;
    }
    if (typeof message.method === "string") return;
    if (message.id === undefined || message.id === null) return;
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

  /** Latest value of a top-level snapshot key, folded from snapshots and state patches. */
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

interface Interruption {
  terminals?: { capturedAt: number; tabs: Array<{ terminalId: string; label: string; outputTail: string; truncated: boolean }> };
  anchorMessageId: string;
  reason: string;
  unknownToolCalls: Array<{ toolCallId: string; toolName: string; outputTail?: string }>;
  files?: { late: boolean; changedCount: number; changedPaths: string[]; restoredAt?: number };
}

let model: Model;
let home: AcpHome;

before(async () => {
  model = await startModel();
  home = await createAcpHome(model.port);
});

after(async () => {
  await model.close();
  await home.cleanup();
});

function startAgent(cwd: string): { host: FakeHost; stop(): Promise<void> } {
  const host = new FakeHost();
  const agent = runOrvletProtocolAgent({
    cwd,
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

async function subscribe(host: FakeHost, sessionId: string): Promise<void> {
  const subscribed = await host.call("v4/conversation/subscribe", {
    topic: `conversation/${sessionId}`,
    connectionId: `test-connection-${randomUUID()}`,
    clientMode: "desktop-continuous",
  });
  assert.equal(subscribed.error, undefined, JSON.stringify(subscribed.error));
}

async function killDuring(cwd: string, steps: Step[], text: string, ready: () => boolean): Promise<string> {
  model.script.push(...steps);
  const tsx = fileURLToPath(new URL("../../../../../node_modules/.bin/tsx", import.meta.url));
  const fixture = fileURLToPath(new URL("./v4-stdio-agent-fixture.ts", import.meta.url));
  const child = spawn(tsx, [fixture], { cwd, env: home.env, stdio: ["pipe", "pipe", "ignore"], detached: true });
  const host = new FakeHost();
  host.input.pipe(child.stdin!);
  child.stdout!.pipe(host.output);
  let sessionId = "";
  try {
    const ack = await host.command("createSession", null, { workspaceId: cwd, config: { mode: "yolo" } });
    sessionId = (ack.result as { sessionId: string }).sessionId;
    await subscribe(host, sessionId);
    await host.command("sendText", sessionId, { text });
    await host.waitFor(ready, 30_000, "the kill point");
    await new Promise((done) => setTimeout(done, 300));
  } finally {
    try {
      process.kill(-child.pid!, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
    await once(child, "exit").catch(() => undefined);
  }
  return sessionId;
}

async function reopen(cwd: string, sessionId: string, terminalAnswer: unknown) {
  const agent = startAgent(cwd);
  agent.host.terminalAnswer = terminalAnswer;
  await subscribe(agent.host, sessionId);
  await agent.host.waitFor(() => agent.host.state(sessionId, "control") !== undefined, 15_000, "the snapshot");
  return agent;
}

const receipt = {
  ok: true,
  snapshot: {
    capturedAt: 1_790_000_000_000,
    terminals: [{ terminalId: "term-1", label: "Dev server", outputTail: "$ pnpm dev\nready on :3000", truncated: false }],
  },
};

test("a crash mid-command: the reopened task carries the project's terminal receipt, asked once per anchor", { timeout: 120_000 }, async () => {
  const repo = home.workspace;
  const callId = `call_${randomUUID().slice(0, 8)}`;
  const marker = join(tmpdir(), `orvlet-term-ran-${randomUUID().slice(0, 8)}`);
  const sessionId = await killDuring(
    repo,
    [{ kind: "toolCall", id: callId, name: "Bash", arguments: { command: `echo started; touch ${marker}; ${JSON.stringify(process.execPath)} -e "setTimeout(() => {}, 30000)"`, description: "Long command" } }],
    "Run the long command",
    () => existsSync(marker),
  );

  const second = await reopen(repo, sessionId, receipt);
  try {
    await second.host.waitFor(
      () => Boolean(second.host.state<Interruption | null>(sessionId, "interruption")?.terminals),
      15_000,
      "the terminal receipt",
    );
    const interruption = second.host.state<Interruption | null>(sessionId, "interruption")!;
    assert.deepEqual(interruption.unknownToolCalls.map((call) => call.toolCallId), [callId]);
    assert.deepEqual(interruption.terminals, { capturedAt: receipt.snapshot.capturedAt, tabs: receipt.snapshot.terminals });
    assert.equal(second.host.terminalRequests.length, 1, "one request for this anchor");
    const asked = second.host.terminalRequests[0]!;
    assert.equal(asked.sessionId, sessionId);
    assert.equal((asked.workspace as { workspacePath: string }).workspacePath, repo, "the session's own workspace");
  } finally {
    await second.stop();
  }

  // Reopened again: the stored receipt is reused; the Host is not asked again.
  const third = await reopen(repo, sessionId, { ok: true, snapshot: null });
  try {
    await third.host.waitFor(() => third.host.state(sessionId, "interruption") !== undefined, 15_000, "the interruption");
    await new Promise((done) => setTimeout(done, 500));
    const interruption = third.host.state<Interruption | null>(sessionId, "interruption")!;
    assert.deepEqual(interruption.terminals?.tabs.map((tab) => tab.label), ["Dev server"]);
    assert.equal(third.host.terminalRequests.length, 0);
  } finally {
    await third.stop();
  }
});

test("a Host without the method: the task is still Interrupted, with no terminal receipt", { timeout: 120_000 }, async () => {
  const repo = home.workspace;
  const marker = join(tmpdir(), `orvlet-term-ran-${randomUUID().slice(0, 8)}`);
  const sessionId = await killDuring(
    repo,
    [{ kind: "toolCall", id: `call_${randomUUID().slice(0, 8)}`, name: "Bash", arguments: { command: `touch ${marker}; ${JSON.stringify(process.execPath)} -e "setTimeout(() => {}, 30000)"`, description: "Long command" } }],
    "Run it",
    () => existsSync(marker),
  );
  const second = await reopen(repo, sessionId, "method-not-found");
  try {
    await second.host.waitFor(() => Boolean(second.host.state<Interruption | null>(sessionId, "interruption")), 15_000, "the interruption");
    await new Promise((done) => setTimeout(done, 500));
    const interruption = second.host.state<Interruption | null>(sessionId, "interruption")!;
    assert.equal(interruption.terminals, undefined);
    assert.ok(second.host.terminalRequests.length <= 1);
  } finally {
    await second.stop();
  }
});
