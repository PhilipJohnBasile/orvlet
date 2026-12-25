// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/change-review-parallel.test.ts
// Parallel /review reviewers (specs/multi-agent-commands.md, "Parallel reviewers and consensus")
// through the real agent over stdio: three scripted OpenAI-compatible servers on 127.0.0.1 stand for
// three providers. The reviews run at the same time (each server holds its answer until all three
// requests arrived), the findings are merged with foundBy, each reviewer's vote and the consensus
// are computed from the findings, a reviewer with an invalid answer is listed without a vote, and an
// unconfigured model is refused before anything runs.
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
  answer: string;
  close(): Promise<void>;
}

let arrived = 0;
let releaseAll: () => void = () => undefined;
let allArrived = new Promise<void>((done) => (releaseAll = done));

async function startReviewServer(name: string, answer: string): Promise<ReviewServer> {
  const state: ReviewServer = { port: 0, bodies: [], answer, close: async () => undefined };
  const base = { id: name, created: 1, model: `${name}-model` };
  const server: Server = createServer((request, response) => void handle(request, response).catch(() => response.destroy()));
  async function handle(request: IncomingMessage, response: ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
    const system = String((body.messages as Array<{ content?: unknown }> | undefined)?.[0]?.content ?? "");
    const isReview = system.includes("careful code reviewer");
    let text = "Fixture";
    if (isReview) {
      state.bodies.push(body);
      arrived += 1;
      if (arrived >= 3) releaseAll();
      // Holding the answer until every reviewer asked proves the reviews run at the same time.
      let notParallel: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([allArrived, new Promise((_, fail) => (notParallel = setTimeout(() => fail(new Error("not parallel")), 10_000)))]);
      clearTimeout(notParallel);
      text = state.answer;
    }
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

const answerOne = JSON.stringify({
  findings: [
    { path: "src/app.ts", startLine: 2, endLine: 3, severity: "high", priority: "P1", title: "Unvalidated input reaches run()", body: "readInput() is passed to run() without validation." },
    { path: "src/app.ts", startLine: 1, endLine: 1, severity: "low", priority: "P3", title: "Constant could be inlined", body: "Minor." },
  ],
  summary: "One real bug.",
});
const answerTwo = JSON.stringify({
  findings: [
    { path: "src/app.ts", startLine: 3, endLine: 3, severity: "high", priority: "P0", title: "run() receives unvalidated input", body: "Untrusted input reaches run(), which executes it. Validate it first; this is a security hole." },
  ],
  summary: "Blocking security issue.",
});

let one: ReviewServer;
let two: ReviewServer;
let three: ReviewServer;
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
  one = await startReviewServer("one", answerOne);
  two = await startReviewServer("two", answerTwo);
  three = await startReviewServer("three", "I looked at it and it seems fine overall.");
  home = await createAcpHome(one.port);
  await writeFile(
    home.env.ORVLET_PERSONAL_PROVIDER_CONFIG_FILE!,
    JSON.stringify({
      schemaVersion: 1,
      config: {
        providerConfigRules: {
          providerRules: [providerRule("one", one, "one-model"), providerRule("two", two, "two-model"), providerRule("three", three, "three-model")],
        },
        modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
        defaultModelSelection: { providerId: "one", modelId: "one-model" },
      },
    }),
  );
});

after(async () => {
  await one.close();
  await two.close();
  await three.close();
  await home.cleanup();
});

function reviewParams(reviewers: unknown) {
  return {
    workspace: { workspacePath: home.workspace, workspaceKey: home.workspace },
    operationId: `review-${randomUUID()}`,
    sourceLabel: "changes on feature since main",
    files: [{ path: "src/app.ts", patch: PATCH }],
    reviewers,
  };
}

test("three reviewers on three providers run at the same time; findings merge and the consensus is computed", { timeout: 120_000 }, async () => {
  const host = new FakeHost();
  const agent = runOrvletProtocolAgent({ cwd: home.workspace, env: home.env, input: host.input, output: host.output, presentationSurface: "desktop", version: "test" });
  try {
    const response = await host.call(
      "workspace/reviewChanges",
      reviewParams([
        { focus: "general", modelSelection: { providerId: "one", modelId: "one-model" } },
        { focus: "general", modelSelection: { providerId: "two", modelId: "two-model" } },
        { focus: "general", modelSelection: { providerId: "three", modelId: "three-model" } },
      ]),
    );
    assert.equal(response.error, undefined, JSON.stringify(response.error));
    const result = response.result as {
      findings: Array<{ title: string; priority?: string; foundBy?: number[]; body: string }>;
      reviewers: Array<{ status: string; vote?: string; findingCount?: number; error?: string; model: { providerId: string } }>;
      consensus: { vote: string; accept: number; revise: number; reject: number };
      usage: { totalTokens: number };
      model: { providerId: string };
    };
    assert.equal(one.bodies.length, 1);
    assert.equal(two.bodies.length, 1);
    assert.equal(three.bodies.length, 1);
    assert.equal(one.bodies[0]!.model, "one-model");
    assert.equal(two.bodies[0]!.model, "two-model");

    assert.deepEqual(
      result.reviewers.map((reviewer) => [reviewer.model.providerId, reviewer.status, reviewer.vote ?? null, reviewer.findingCount ?? null]),
      [
        ["one", "done", "revise", 2],
        ["two", "done", "reject", 1],
        ["three", "failed", null, null],
      ],
    );
    assert.match(result.reviewers[2]!.error ?? "", /not valid/u);
    // One revise and one reject: a tie goes to the stricter vote.
    assert.deepEqual(result.consensus, { vote: "reject", accept: 0, revise: 1, reject: 1 });
    // The duplicate finding is merged: the highest priority, the longer body, found by reviewers 1 and 2.
    assert.equal(result.findings.length, 2);
    assert.equal(result.findings[0]!.priority, "P0");
    assert.deepEqual(result.findings[0]!.foundBy, [1, 2]);
    assert.match(result.findings[0]!.body, /security hole/u);
    assert.deepEqual(result.findings[1]!.foundBy, [1]);
    assert.equal(result.model.providerId, "one");
    assert.equal(result.usage.totalTokens, 2_200, "the usage of the reviewers that answered");
  } finally {
    host.input.end();
    await agent.catch(() => undefined);
  }
});

test("--parallel focus prompts reach the reviewers, and an unconfigured model is refused before anything runs", { timeout: 120_000 }, async () => {
  const host = new FakeHost();
  const agent = runOrvletProtocolAgent({ cwd: home.workspace, env: home.env, input: host.input, output: host.output, presentationSurface: "desktop", version: "test" });
  try {
    const before = one.bodies.length + two.bodies.length + three.bodies.length;
    const refused = await host.call(
      "workspace/reviewChanges",
      reviewParams([
        { focus: "general", modelSelection: { providerId: "one", modelId: "one-model" } },
        { focus: "general", modelSelection: { providerId: "one", modelId: "missing" } },
      ]),
    );
    assert.ok(refused.error, "refused");
    assert.match(JSON.stringify(refused.error), /one\/missing is not a configured, enabled model/u);
    assert.equal(one.bodies.length + two.bodies.length + three.bodies.length, before, "nothing ran");

    arrived = 0;
    allArrived = new Promise<void>((done) => (releaseAll = done));
    const oneBefore = one.bodies.length;
    const response = await host.call(
      "workspace/reviewChanges",
      reviewParams([{ focus: "correctness" }, { focus: "security" }, { focus: "tests" }]),
    );
    assert.equal(response.error, undefined, JSON.stringify(response.error));
    // Without a model every reviewer uses the review model (here the default model, provider one).
    const prompts = one.bodies.slice(oneBefore).map((body) => String((body.messages as Array<{ content: string }>)[0]!.content));
    assert.equal(prompts.length, 3);
    assert.ok(prompts.some((prompt) => /Focus on correctness/u.test(prompt)));
    assert.ok(prompts.some((prompt) => /Focus on security/u.test(prompt)));
    assert.ok(prompts.some((prompt) => /Focus on tests and maintainability/u.test(prompt)));
    const result = response.result as { consensus: { vote: string; revise: number }; findings: Array<{ foundBy?: number[] }> };
    assert.deepEqual(result.consensus, { vote: "revise", accept: 0, revise: 3, reject: 0 });
    assert.deepEqual(result.findings[0]!.foundBy, [1, 2, 3], "the same finding from three reviewers is one finding");
  } finally {
    host.input.end();
    await agent.catch(() => undefined);
  }
});
