// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/plan-step-review.row2028.test.ts
// Row 2028 (specs/plan-step-review.md): the hidden plan-step reviewer on the real agent over stdio
// against two scripted OpenAI-compatible servers on 127.0.0.1: it runs on the review model (not the
// default), is offered only the read-only tool set, cannot run a mutating shell command or write, and
// an answer that is not a valid verdict fails the review.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { access, writeFile } from "node:fs/promises";
import { join } from "node:path";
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

const VERDICT = JSON.stringify({
  verdict: "request_changes",
  summary: "The parser reads one line too many.",
  findings: [{ path: "src/app.ts", line: 3, severity: "major", body: "run(b) is called before b is validated." }],
  readingOrder: [{ path: "src/app.ts", why: "The only changed file." }],
});

let answer: "verdict" | "prose" | "extra-key" = "verdict";

async function startReviewServer(name: string): Promise<ReviewServer> {
  const state: ReviewServer = { port: 0, bodies: [], close: async () => undefined };
  const base = { id: name, created: 1, model: `${name}-model` };
  const server: Server = createServer((request, response) => void handle(request, response).catch(() => response.destroy()));
  async function handle(request: IncomingMessage, response: ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
    const messages = (body.messages as Array<{ role?: string; content?: unknown }> | undefined) ?? [];
    const system = String(messages[0]?.content ?? "");
    const isReview = system.includes("independent reviewer");
    if (isReview) state.bodies.push(body);
    const hasToolResults = messages.some((message) => message.role === "tool");
    const calls = [
      { id: "call_ls", name: "Bash", args: { command: "ls" } },
      { id: "call_touch", name: "Bash", args: { command: "touch pwned.txt" } },
      { id: "call_write", name: "Write", args: { file_path: "pwned2.txt", content: "x" } },
    ];
    const useTools = isReview && !hasToolResults;
    const text = useTools ? "" : isReview ? (answer === "verdict" ? VERDICT : answer === "extra-key" ? VERDICT.replace('"verdict"', '"confidence":1,"verdict"') : "Looks fine to me.") : "Fixture";
    const usage = { prompt_tokens: 1_000, completion_tokens: 100, total_tokens: 1_100 };
    const toolCalls = calls.map((call, index) => ({ index, id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) } }));
    if (!body.stream) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: text || null, ...(useTools ? { tool_calls: toolCalls } : {}) }, finish_reason: useTools ? "tool_calls" : "stop" }], usage }));
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    const delta = useTools ? { role: "assistant", tool_calls: toolCalls } : { role: "assistant", content: text };
    response.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
    response.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: useTools ? "tool_calls" : "stop" }] })}\n\n`);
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
    operationId: `plan-step-${randomUUID()}`,
    sourceLabel: "Rewrite the parser",
    mode: "plan-step",
    files: [{ path: "src/app.ts", patch: PATCH }],
    ...(modelSelection ? { modelSelection } : {}),
  };
}

const READ_ONLY_TOOLS = ["Read", "Grep", "Glob", "Bash", "SpecGrep", "SpecGet", "SpecSlice", "SpecValidate"];

test("row 2028: the step reviewer runs on the review model with a read-only tool set and returns a validated verdict", { timeout: 120_000 }, async () => {
  const host = new FakeHost();
  const agent = runOrvletProtocolAgent({ cwd: home.workspace, env: home.env, input: host.input, output: host.output, presentationSurface: "desktop", version: "test" });
  try {
    answer = "verdict";
    const chosen = await host.call("workspace/reviewChanges", reviewParams({ providerId: "two", modelId: "two-model" }));
    assert.equal(chosen.error, undefined, JSON.stringify(chosen.error));
    const result = chosen.result as { model: { providerId: string; modelId: string }; planStepVerdict: { verdict: string; findings: unknown[]; readingOrder?: unknown[] }; sameModelAsWorker: boolean; findings: unknown[] };
    assert.deepEqual(result.model, { providerId: "two", modelId: "two-model" }, "the review model, not the default");
    assert.equal(result.planStepVerdict.verdict, "request_changes");
    assert.equal(result.planStepVerdict.findings.length, 1);
    assert.equal(result.planStepVerdict.readingOrder?.length, 1);
    assert.deepEqual(result.findings, [], "the manual reviewer's findings are not used in this mode");
    assert.equal(result.sameModelAsWorker, false);
    assert.equal(one.bodies.length, 0, "the default model was not asked");
    assert.equal(two.bodies.length, 2, "a tool round and a final answer");

    // The tool set offered to the model: read-only tools only.
    const offered = ((two.bodies[0]!.tools as Array<{ function: { name: string } }> | undefined) ?? []).map((tool) => tool.function.name);
    for (const name of offered) assert.ok(READ_ONLY_TOOLS.includes(name), `${name} must not be offered`);
    // Grep and Glob are absent when the session searches with the embedded engine; the rest is always there.
    for (const name of ["Read", "Bash"]) assert.ok(offered.includes(name), `${name} is offered`);
    for (const name of ["Write", "Edit", "SpecCreate", "SpecEditFrontmatter", "WebFetch"]) assert.ok(!offered.includes(name), `${name} is not offered`);
    // The Spec read tools are offered when the session's prompt profile registers them (Full); the
    // allowlist itself is covered in the core test.

    // What the reviewer's mutating attempts got back: refused, and nothing was written.
    const toolMessages = ((two.bodies[1]!.messages as Array<{ role?: string; tool_call_id?: string; content?: unknown }>) ?? []).filter((message) => message.role === "tool");
    const byId = new Map(toolMessages.map((message) => [message.tool_call_id, String(message.content)]));
    assert.match(byId.get("call_touch") ?? "", /only read-only shell commands/u);
    assert.match(byId.get("call_write") ?? "", /not available/u);
    assert.doesNotMatch(byId.get("call_ls") ?? "", /tool_use_error/u, "a read-only command ran");
    await assert.rejects(access(join(home.workspace, "pwned.txt")));
    await assert.rejects(access(join(home.workspace, "pwned2.txt")));

    // No review model: the reviewer's own default, and it is recorded as the same model.
    const usual = await host.call("workspace/reviewChanges", reviewParams());
    assert.equal(usual.error, undefined, JSON.stringify(usual.error));
    const usualResult = usual.result as { model: { providerId: string }; sameModelAsWorker: boolean };
    assert.equal(usualResult.model.providerId, "one");
    assert.equal(usualResult.sameModelAsWorker, true);
  } finally {
    host.input.end();
    await agent.catch(() => undefined);
  }
});

test("row 2028: an answer that is not a valid verdict fails the review", { timeout: 120_000 }, async () => {
  const host = new FakeHost();
  const agent = runOrvletProtocolAgent({ cwd: home.workspace, env: home.env, input: host.input, output: host.output, presentationSurface: "desktop", version: "test" });
  try {
    for (const bad of ["prose", "extra-key"] as const) {
      answer = bad;
      const failed = await host.call("workspace/reviewChanges", reviewParams({ providerId: "two", modelId: "two-model" }));
      assert.ok(failed.error, `${bad} is an error`);
      assert.match(JSON.stringify(failed.error), /answer was not valid/u);
      assert.equal(failed.result, undefined);
    }
  } finally {
    answer = "verdict";
    host.input.end();
    await agent.catch(() => undefined);
  }
});
