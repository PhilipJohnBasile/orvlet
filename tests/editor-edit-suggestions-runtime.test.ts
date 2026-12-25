// Run with: pnpm exec tsx --test tests/editor-edit-suggestions-runtime.test.ts
// Edit suggestions end to end below the renderer (specs/edit-suggestions.md): the Local Host's
// editor completion service with its text generator wired to the agent runtime's real
// `generateWorkspaceText` and the real OpenAI-compatible model adapter, against a scripted fake model
// server on 127.0.0.1. Nothing reaches a real provider.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import test from "node:test";
import { AiSdkModelAdapter } from "../apps/orvlet-cli/packages/adapters/src/model/runner.ts";
import { generateWorkspaceText } from "../apps/orvlet-cli/packages/core/src/runtime/methods/workspace-generate-text.ts";
import { ApiKeyAccessConfig, ProviderApiConfig, ProviderConfig, createRegistryProviderConfig } from "../packages/provider/src/index.ts";
import { createEditorCompletionService } from "../packages/services/src/editor-completions/editorCompletionService.ts";
import { EDIT_REGION_END, EDIT_REGION_START } from "../packages/shared/src/editorEditSuggestions.ts";

const SELECTION = { providerId: "local-server", modelId: "fixture-coder", options: { reasoningLevel: "off" } };
const REWRITE = "const a = getUser(1);\nconst b = getUser(2);\n";

function chunk(text: string, size: number): string[] {
  return Array.from({ length: Math.ceil(text.length / size) }, (_, index) => text.slice(index * size, index * size + size));
}

// OpenAI Chat Completions, streamed: answers every request with the rewritten region in small chunks.
function respond(body: Record<string, unknown>, response: ServerResponse): void {
  const base = { id: "chatcmpl-edit", model: "fixture-coder", created: 1 };
  const usage = { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60 };
  const answer = `${EDIT_REGION_START}${REWRITE}${EDIT_REGION_END}`;
  if (!body.stream) {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: answer }, finish_reason: "stop" }], usage }));
    return;
  }
  response.writeHead(200, { "content-type": "text/event-stream" });
  const send = (delta: Record<string, unknown>, finish: string | null = null, extra: Record<string, unknown> = {}) =>
    response.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`);
  for (const piece of chunk(answer, 7)) send({ content: piece });
  send({}, "stop", { usage });
  response.end("data: [DONE]\n\n");
}

async function withFakeModel(run: (baseUrl: string, bodies: Record<string, unknown>[]) => Promise<void>): Promise<void> {
  const bodies: Record<string, unknown>[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const part of request) chunks.push(Buffer.from(part));
    const body = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
    bodies.push({ ...body, url: request.url });
    respond(body, response);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  try {
    await run(`http://127.0.0.1:${address.port}/v1`, bodies);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

function modelFactory(baseUrl: string) {
  const registry = createRegistryProviderConfig(
    new ProviderConfig({ group: "standard-personal", access: new ApiKeyAccessConfig(), api: new ProviderApiConfig({ type: "openai-chat-completions", baseUrl }) }),
  );
  if (!registry.ok) throw new Error(JSON.stringify(registry.issues));
  const adapter = new AiSdkModelAdapter({ env: {}, retry: { maxAttempts: 1 } });
  return () =>
    adapter.createModel({
      providerId: SELECTION.providerId,
      modelId: SELECTION.modelId,
      providerConfig: registry.config,
      modelConfig: {
        enabled: true,
        properties: {
          contextWindow: 32768,
          requiresMfjsToolSchema: false,
          inputFormat: { supportsText: true, supportsImage: false },
          outputFormat: { supportsText: true },
          supportsToolCall: true,
          supportsJsonSchemaOutput: false,
          supportsNativeWebSearch: false,
          supportsMidConversationSystem: true,
        },
        optionSpecs: { maxOutputTokens: { max: 4096, map: "{}" }, reasoningLevel: { values: ["off"], map: "{}" } },
      } as never,
      options: { reasoningLevel: "off" },
    });
}

const noopTelemetry = { run: <T>(fn: () => T) => fn(), setResultType() {}, finishCompleted() {}, finishFailed() {}, finishCancelled() {} };

// The members of AgentRuntime the workspace text path uses.
function runtimeStub(factory: ReturnType<typeof modelFactory>) {
  let counter = 0;
  return {
    sessionId: "sess_edit_suggestions",
    config: { taskType: "interactive", titleGeneration: { timeoutMs: 20_000 } },
    rootTraceContext: { traceId: "trace-edit-suggestions" },
    agentTelemetry: { actorKind: "main", detached: () => noopTelemetry },
    modelFactory: factory,
    getSessionModelSelection: () => SELECTION,
    workspaceRoot: "/tmp/edit-suggestions-workspace",
    sessionStore: { readTarget: async () => null, messages: async () => [] },
    createModelStatusSink: () => ({ publish: async () => {} }),
    createEvent: (type: string, payload: unknown) => ({ id: `evt_${(counter += 1)}`, type, payload, timestamp: new Date().toISOString() }),
    appendEvent: async () => {},
    extractToolCallsFromResult: (result: { toolCalls?: unknown[] }) => result.toolCalls ?? [],
    buildContextUsageSnapshot: () => ({}),
    buildContextUsageBreakdownFromSnapshot: () => [],
    logContextUsageSnapshot: () => {},
    shouldStreamModelText: () => true,
    emitModelStreamingEvent: async () => {},
  } as never;
}

test("suggestEdit through the agent runtime's model layer against a fake local OpenAI-compatible server", async () => {
  await withFakeModel(async (baseUrl, bodies) => {
    const runtime = runtimeStub(modelFactory(baseUrl));
    const service = createEditorCompletionService({
      fileAllowed: async () => true,
      currentModel: async () => SELECTION,
      describeProvider: () => ({
        providerId: SELECTION.providerId,
        name: "Local server",
        apiType: "openai-chat-completions",
        baseUrl,
        local: true,
        keyless: true,
        privacyFilter: false,
        engine: false,
      }),
      generateText: async (params) =>
        generateWorkspaceText.call(
          runtime,
          { selection: params.selection as never, prompt: params.prompt, querySource: params.querySource, maxOutputTokens: params.maxOutputTokens },
          { abortSignal: params.signal },
        ),
    });
    const result = await service.suggestEdit({
      requestId: "edit-runtime-1",
      workspacePath: "/tmp/edit-suggestions-workspace",
      path: "/tmp/edit-suggestions-workspace/user.ts",
      fileName: "user.ts",
      languageId: "ts",
      before: "import { getUser } from './api';\n",
      region: "const a = getUser(1);\nconst b = fetchUser(2);\n",
      after: "",
      cursor: 21,
      recentEdits: [{ before: "const a = fetchUser(1);", after: "const a = getUser(1);" }],
    });
    assert.equal(result.status, "ok", JSON.stringify(result));
    assert.equal(result.status === "ok" && result.region, REWRITE);
    assert.equal(bodies.length, 1, "one model request, no retry");
    assert.equal(bodies[0]!.url, "/v1/chat/completions");
    assert.equal(bodies[0]!.model, "fixture-coder");
    const sent = JSON.stringify(bodies[0]!.messages);
    assert.ok(sent.includes("editable_region_start"), "the region markers reach the model");
    assert.ok(sent.includes("const b = fetchUser(2);"), "the region reaches the model");
    assert.ok(sent.includes("const a = fetchUser(1);"), "the recent edit reaches the model");
    assert.ok(!sent.includes("/tmp/edit-suggestions-workspace"), "no path is sent");
  });
});
