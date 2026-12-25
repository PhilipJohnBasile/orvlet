// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-interrupted-resume.test.ts
// Interrupted turns (specs/interrupted-turns.md) through the real agent over stdio against a fake
// OpenAI-compatible model on 127.0.0.1: a killed agent leaves an Interrupted turn; Resume sends one
// new model request and never runs a tool again; Discard sends nothing and survives a restart; a
// turn stalled after sleep is stopped and marked, a turn that makes progress is left alone.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync, existsSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import test, { after, before } from "node:test";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.ts";
import { createAcpHome, type AcpHome } from "./acp-harness.ts";

// Every wait below is condition-based, so a quiet machine finishes in a few seconds. The bounds are
// generous because a loaded machine (parallel builds, Electron runs) made the agent start, answer and
// stream up to 15 times slower; 15-second bounds then failed 4 of 16 runs without any defect.
const WAIT_MS = 60_000;
/**
 * Grace period for the "streaming turn is left alone" case. The fixture streams a line every 200 ms
 * in this process; with a 1-second grace, one event-loop stall over a second on a loaded machine
 * fired the watch before the next line was read and stopped a turn that was making progress.
 */
const STREAMING_GRACE_MS = 5_000;

type Step =
  | { kind: "hang" }
  /** Headers and one text chunk, then silence until the client closes (a connection that died mid-stream). */
  | { kind: "stall" }
  | { kind: "slow" }
  | { kind: "text"; text: string }
  | { kind: "toolCall"; id: string; name: string; arguments: Record<string, unknown> };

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
    if (step.kind === "stall") {
      send({ role: "assistant", content: "Starting.\n" });
      await closed;
      return;
    }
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

  call(method: string, params?: unknown, timeoutMs = WAIT_MS): Promise<Message> {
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

  /** Whether control frames after `from` show the task running and then idle again. */
  sawRunThenIdle(sessionId: string, from: number): boolean {
    let ran = false;
    for (const wire of this.frames.slice(from)) {
      if (wire.topic !== `conversation/${sessionId}`) continue;
      const payload = (wire as { frame?: { payload?: Record<string, unknown> } }).frame?.payload;
      for (const delta of (payload?.deltas ?? []) as Array<Record<string, unknown>>) {
        const control = (delta as { patch?: { control?: { canStop?: boolean } } }).patch?.control;
        if (delta.op !== "state.updated" || !control || control.canStop === undefined) continue;
        if (control.canStop) ran = true;
        else if (ran) return true;
      }
    }
    return false;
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
  anchorMessageId: string;
  reason: string;
  unknownToolCalls: Array<{ toolCallId: string; toolName: string; title?: string }>;
  pendingModelStep: boolean;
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

async function subscribe(host: FakeHost, sessionId: string): Promise<void> {
  const subscribed = await host.call("v4/conversation/subscribe", {
    topic: `conversation/${sessionId}`,
    connectionId: `test-connection-${randomUUID()}`,
    clientMode: "desktop-continuous",
  });
  assert.equal(subscribed.error, undefined, JSON.stringify(subscribed.error));
}

async function createSession(host: FakeHost): Promise<string> {
  const ack = await host.command("createSession", null, { workspaceId: home.workspace, config: { mode: "yolo" } });
  const sessionId = (ack.result as { sessionId: string }).sessionId;
  await subscribe(host, sessionId);
  return sessionId;
}

/** Runs a turn in a separate agent process and SIGKILLs its whole process group once `ready` holds. */
async function killDuring(steps: Step[], text: string, ready: () => boolean): Promise<string> {
  model.script.push(...steps);
  const tsx = fileURLToPath(new URL("../../../../../node_modules/.bin/tsx", import.meta.url));
  const fixture = fileURLToPath(new URL("./v4-stdio-agent-fixture.ts", import.meta.url));
  const child = spawn(tsx, [fixture], { cwd: home.workspace, env: home.env, stdio: ["pipe", "pipe", "ignore"], detached: true });
  const host = new FakeHost();
  host.input.pipe(child.stdin!);
  child.stdout!.pipe(host.output);
  let sessionId = "";
  try {
    sessionId = await createSession(host);
    await host.command("sendText", sessionId, { text });
    await host.waitFor(ready, WAIT_MS, "the kill point");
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

async function reopen(sessionId: string): Promise<{ host: FakeHost; stop(): Promise<void> }> {
  const agent = startAgent();
  await subscribe(agent.host, sessionId);
  await agent.host.waitFor(() => agent.host.state(sessionId, "control") !== undefined, WAIT_MS, "the snapshot");
  return agent;
}

/**
 * Model requests the status bar would still count as running: the same rule as `statusBarFacts` in
 * packages/ui/src/status-bar/statusBarModel.ts (the latest `session/debug` entry per request id is a
 * start, a retry or a stall). A stopped turn must leave none behind ("1 request · 1 running").
 */
async function openModelRequests(host: FakeHost, sessionId: string): Promise<string[]> {
  const response = await host.call("session/debug", { sessionId });
  assert.equal(response.error, undefined, JSON.stringify(response.error));
  const entries = (response.result as { networkEntries: Array<{ requestId?: string; eventKey: string; statusType: string }> })
    .networkEntries;
  const latest = new Map<string, string>();
  for (const entry of entries) latest.set(entry.requestId ?? entry.eventKey, entry.statusType);
  return [...latest]
    .filter(([, status]) => status === "model_request_started" || status === "model_retry_scheduled" || status === "model_stream_stalled")
    .map(([requestId]) => requestId);
}

async function expectNoOpenModelRequests(host: FakeHost, sessionId: string, what: string): Promise<void> {
  let open: string[] = [];
  const started = Date.now();
  while ((open = await openModelRequests(host, sessionId)).length > 0) {
    if (Date.now() - started > WAIT_MS) assert.fail(`${what}: the status bar still counts ${open.length} running request(s): ${open.join(", ")}`);
    await new Promise((done) => setTimeout(done, 100));
  }
}

function counterLines(path: string): number {
  return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).length : 0;
}

function messagesText(body: Record<string, unknown>): string {
  return JSON.stringify(body.messages ?? []);
}

test("a tool running when the agent was killed has an unknown outcome; Resume never runs it again", { timeout: 300_000 }, async () => {
  const counter = join(home.workspace, `counter-${randomUUID().slice(0, 8)}.txt`);
  const callId = `call_${randomUUID().slice(0, 8)}`;
  const sessionId = await killDuring(
    [{ kind: "toolCall", id: callId, name: "Bash", arguments: { command: `echo run >> ${counter}; ${JSON.stringify(process.execPath)} -e "setTimeout(() => {}, 30000)"`, description: "Append and wait" } }],
    "Append to the counter",
    () => counterLines(counter) === 1,
  );
  assert.equal(counterLines(counter), 1);

  const second = await reopen(sessionId);
  try {
    const interruption = second.host.state<Interruption | null>(sessionId, "interruption");
    assert.ok(interruption, "the reopened task is Interrupted");
    assert.equal(interruption.reason, "ended");
    assert.deepEqual(interruption.unknownToolCalls.map((call) => [call.toolCallId, call.toolName]), [[callId, "Bash"]]);
    assert.notEqual(second.host.state<{ phase?: string }>(sessionId, "control")?.phase, "running");

    const requestsBefore = model.turnBodies.length;
    const framesBefore = second.host.frames.length;
    model.script.push({ kind: "text", text: "Checked the counter; it already ran once." });
    const resumed = await second.host.command("resumeInterruptedTurn", sessionId, { anchorMessageId: interruption.anchorMessageId });
    assert.equal(resumed.status, "accepted", JSON.stringify(resumed));
    await second.host.waitFor(() => model.turnBodies.length === requestsBefore + 1, WAIT_MS, "the resume model request");
    // The cold snapshot already says canStop: false, so wait for the resumed turn's own frames: it
    // must have run (canStop true) and ended (canStop false) after the command.
    await second.host.waitFor(
      () => second.host.sawRunThenIdle(sessionId, framesBefore),
      WAIT_MS,
      "the resumed turn to run and finish",
    );
    const body = model.turnBodies.at(-1)!;
    assert.match(messagesText(body), /Its outcome is unknown: it may or may not have taken effect/u);
    assert.match(messagesText(body), /The user chose Resume/u);
    assert.equal(model.turnBodies.length, requestsBefore + 1, "exactly one new model request");
    assert.equal(counterLines(counter), 1, "the interrupted tool call was not run again");
    assert.equal(second.host.state(sessionId, "interruption"), null);

    // A second Resume for the same anchor is a no-op and sends nothing.
    const again = await second.host.command("resumeInterruptedTurn", sessionId, { anchorMessageId: interruption.anchorMessageId });
    assert.equal(again.status, "noop");
    assert.equal(again.reasonCode, "guard.interruptionChanged");
    await new Promise((done) => setTimeout(done, 300));
    assert.equal(model.turnBodies.length, requestsBefore + 1);
  } finally {
    await second.stop();
  }

  // After another restart the resolved turn is not offered again.
  const third = await reopen(sessionId);
  try {
    assert.equal(third.host.state(sessionId, "interruption"), null);
  } finally {
    await third.stop();
  }
});

test("a turn killed while waiting for the model: Discard sends nothing and survives a restart", { timeout: 300_000 }, async () => {
  const requestsBefore = model.turnBodies.length;
  const sessionId = await killDuring([{ kind: "hang" }], "Say hello", () => model.turnBodies.length > requestsBefore);
  const second = await reopen(sessionId);
  let anchor = "";
  try {
    const interruption = second.host.state<Interruption | null>(sessionId, "interruption");
    assert.ok(interruption);
    assert.equal(interruption.reason, "ended");
    assert.equal(interruption.unknownToolCalls.length, 0);
    assert.equal(interruption.pendingModelStep, true);
    anchor = interruption.anchorMessageId;
    // A wrong anchor is a no-op.
    const stale = await second.host.command("discardInterruptedTurn", sessionId, { anchorMessageId: "msg_other" });
    assert.equal(stale.status, "noop");
    const before = model.turnBodies.length;
    const discarded = await second.host.command("discardInterruptedTurn", sessionId, { anchorMessageId: anchor });
    assert.equal(discarded.status, "accepted", JSON.stringify(discarded));
    await second.host.waitFor(() => second.host.state(sessionId, "interruption") === null, WAIT_MS, "the cleared state");
    await new Promise((done) => setTimeout(done, 300));
    assert.equal(model.turnBodies.length, before, "Discard sends no model request");
  } finally {
    await second.stop();
  }
  const third = await reopen(sessionId);
  try {
    assert.equal(third.host.state(sessionId, "interruption"), null);
  } finally {
    await third.stop();
  }
});

test("a turn the user stopped is Stopped, not Interrupted", { timeout: 300_000 }, async () => {
  const first = startAgent();
  let sessionId = "";
  try {
    const before = model.turnBodies.length;
    model.script.push({ kind: "hang" });
    sessionId = await createSession(first.host);
    await first.host.command("sendText", sessionId, { text: "Wait" });
    await first.host.waitFor(() => model.turnBodies.length > before, WAIT_MS, "the model request");
    const works = (first.host.state<{ activeWorks?: Array<{ foregroundExecutionId?: string }> }>(sessionId, "control")?.activeWorks ?? []);
    const expected = works.find((work) => work.foregroundExecutionId)?.foregroundExecutionId;
    await first.host.command("stop", sessionId, expected ? { expectedForegroundExecutionId: expected } : {});
    await first.host.waitFor(() => first.host.state<{ canStop?: boolean }>(sessionId, "control")?.canStop === false, WAIT_MS, "the stop");
    assert.equal(first.host.state(sessionId, "interruption") ?? null, null);
    await expectNoOpenModelRequests(first.host, sessionId, "after Stop");
  } finally {
    await first.stop();
  }
  const second = await reopen(sessionId);
  try {
    assert.equal(second.host.state(sessionId, "interruption"), null);
  } finally {
    await second.stop();
  }
});

test("Stop while the model's stream is silent after its first chunk leaves no running request", { timeout: 300_000 }, async () => {
  const agent = startAgent();
  try {
    const before = model.turnBodies.length;
    model.script.push({ kind: "stall" });
    const sessionId = await createSession(agent.host);
    await agent.host.command("sendText", sessionId, { text: "Start and go quiet" });
    await agent.host.waitFor(() => model.turnBodies.length > before, WAIT_MS, "the model request");
    assert.equal((await openModelRequests(agent.host, sessionId)).length, 1, "the silent request counts as running before Stop");
    const works = (agent.host.state<{ activeWorks?: Array<{ foregroundExecutionId?: string }> }>(sessionId, "control")?.activeWorks ?? []);
    const expected = works.find((work) => work.foregroundExecutionId)?.foregroundExecutionId;
    await agent.host.command("stop", sessionId, expected ? { expectedForegroundExecutionId: expected } : {});
    await agent.host.waitFor(() => agent.host.state<{ canStop?: boolean }>(sessionId, "control")?.canStop === false, WAIT_MS, "the stop");
    await expectNoOpenModelRequests(agent.host, sessionId, "after Stop during a silent stream");
  } finally {
    await agent.stop();
  }
});

test("v153 row 791: a sleep interruption continues exactly once through the v4 Continue command", { timeout: 300_000 }, async () => {
  const agent = startAgent();
  try {
    const before = model.turnBodies.length;
    // The model sent its first chunk and then went silent, as a connection that died across sleep.
    model.script.push({ kind: "stall" });
    const sessionId = await createSession(agent.host);
    await agent.host.command("sendText", sessionId, { text: "Continue after sleep" });
    await agent.host.waitFor(() => model.turnBodies.length > before, WAIT_MS, "the stalled model request");

    const resumedAtMs = Date.now();
    const power = await agent.host.call("workspace/powerResumed", {
      suspendedAtMs: resumedAtMs - 60_000,
      resumedAtMs,
      graceMs: 1_000,
    });
    assert.equal(power.error, undefined, JSON.stringify(power.error));
    await agent.host.waitFor(
      () => agent.host.state<Interruption | null>(sessionId, "interruption")?.reason === "sleep",
      WAIT_MS,
      "the sleep interruption notice",
    );
    const interruption = agent.host.state<Interruption | null>(sessionId, "interruption");
    assert.ok(interruption);
    assert.equal(interruption.reason, "sleep");
    await expectNoOpenModelRequests(agent.host, sessionId, "after the sleep stop");

    const requestsBeforeContinue = model.turnBodies.length;
    const framesBeforeContinue = agent.host.frames.length;
    model.script.push({ kind: "text", text: "Continued after sleep." });
    const continued = await agent.host.command("resumeInterruptedTurn", sessionId, {
      anchorMessageId: interruption.anchorMessageId,
    });
    assert.equal(continued.status, "accepted", JSON.stringify(continued));
    await agent.host.waitFor(
      () => model.turnBodies.length === requestsBeforeContinue + 1,
      WAIT_MS,
      "the continuation model request",
    );
    await agent.host.waitFor(
      () => agent.host.sawRunThenIdle(sessionId, framesBeforeContinue),
      WAIT_MS,
      "the continuation turn to finish",
    );
    assert.equal(model.turnBodies.length, requestsBeforeContinue + 1, "Continue sends exactly one model request");
    assert.match(messagesText(model.turnBodies.at(-1)!), /The user chose Resume/u);
    assert.equal(agent.host.state(sessionId, "interruption"), null);

    const duplicate = await agent.host.command("resumeInterruptedTurn", sessionId, {
      anchorMessageId: interruption.anchorMessageId,
    });
    assert.equal(duplicate.status, "noop");
    assert.equal(duplicate.reasonCode, "guard.interruptionChanged");
    await new Promise((done) => setTimeout(done, 300));
    assert.equal(model.turnBodies.length, requestsBeforeContinue + 1, "a duplicate Continue sends nothing");
  } finally {
    await agent.stop();
  }
});

test("after a wake, a turn with no progress is stopped and marked sleep; a streaming turn is left alone", { timeout: 300_000 }, async () => {
  const agent = startAgent();
  try {
    // Stalled: the model accepted the request and sends nothing.
    let before = model.turnBodies.length;
    model.script.push({ kind: "hang" });
    const stalled = await createSession(agent.host);
    await agent.host.command("sendText", stalled, { text: "Think" });
    await agent.host.waitFor(() => model.turnBodies.length > before, WAIT_MS, "the stalled request");
    const resumedAtMs = Date.now();
    const power = await agent.host.call("workspace/powerResumed", { suspendedAtMs: resumedAtMs - 60_000, resumedAtMs, graceMs: 1_000 });
    assert.equal(power.error, undefined, JSON.stringify(power.error));
    assert.deepEqual((power.result as { watchedSessionIds: string[] }).watchedSessionIds, [stalled]);
    await agent.host.waitFor(
      () => agent.host.state<Interruption | null>(stalled, "interruption")?.reason === "sleep",
      WAIT_MS,
      "the sleep interruption",
    );
    assert.equal(agent.host.state<{ canStop?: boolean }>(stalled, "control")?.canStop, false);
    await expectNoOpenModelRequests(agent.host, stalled, "after the sleep stop");

    // Streaming: tokens keep arriving, so the watch ends without stopping anything.
    before = model.turnBodies.length;
    model.script.push({ kind: "slow" });
    const streaming = await createSession(agent.host);
    await agent.host.command("sendText", streaming, { text: "Stream" });
    await agent.host.waitFor(() => model.turnBodies.length > before, WAIT_MS, "the streaming request");
    await new Promise((done) => setTimeout(done, 400));
    await agent.host.call("workspace/powerResumed", { resumedAtMs: Date.now(), graceMs: STREAMING_GRACE_MS });
    await new Promise((done) => setTimeout(done, STREAMING_GRACE_MS + 1_000));
    assert.equal(agent.host.state<{ canStop?: boolean }>(streaming, "control")?.canStop, true, "still running");
    assert.equal(agent.host.state(streaming, "interruption") ?? null, null);
    const works = (agent.host.state<{ activeWorks?: Array<{ foregroundExecutionId?: string }> }>(streaming, "control")?.activeWorks ?? []);
    const expected = works.find((work) => work.foregroundExecutionId)?.foregroundExecutionId;
    await agent.host.command("stop", streaming, expected ? { expectedForegroundExecutionId: expected } : {});
    await agent.host.waitFor(() => agent.host.state<{ canStop?: boolean }>(streaming, "control")?.canStop === false, WAIT_MS, "the stop");
    await expectNoOpenModelRequests(agent.host, streaming, "after stopping a streaming turn");
  } finally {
    await agent.stop();
  }
});

test("a turn running when the agent's input ends (app quit or crash) is Interrupted, not Stopped", { timeout: 300_000 }, async () => {
  const first = startAgent();
  let sessionId = "";
  try {
    const before = model.turnBodies.length;
    model.script.push({ kind: "hang" });
    sessionId = await createSession(first.host);
    await first.host.command("sendText", sessionId, { text: "Wait for the model" });
    await first.host.waitFor(() => model.turnBodies.length > before, WAIT_MS, "the model request");
  } finally {
    // The Host side closes the agent's input while the turn runs (Main or the Host went away).
    await first.stop();
  }
  const second = await reopen(sessionId);
  try {
    const interruption = second.host.state<Interruption | null>(sessionId, "interruption");
    assert.ok(interruption, "the reopened task is Interrupted with Resume, not Stopped");
    assert.equal(interruption.reason, "ended");
  } finally {
    await second.stop();
  }
});
