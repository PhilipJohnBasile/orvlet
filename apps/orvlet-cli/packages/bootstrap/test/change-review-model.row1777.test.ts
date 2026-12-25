// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/change-review-model.row1777.test.ts
// Row 1777 (specs/multi-agent-commands.md, "Review delivery"): the `/review` model setting reaches the
// one reviewer through `workspace/reviewChanges` `modelSelection`, so the review runs on a model other
// than the task's default; an unconfigured model is refused before anything runs. The real agent over
// stdio against two scripted OpenAI-compatible servers on 127.0.0.1.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { PassThrough } from "node:stream";
import test, { after, before } from "node:test";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.ts";
import { createAcpHome, type AcpHome } from "./acp-harness.ts";

interface ReviewServer {
  port: number;
  bodies: Array<Record<string, unknown>>;
  close(): Promise<void>;
}

const ANSWER = JSON.stringify({
  findings: [{ path: "src/app.ts", startLine: 2, endLine: 3, severity: "high", priority: "P1", title: "Unvalidated input reaches run()", body: "Validate it first." }],
  summary: "One bug.",
});

async function startReviewServer(name: string): Promise<ReviewServer> {
  const state: ReviewServer = { port: 0, bodies: [], close: async () => undefined };
  const base = { id: name, created: 1, model: `${name}-model` };
  const server: Server = createServer((request, response) => void handle(request, response).catch(() => response.destroy()));
  async function handle(request: IncomingMessage, response: ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
    const system = String((body.messages as Array<{ content?: unknown }> | undefined)?.[0]?.content ?? "");
    const isReview = system.includes("careful code reviewer");
    if (isReview) state.bodies.push(body);
    const text = isReview ? ANSWER : "Fixture";
    const usage = { prompt_tokens: 1_000, completion_tokens: 100, total_tokens: 1_100 };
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
  readonly progress: Array<Record<string, unknown>> = [];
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
    if (message.method === "workspace/reviewChangesProgress") {
      this.progress.push(message.params as Record<string, unknown>);
      return;
    }
    if (typeof message.method === "string" && message.id !== undefined) {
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
      const timer = setTimeout(() => fail(new Error(`${method} timed out`)), timeoutMs);
      this.waiting.set(id, (message) => {
        clearTimeout(timer);
        done(message);
      });
    });
    this.input.write(`${JSON.stringify({ id, method, ...(params === undefined ? {} : { params }) })}\n`);
    return response;
  }
}

const PATCH = "@@ -1,3 +1,4 @@\n const a = 1;\n-const b = 2;\n+const b = readInput();\n+run(b);\n export { a };\n";

let one: ReviewServer;
let two: ReviewServer;
let home: AcpHome;

function providerRule(providerId: string, server: ReviewServer, modelId: string) {
  return {
    providerId,
    templateId: "local-openai-compatible",
    providerName: providerId,
    enabled: true,
    config: {
      group: "standard-personal",
      access: { type: "api-key" },
      api: { type: "openai-chat-completions", baseUrl: `http://127.0.0.1:${server.port}/v1` },
      personalModelIds: [modelId],
    },
  };
}

before(async () => {
  one = await startReviewServer("one");
  two = await startReviewServer("two");
  home = await createAcpHome(one.port);
  await writeFile(
    home.env.ORVLET_PERSONAL_PROVIDER_CONFIG_FILE!,
    JSON.stringify({
      schemaVersion: 1,
      config: {
        providerConfigRules: { providerRules: [providerRule("one", one, "one-model"), providerRule("two", two, "two-model")] },
        modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
        defaultModelSelection: { providerId: "one", modelId: "one-model" },
      },
    }),
  );
});

after(async () => {
  await one.close();
  await two.close();
  await home.cleanup();
});

function reviewParams(modelSelection?: { providerId: string; modelId: string }) {
  return {
    workspace: { workspacePath: home.workspace, workspaceKey: home.workspace },
    operationId: `review-${randomUUID()}`,
    sourceLabel: "changes on feature since main",
    files: [{ path: "src/app.ts", patch: PATCH }],
    ...(modelSelection ? { modelSelection } : {}),
  };
}

test("row 1777: the review model setting runs the one reviewer on that model, not the default", { timeout: 120_000 }, async () => {
  const host = new FakeHost();
  const agent = runOrvletProtocolAgent({ cwd: home.workspace, env: home.env, input: host.input, output: host.output, presentationSurface: "desktop", version: "test" });
  try {
    const usual = await host.call("workspace/reviewChanges", reviewParams());
    assert.equal(usual.error, undefined, JSON.stringify(usual.error));
    assert.equal((usual.result as { model: { providerId: string } }).model.providerId, "one");
    assert.equal(one.bodies.length, 1);
    assert.equal(two.bodies.length, 0);

    const chosen = await host.call("workspace/reviewChanges", reviewParams({ providerId: "two", modelId: "two-model" }));
    assert.equal(chosen.error, undefined, JSON.stringify(chosen.error));
    const result = chosen.result as { model: { providerId: string; modelId: string }; findings: Array<{ title: string }> };
    assert.deepEqual(result.model, { providerId: "two", modelId: "two-model" });
    assert.equal(two.bodies.length, 1);
    assert.equal(two.bodies[0]!.model, "two-model");
    assert.equal(one.bodies.length, 1, "the default model was not asked");
    assert.equal(result.findings[0]?.title, "Unvalidated input reaches run()");

    const before = one.bodies.length + two.bodies.length;
    const refused = await host.call("workspace/reviewChanges", reviewParams({ providerId: "two", modelId: "missing" }));
    assert.ok(refused.error, "refused");
    assert.match(JSON.stringify(refused.error), /two\/missing is not a configured, enabled model/u);
    assert.equal(one.bodies.length + two.bodies.length, before, "nothing ran");
  } finally {
    host.input.end();
    await agent.catch(() => undefined);
  }
});
