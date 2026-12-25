// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-permission-profile-memory.test.ts
// (the runtime is loaded from the built @orvlet/core and @orvlet/adapters packages: build them first
// after changes). End to end through the real agent over stdio with an isolated home and a scripted
// OpenAI-compatible model:
// - permission profiles (specs/permission-profiles.md): a widening profile is refused without the
//   user's confirmation, accepted with it, and sandboxes the task's Bash commands; a narrowing
//   profile needs no confirmation and its read-only sandbox denies writes (real sandbox-exec);
// - the shell environment policy (specs/shell-environment-policy.md): a Bash command does not see a
//   secret-looking variable of the agent's environment unless the project allowlists it;
// - instruction controls (specs/instruction-controls.md): AGENTS.override.md replaces AGENTS.md,
//   and the per-task memory switch removes the memory index from the next request and survives a
//   restart of the agent.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test, { after, before } from "node:test";
import { resolveProjectMemoryRoot } from "@orvlet/core";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.ts";
import { createAcpHome, type AcpHome } from "./acp-harness.ts";

const sandboxAvailable = process.platform === "darwin";

type Step = { kind: "text"; text: string } | { kind: "toolCall"; id: string; name: string; arguments: Record<string, unknown> };

interface Model {
  port: number;
  bodies: Array<Record<string, unknown>>;
  script: Step[];
  close(): Promise<void>;
}

async function startModel(): Promise<Model> {
  const state: Model = { port: 0, bodies: [], script: [], close: async () => undefined };
  const base = { id: "fixture", created: 1, model: "fixture-model", object: "chat.completion.chunk" };
  const server: Server = createServer((request, response) => void handle(request, response).catch(() => response.destroy()));
  async function handle(request: IncomingMessage, response: ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
    const offersTools = Array.isArray(body.tools) && body.tools.length > 0;
    const step: Step = offersTools ? (state.script.shift() ?? { kind: "text", text: "Done." }) : { kind: "text", text: "Fixture title" };
    if (offersTools) state.bodies.push(body);
    if (!body.stream) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "Fixture" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    const send = (delta: Record<string, unknown>, finish: string | null = null) =>
      response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    if (step.kind === "text") {
      send({ role: "assistant", content: step.text });
      send({}, "stop");
    } else {
      send({ role: "assistant", tool_calls: [{ index: 0, id: step.id, type: "function", function: { name: step.name, arguments: JSON.stringify(step.arguments) } }] });
      send({}, "tool_calls");
    }
    response.write(`data: ${JSON.stringify({ ...base, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`);
    response.end("data: [DONE]\n\n");
  }
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  state.port = (server.address() as { port: number }).port;
  state.close = async () => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  };
  return state;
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
      // Settings turn project memory on (the Host's runtime preferences).
      const result =
        message.method === "session/requestRuntimePreferences"
          ? { nativeSearchEnhancementsEnabled: false, memoryEnabled: true }
          : {};
      this.input.write(`${JSON.stringify({ id: message.id, result })}\n`);
      return;
    }
    if (typeof message.method === "string" || message.id === undefined || message.id === null) return;
    this.waiting.get(message.id)?.(message);
    this.waiting.delete(message.id);
  }
  call(method: string, params?: unknown, timeoutMs = 20_000): Promise<Message> {
    const id = this.nextId++;
    const response = new Promise<Message>((done, fail) => {
      const timer = setTimeout(() => fail(new Error(`${method} timed out`)), timeoutMs);
      this.waiting.set(id, (message) => {
        clearTimeout(timer);
        done(message);
      });
    });
    this.input.write(`${JSON.stringify({ id, method, ...(params === undefined ? {} : { params }) })}\n`);
    return response;
  }
  async command(type: string, sessionId: string | null, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const response = await this.call("v4/command", { commandId: randomUUID(), clientId: this.clientId, sessionId, type, payload, issuedAt: Date.now() });
    assert.equal(response.error, undefined, JSON.stringify(response.error));
    return response.result as Record<string, unknown>;
  }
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

let model: Model;
let home: AcpHome;

before(async () => {
  model = await startModel();
  home = await createAcpHome(model.port);
  // The agent's own environment carries a secret and an allowlisted token (test values).
  home.env.FIXTURE_SERVICE_TOKEN = "service-secret-7";
  home.env.NPM_TOKEN = "npm-allowed-7";
  await writeFile(
    join(home.home, ".orvlet", "cli", "command-sandbox.json"),
    JSON.stringify({
      version: 1,
      projects: {
        [home.workspace]: {
          mode: "full-access",
          network: "on",
          autoApprove: false,
          environment: { inherit: "all", secretAllowlist: ["NPM_TOKEN"] },
        },
      },
    }),
  );
  await writeFile(join(home.workspace, "AGENTS.md"), "BASE-RULES-7: shared instructions.\n");
  await writeFile(join(home.workspace, "AGENTS.override.md"), "OVERRIDE-RULES-7: local instructions.\n");
  const memoryRoot = resolveProjectMemoryRoot({
    cliStorageRoot: join(home.home, ".orvlet", "cli"),
    workspacePath: home.workspace,
  });
  await mkdir(memoryRoot, { recursive: true });
  await writeFile(join(memoryRoot, "MEMORY.md"), "- MEMORY-MARKER-7: remembered fact\n");
});

after(async () => {
  await model.close();
  await home.cleanup();
});

function startAgent() {
  const host = new FakeHost();
  const agent = runOrvletProtocolAgent({ cwd: home.workspace, env: home.env, input: host.input, output: host.output, presentationSurface: "desktop", version: "test" });
  return { host, stop: async () => { host.input.end(); await agent.catch(() => undefined); } };
}

async function subscribe(host: FakeHost, sessionId: string): Promise<void> {
  const subscribed = await host.call("v4/conversation/subscribe", { topic: `conversation/${sessionId}`, connectionId: `c-${randomUUID()}`, clientMode: "desktop-continuous" });
  assert.equal(subscribed.error, undefined, JSON.stringify(subscribed.error));
}

function ranSince(host: FakeHost, fromFrame: number): boolean {
  return host.frames.slice(fromFrame).some((wire) => {
    const payload = (wire as { frame?: { payload?: Record<string, unknown> } }).frame?.payload;
    return ((payload?.deltas ?? []) as Array<{ op?: string; patch?: { control?: { canStop?: boolean } } }>).some(
      (delta) => delta.op === "state.updated" && delta.patch?.control?.canStop === true,
    );
  });
}

async function runTurn(host: FakeHost, sessionId: string, text: string): Promise<void> {
  const before = model.bodies.length;
  const fromFrame = host.frames.length;
  await host.command("sendText", sessionId, { text });
  await host.waitFor(() => model.bodies.length > before && ranSince(host, fromFrame), 30_000, "the turn to start");
  await host.waitFor(() => host.state<{ canStop?: boolean }>(sessionId, "control")?.canStop === false, 30_000, "the turn to finish");
}

async function create(host: FakeHost, extra: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  return host.command("createSession", null, { workspaceId: home.workspace, config: { mode: "yolo" }, ...extra });
}

/** Runs one Bash command through the model and returns the request that carried its result. */
async function bash(host: FakeHost, sessionId: string, command: string): Promise<string> {
  model.script.push(
    { kind: "toolCall", id: `call_${randomUUID().slice(0, 8)}`, name: "Bash", arguments: { command, description: "Probe" } },
    { kind: "text", text: "Checked." },
  );
  await runTurn(host, sessionId, "Run the probe");
  return JSON.stringify(model.bodies.at(-1)!.messages);
}

const PROBE =
  'echo "PROBE S=${ORVLET_COMMAND_SANDBOX:-none} T=${FIXTURE_SERVICE_TOKEN:-none} N=${NPM_TOKEN:-none}"; (echo x > written-by-task.txt && echo WRITE=ok) || echo WRITE=denied';

test("a widening profile is refused without confirmation and an unknown id is refused", { timeout: 60_000 }, async () => {
  const { host, stop } = startAgent();
  try {
    const widening = await create(host, { permissionProfile: { id: "workspace" } });
    assert.equal(widening.status, "failed");
    assert.equal(widening.reasonCode, "fault.permissionProfile.wideningNotConfirmed");
    assert.match(String(widening.message), /without asking/u, "the refusal names what the profile would allow");
    const unknown = await create(host, { permissionProfile: { id: "no-such-profile", allowWidening: true } });
    assert.equal(unknown.status, "failed");
    assert.equal(unknown.reasonCode, "fault.permissionProfile.notFound");
  } finally {
    await stop();
  }
});

test("a confirmed profile sandboxes the task; secrets stay out; the override is the instruction file", { timeout: 120_000, skip: sandboxAvailable ? false : "macOS sandbox only" }, async () => {
  const { host, stop } = startAgent();
  try {
    const created = await create(host, { permissionProfile: { id: "workspace", allowWidening: true } });
    assert.equal(created.status, "accepted", JSON.stringify(created));
    const sessionId = (created.result as { sessionId: string }).sessionId;
    await subscribe(host, sessionId);
    await host.waitFor(
      () => host.state<{ permissionProfile?: { name: string } }>(sessionId, "config")?.permissionProfile?.name === "Workspace",
      10_000,
      "config.permissionProfile",
    );
    const request = await bash(host, sessionId, PROBE);
    assert.match(request, /PROBE S=workspace-write T=none N=npm-allowed-7/u, "the task's profile, not the project's Full access");
    assert.match(request, /WRITE=ok/u);
    const first = JSON.stringify(model.bodies.at(-2)!.messages);
    assert.match(first, /OVERRIDE-RULES-7/u);
    assert.doesNotMatch(first, /BASE-RULES-7/u, "AGENTS.md is replaced by AGENTS.override.md");
  } finally {
    await stop();
  }
});

test("a narrowing profile needs no confirmation and its sandbox denies writes", { timeout: 120_000, skip: sandboxAvailable ? false : "macOS sandbox only" }, async () => {
  const { host, stop } = startAgent();
  try {
    const created = await create(host, { permissionProfile: { id: "read-only" } });
    assert.equal(created.status, "accepted", JSON.stringify(created));
    const sessionId = (created.result as { sessionId: string }).sessionId;
    await subscribe(host, sessionId);
    const request = await bash(host, sessionId, PROBE);
    assert.match(request, /PROBE S=read-only T=none N=npm-allowed-7/u);
    assert.match(request, /WRITE=denied/u, "even Full access mode cannot write through a read-only profile");
  } finally {
    await stop();
  }
});

test("the per-task memory switch removes the memory index and survives a restart", { timeout: 120_000 }, async () => {
  const first = startAgent();
  let sessionId = "";
  try {
    const created = await create(first.host);
    sessionId = (created.result as { sessionId: string }).sessionId;
    await subscribe(first.host, sessionId);
    await runTurn(first.host, sessionId, "Hello");
    assert.match(JSON.stringify(model.bodies.at(-1)!.messages), /MEMORY-MARKER-7/u, "memory is on by default");
    assert.deepEqual(first.host.state<{ taskMemory?: unknown }>(sessionId, "config")?.taskMemory, { enabled: true });

    const off = await first.host.command("setTaskMemory", sessionId, { enabled: false });
    assert.equal(off.status, "accepted", JSON.stringify(off));
    await first.host.waitFor(
      () => first.host.state<{ taskMemory?: { enabled: boolean } }>(sessionId, "config")?.taskMemory?.enabled === false,
      5_000,
      "config.taskMemory",
    );
    const again = await first.host.command("setTaskMemory", sessionId, { enabled: false });
    assert.equal(again.status, "noop");
    await runTurn(first.host, sessionId, "Next");
    assert.doesNotMatch(JSON.stringify(model.bodies.at(-1)!.messages), /MEMORY-MARKER-7/u, "no memory index while off");
  } finally {
    await first.stop();
  }

  const second = startAgent();
  try {
    await subscribe(second.host, sessionId);
    await second.host.waitFor(() => second.host.state(sessionId, "config") !== undefined, 15_000, "the snapshot");
    await runTurn(second.host, sessionId, "After restart");
    assert.doesNotMatch(JSON.stringify(model.bodies.at(-1)!.messages), /MEMORY-MARKER-7/u, "the choice survives a restart");
    assert.deepEqual(second.host.state<{ taskMemory?: unknown }>(sessionId, "config")?.taskMemory, { enabled: false });
  } finally {
    await second.stop();
  }
});

test("the snapshot config reports the per-task delegation mode and the command changes it (row 1787)", { timeout: 120_000 }, async () => {
  const { host, stop } = startAgent();
  try {
    const created = await create(host);
    const sessionId = (created.result as { sessionId: string }).sessionId;
    await subscribe(host, sessionId);
    await host.waitFor(
      () => host.state<{ subagentDelegation?: string }>(sessionId, "config")?.subagentDelegation === "proactive",
      10_000,
      "config.subagentDelegation default",
    );
    const off = await host.command("setSubagentDelegation", sessionId, { mode: "off" });
    assert.equal(off.status, "accepted", JSON.stringify(off));
    const again = await host.command("setSubagentDelegation", sessionId, { mode: "off" });
    assert.equal(again.status, "noop");
    const onRequest = await host.command("setSubagentDelegation", sessionId, { mode: "on_request" });
    assert.equal(onRequest.status, "accepted", JSON.stringify(onRequest));
  } finally {
    await stop();
  }
});
