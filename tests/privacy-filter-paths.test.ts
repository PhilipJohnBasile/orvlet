// Run with: pnpm exec tsx --test tests/privacy-filter-paths.test.ts
// Every model-request path of the agent runtime goes through the privacy filter
// (specs/privacy-filter.md, "Where it runs"). A fake cloud provider (HTTP on 127.0.0.1, marked
// `endpointLocality: "remote"`) records every request body; each path is driven through the real
// runtime function and the real model adapter, and no raw value may arrive at the provider while the
// answer comes back with the real values. Local providers and a disabled filter are untouched.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import test from "node:test";
import { AiSdkModelAdapter } from "../apps/orvlet-cli/packages/adapters/src/model/runner.ts";
import { runModelTextRequest } from "../apps/orvlet-cli/packages/core/src/runtime/methods/model.ts";
import { createRuntimeModel } from "../apps/orvlet-cli/packages/core/src/runtime/methods/runtime-model.ts";
import { runCompactSummaryModelRequest } from "../apps/orvlet-cli/packages/core/src/runtime/methods/compact-summary-model-request.ts";
import {
  generateTitleCandidate,
  SESSION_TITLE_QUERY_SOURCE,
} from "../apps/orvlet-cli/packages/core/src/runtime/methods/title-generation-sidecar.ts";
import { generateWorkspaceText } from "../apps/orvlet-cli/packages/core/src/runtime/methods/workspace-generate-text.ts";
import { reviewApprovalRequest } from "../apps/orvlet-cli/packages/core/src/runtime/approval-review.ts";
import { drainPrivacyRedactions } from "../apps/orvlet-cli/packages/core/src/runtime/helpers/privacy-redactions.ts";
import { withPrivacyFilter } from "../apps/orvlet-cli/packages/adapters/src/model/privacy-filter-executor.ts";
import { PrivacyFilterTaskStore } from "../apps/orvlet-cli/packages/adapters/src/model/privacy-filter-store.ts";
import { runWithModelInvocationContext } from "../apps/orvlet-cli/packages/contracts/dist/index.js";
import { PRIVACY_FILTER_CATEGORIES } from "../packages/shared/src/privacy-filter/index.ts";
import {
  ApiKeyAccessConfig,
  ProviderApiConfig,
  ProviderConfig,
  createRegistryProviderConfig,
  type ProviderPrivacyFilterConfig,
} from "../packages/provider/src/index.ts";

const EMAIL = "ana.silva@example.com";
const SECRET = "sk-proj-Q7rT2mX9vLp4Kd8Wz3Hn6Yb1";
const TERM = "Globex Corporation";
const RAW_VALUES = [EMAIL, SECRET, TERM];
const SELECTION = { providerId: "cloud", modelId: "fixture-model", options: { reasoningLevel: "off" } };

interface Captured {
  raw: string;
  body: Record<string, unknown>;
}

function placeholdersIn(text: string): string[] {
  return [...new Set(text.match(/\[[A-Z]{2,12}_\d{1,6}\]/g) ?? [])];
}

function chunk(text: string, size: number): string[] {
  return Array.from({ length: Math.ceil(text.length / size) }, (_, index) => text.slice(index * size, index * size + size));
}

// OpenAI Chat Completions: echoes the placeholders it received, split into 3-character chunks so
// every placeholder crosses chunk boundaries; answers a request offering Write with a Write call.
function respond(body: Record<string, unknown>, raw: string, response: ServerResponse): void {
  const seen = placeholdersIn(raw);
  const reply = `Noted ${seen.join(" ")}`;
  const base = { id: "chatcmpl-fixture", model: "fixture-model", created: 1 };
  const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
  const tools = (body.tools as { function?: { name?: string } }[] | undefined) ?? [];
  const wantsWrite = tools.some((tool) => tool.function?.name === "Write");
  if (!body.stream) {
    const content = JSON.stringify({ title: reply, decision: "approve", risk: "low", reason: reply });
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({
      ...base,
      object: "chat.completion",
      choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
      usage,
    }));
    return;
  }
  response.writeHead(200, { "content-type": "text/event-stream" });
  const send = (delta: Record<string, unknown>, finish: string | null = null, extra: Record<string, unknown> = {}) =>
    response.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`);
  for (const piece of chunk(reply, 3)) send({ content: piece });
  if (wantsWrite) {
    const args = JSON.stringify({ file_path: "/tmp/privacy-filter-fixture.env", content: `OWNER=${seen.join(",")}` });
    send({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "Write", arguments: "" } }] });
    for (const piece of chunk(args, 4)) send({ tool_calls: [{ index: 0, function: { arguments: piece } }] });
    send({}, "tool_calls", { usage });
  } else {
    send({}, "stop", { usage });
  }
  response.end("data: [DONE]\n\n");
}

async function withFakeProvider(run: (baseUrl: string, captured: Captured[]) => Promise<void>): Promise<void> {
  const captured: Captured[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const part of request) chunks.push(Buffer.from(part));
    const raw = Buffer.concat(chunks).toString();
    const body = JSON.parse(raw) as Record<string, unknown>;
    captured.push({ raw, body });
    respond(body, raw, response);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  try {
    await run(`http://127.0.0.1:${address.port}/v1`, captured);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

function createModelFactory(baseUrl: string, privacyFilter?: ProviderPrivacyFilterConfig) {
  const registry = createRegistryProviderConfig(
    new ProviderConfig({
      group: "standard-personal",
      access: new ApiKeyAccessConfig(),
      api: new ProviderApiConfig({
        type: "openai-chat-completions",
        baseUrl,
        ...(privacyFilter ? { privacyFilter } : {}),
      }),
    }),
  );
  if (!registry.ok) throw new Error(JSON.stringify(registry.issues));
  const adapter = new AiSdkModelAdapter({ env: {}, retry: { maxAttempts: 1 } });
  return (target: { selection: { options?: { reasoningLevel?: string } } }) =>
    adapter.createModel({
      providerId: "cloud",
      modelId: "fixture-model",
      providerConfig: registry.config,
      modelConfig: {
        enabled: true,
        properties: {
          contextWindow: 131072,
          requiresMfjsToolSchema: false,
          inputFormat: { supportsText: true, supportsImage: false },
          outputFormat: { supportsText: true },
          supportsToolCall: true,
          supportsJsonSchemaOutput: false,
          supportsNativeWebSearch: false,
          supportsMidConversationSystem: true,
        },
        optionSpecs: {
          maxOutputTokens: { max: 4096, map: "{}" },
          reasoningLevel: { values: ["off"], map: "{}" },
        },
      } as never,
      options: { reasoningLevel: target.selection.options?.reasoningLevel ?? "off" },
    });
}

const noopTelemetry = {
  run: <T>(fn: () => T) => fn(),
  setResultType() {},
  finishCompleted() {},
  finishFailed() {},
  finishCancelled() {},
};

let eventCounter = 0;

// The members of AgentRuntime the model paths use; everything else is absent.
function runtimeStub(input: {
  sessionId: string;
  modelFactory: ReturnType<typeof createModelFactory>;
  taskType?: string;
  parentSessionId?: string;
  lastUserMessage?: string;
}) {
  return {
    sessionId: input.sessionId,
    shutdownSignal: new AbortController().signal,
    config: {
      taskType: input.taskType ?? "interactive",
      ...(input.parentSessionId ? { parentSessionId: input.parentSessionId } : {}),
      titleGeneration: { timeoutMs: 20_000 },
    },
    rootTraceContext: { traceId: `trace-${input.sessionId}` },
    registry: { getMetadata: () => undefined },
    agentTelemetry: { actorKind: "main", detached: () => noopTelemetry },
    modelFactory: input.modelFactory,
    getSessionModelSelection: () => SELECTION,
    workspaceRoot: "/tmp/privacy-filter-workspace",
    sessionStore: {
      readTarget: async () => ({ objective: `Invoice ${TERM} and mail ${EMAIL}` }),
      messages: async () => [
        {
          info: { role: "user" },
          parts: [{ type: "text", text: input.lastUserMessage ?? `Please email ${EMAIL}` }],
        },
      ],
    },
    createModelStatusSink: () => ({ publish: async () => {} }),
    createEvent: (type: string, payload: unknown) => ({ id: `evt_${(eventCounter += 1)}`, type, payload, timestamp: new Date().toISOString() }),
    appendEvent: async () => {},
    extractToolCallsFromResult: (result: { toolCalls?: unknown[] }) => result.toolCalls ?? [],
    buildContextUsageSnapshot: () => ({}),
    buildContextUsageBreakdownFromSnapshot: () => [],
    logContextUsageSnapshot: () => {},
    shouldStreamModelText: () => true,
    emitModelStreamingEvent: async () => {},
  } as never;
}

function assertNoRawValue(captured: Captured[], from: number, path: string): void {
  assert.ok(captured.length > from, `${path}: the provider received a request`);
  for (const request of captured.slice(from)) {
    for (const value of RAW_VALUES) {
      assert.ok(!request.raw.includes(value), `${path}: ${value} reached the provider`);
    }
    assert.ok(placeholdersIn(request.raw).length > 0, `${path}: the request carries placeholders`);
  }
}

const FILTER: ProviderPrivacyFilterConfig = { enabled: true, endpointLocality: "remote", terms: [TERM] };

async function agentStep(runtime: never, content: string) {
  const model = createRuntimeModel(runtime, { selection: SELECTION as never });
  return runModelTextRequest.call(runtime, {
    assistantMessageId: "msg_fixture" as never,
    events: [],
    maxOutputTokens: 256,
    messages: [
      { role: "system", content: `You work for ${TERM}.` },
      { role: "user", content },
    ],
    model,
    tools: [
      {
        name: "Write",
        description: "Writes a file.",
        inputSchema: {
          type: "object",
          properties: { file_path: { type: "string" }, content: { type: "string" } },
          required: ["file_path", "content"],
        },
      },
    ] as never,
    traceContext: { traceId: "trace", sessionId: "sess" } as never,
  });
}

test("main turn, subagent and workflow actor requests are filtered and share the task's mapping", async () => {
  await withFakeProvider(async (baseUrl, captured) => {
    const modelFactory = createModelFactory(baseUrl, FILTER);
    const main = runtimeStub({ sessionId: "sess_main", modelFactory });
    const result = await agentStep(main, `Mail ${EMAIL} the key ${SECRET}.`);
    assertNoRawValue(captured, 0, "main turn");
    assert.equal(result.text, `Noted [TERM_1] ${EMAIL} ${SECRET}`.replace("[TERM_1]", TERM));
    // The Write call gets the real values, split across stream chunks.
    assert.deepEqual(result.toolCalls?.[0]?.input, {
      file_path: "/tmp/privacy-filter-fixture.env",
      content: `OWNER=${TERM},${EMAIL},${SECRET}`,
    });
    // The runtime collected placeholders (never values) for the next model_complete.
    assert.deepEqual(drainPrivacyRedactions(main)?.placeholders, ["[TERM_1]", "[EMAIL_1]", "[SECRET_1]"]);

    const subagent = runtimeStub({ sessionId: "sess_sub", taskType: "subagent_child", parentSessionId: "sess_main", modelFactory });
    const before = captured.length;
    await agentStep(subagent, `Look up ${EMAIL} and bob@example.org`);
    assertNoRawValue(captured, before, "subagent");
    assert.match(captured.at(-1)!.raw, /\[EMAIL_1\] and \[EMAIL_2\]/, "the subagent reuses the task's numbering");

    const actor = runtimeStub({ sessionId: "sess_actor", taskType: "workflow_child", parentSessionId: "sess_main", modelFactory });
    const actorStart = captured.length;
    const actorResult = await agentStep(actor, `Report to ${EMAIL} for ${TERM}`);
    assertNoRawValue(captured, actorStart, "workflow actor");
    assert.ok(actorResult.text.includes(EMAIL));
  });
});

test("context compaction requests are filtered", async () => {
  await withFakeProvider(async (baseUrl, captured) => {
    const runtime = runtimeStub({ sessionId: "sess_compact", modelFactory: createModelFactory(baseUrl, FILTER) });
    const result = await runCompactSummaryModelRequest({
      model: createRuntimeModel(runtime, { selection: SELECTION as never }),
      request: {
        maxOutputTokens: 512,
        messages: [
          { role: "user", content: `Earlier: ${EMAIL} shared ${SECRET} with ${TERM}.` },
          { role: "user", content: "Summarize the conversation." },
        ],
        modelCall: { operation: "context_compaction" } as never,
        traceContext: { traceId: "trace" } as never,
      },
    });
    assertNoRawValue(captured, 0, "compaction");
    assert.ok(result.text.includes(EMAIL) && result.text.includes(SECRET), result.text);
  });
});

test("title generation requests are filtered", async () => {
  await withFakeProvider(async (baseUrl, captured) => {
    const runtime = runtimeStub({ sessionId: "sess_title", modelFactory: createModelFactory(baseUrl, FILTER) });
    const title = await generateTitleCandidate.call(runtime, `Send the ${TERM} invoice to ${EMAIL}`, {
      querySource: SESSION_TITLE_QUERY_SOURCE,
      traceContext: { traceId: "trace" } as never,
    });
    assertNoRawValue(captured, 0, "title generation");
    assert.ok(title?.title.includes(EMAIL), JSON.stringify(title));
  });
});

test("approval reviewer requests are filtered", async () => {
  await withFakeProvider(async (baseUrl, captured) => {
    const runtime = runtimeStub({
      sessionId: "sess_review",
      modelFactory: createModelFactory(baseUrl, FILTER),
      lastUserMessage: `Email the ${TERM} report to ${EMAIL}`,
    });
    await reviewApprovalRequest.call(runtime, {
      mode: "suggest",
      timeoutMs: 20_000,
      toolName: "Bash",
      input: { command: `echo report | mail ${EMAIL}` },
      riskLevel: "high",
    });
    assertNoRawValue(captured, 0, "approval reviewer");
  });
});

test("workspace text requests (commit messages, change review) are filtered", async () => {
  await withFakeProvider(async (baseUrl, captured) => {
    const runtime = runtimeStub({ sessionId: "sess_ws", modelFactory: createModelFactory(baseUrl, FILTER) });
    const result = await generateWorkspaceText.call(runtime, {
      selection: SELECTION as never,
      prompt: `Write a commit message for: rotate ${SECRET} for ${TERM}, notify ${EMAIL}`,
      querySource: "git_commit_message",
    } as never);
    assertNoRawValue(captured, 0, "workspace text");
    assert.ok(JSON.stringify(result).includes(EMAIL));
  });
});

test("local providers and a disabled filter send the request unchanged, byte for byte", async () => {
  await withFakeProvider(async (baseUrl, captured) => {
    const bodies: string[] = [];
    for (const privacyFilter of [
      undefined,
      // Enabled, but the endpoint is on this Mac: never filtered.
      { enabled: true, terms: [TERM] } satisfies ProviderPrivacyFilterConfig,
      // A cloud-marked endpoint with the filter off.
      { enabled: false, endpointLocality: "remote", terms: [TERM] } satisfies ProviderPrivacyFilterConfig,
    ]) {
      const runtime = runtimeStub({ sessionId: `sess_local_${bodies.length}`, modelFactory: createModelFactory(baseUrl, privacyFilter) });
      const start = captured.length;
      await agentStep(runtime, `Mail ${EMAIL} the key ${SECRET}.`);
      bodies.push(captured.slice(start).map((request) => request.raw).join("\n"));
      for (const value of RAW_VALUES) assert.ok(bodies.at(-1)!.includes(value), `unfiltered request keeps ${value}`);
      assert.equal(drainPrivacyRedactions(runtime), undefined, "nothing is reported without a filter");
    }
    assert.equal(bodies[1], bodies[0], "a local provider with the filter on is untouched");
    assert.equal(bodies[2], bodies[0], "a disabled filter is untouched");
  });
});

test("a large task is masked within budget, and the cached history is not rescanned", async () => {
  const filler = "const value = computeSomething(input, options); // plain code line with no personal data\n".repeat(24);
  const messages = Array.from({ length: 2_000 }, (_, index) => ({
    role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
    // Every message is distinct, so the first request scans all of it.
    content:
      `// message ${index} at ${new Date(1_700_000_000_000 + index * 60_000).toISOString()}\n${filler}` +
      (index % 10 === 0 ? `contact user${index}@example.com key sk-live-${index}Abc9xYz8wVu7tSr6q` : ""),
  }));
  const chars = messages.reduce((sum, message) => sum + message.content.length, 0);
  // Masking alone, through the executor wrapper with a provider that answers nothing.
  const store = new PrivacyFilterTaskStore();
  let sentChars = 0;
  const filtered = withPrivacyFilter(
    {
      generateText: async () => ({ text: "", finishReason: "stop", usage: {} }),
      async *streamText(request) {
        sentChars = JSON.stringify(request.messages).length;
        yield { type: "finish", finishReason: "stop", usage: {} };
      },
    },
    { categories: PRIVACY_FILTER_CATEGORIES, terms: [TERM] },
    store,
  );
  const maskTimings: number[] = [];
  for (let round = 0; round < 3; round += 1) {
    const started = performance.now();
    await runWithModelInvocationContext({ privacyFilter: { sessionId: "sess_large" } }, async () => {
      for await (const _event of filtered.streamText({
        messages: [...messages, { role: "user", content: `round ${round}` }],
        options: { maxOutputTokens: 64, reasoningLevel: "off" },
      })) {
        // drain
      }
    });
    maskTimings.push(performance.now() - started);
  }
  // End to end through the fake provider, for reference.
  let endToEndMs = 0;
  await withFakeProvider(async (baseUrl, captured) => {
    const runtime = runtimeStub({ sessionId: "sess_large_http", modelFactory: createModelFactory(baseUrl, FILTER) });
    const model = createRuntimeModel(runtime, { selection: SELECTION as never });
    const started = performance.now();
    for await (const _event of model.streamText({ messages, options: { maxOutputTokens: 64 } } as never)) {
      // drain
    }
    endToEndMs = performance.now() - started;
    assert.ok(!captured.at(-1)!.raw.includes("@example.com"));
  });
  console.log(
    `privacy filter large task: ${messages.length} messages, ${(chars / 1024 / 1024).toFixed(2)} MiB (${(sentChars / 1024 / 1024).toFixed(2)} MiB sent); ` +
      `masking ${maskTimings.map((ms) => `${ms.toFixed(0)} ms`).join(", ")} (first, then cached); ` +
      `end to end through the fake provider ${endToEndMs.toFixed(0)} ms`,
  );
  assert.ok(maskTimings[0]! < 3_000, `first masking took ${maskTimings[0]} ms`);
  assert.ok(maskTimings[2]! < maskTimings[0]!, "later requests reuse cached masking");
});
