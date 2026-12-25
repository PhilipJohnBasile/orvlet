// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/model-priority-v153-row-1119.test.ts
// Exercise the production provider adapter and observe only its request priority class.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { runWithModelInvocationContext } from "@orvlet/contracts";
import { ORVLET_ENGINE_PLACEHOLDER_BASE_URL } from "@orvlet/shared";
import {
  ApiKeyAccessConfig,
  ProviderApiConfig,
  ProviderConfig,
  createRegistryProviderConfig,
} from "@orvlet/provider";
import { AiSdkModelAdapter } from "../src/model/runner.ts";

const MODEL_CONFIG = {
  enabled: true,
  properties: {
    contextWindow: 8192,
    requiresMfjsToolSchema: false,
    inputFormat: { supportsText: true },
    outputFormat: { supportsText: true },
    supportsToolCall: false,
    supportsJsonSchemaOutput: false,
    supportsNativeWebSearch: false,
    supportsMidConversationSystem: true,
  },
  optionSpecs: {
    maxOutputTokens: { max: 128, map: "{}" },
    reasoningLevel: { values: ["default"], map: "{}" },
  },
} as never;

async function capturePriority(input: {
  endpoint: "engine" | "custom";
  operation: string;
  actorKind?: string;
  sessionType: "main" | "subagent" | "other";
  method: "generate" | "stream";
}): Promise<string | undefined> {
  let priority: string | undefined;
  const server = createServer((request, response) => {
    const value = request.headers["x-orvlet-priority"];
    priority = Array.isArray(value) ? value.join(",") : value;
    request.resume();
    response.writeHead(400, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { message: "recorded fixture request", type: "invalid_request_error" } }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");

  try {
    const endpoint = `http://127.0.0.1:${address.port}/v1`;
    const created = createRegistryProviderConfig(
      new ProviderConfig({
        group: "standard-personal",
        access: new ApiKeyAccessConfig({}),
        api: new ProviderApiConfig({
          type: "openai-chat-completions",
          baseUrl: input.endpoint === "engine" ? ORVLET_ENGINE_PLACEHOLDER_BASE_URL : endpoint,
        }),
      }),
    );
    if (!created.ok) throw new Error(JSON.stringify(created.issues));

    const adapter = new AiSdkModelAdapter({
      env: {},
      retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, jitter: false },
    });
    const model = adapter.createModel({
      providerId: input.endpoint === "engine" ? "orvlet-engine" : "custom-local",
      modelId: "priority-test-model",
      providerConfig: created.config,
      modelConfig: MODEL_CONFIG,
      ...(input.endpoint === "engine"
        ? {
            requestDependencies: {
              requestAuth: {
                source: {
                  async resolve() {
                    return { apiKey: "fixture-key", baseUrl: endpoint };
                  },
                },
              },
            },
          }
        : {}),
    });
    const context = {
      modelRequestSessionType: input.sessionType,
      modelCall: {
        operation: input.operation,
        ...(input.actorKind ? { actorKind: input.actorKind } : {}),
      },
    } as never;
    const request = {
      messages: [{ role: "user", content: "hello" }],
      options: { maxOutputTokens: 16, reasoningLevel: "default" },
    } as never;

    if (input.method === "generate") {
      await assert.rejects(
        runWithModelInvocationContext(context, () => model.generateText(request)),
      );
    } else {
      const events = runWithModelInvocationContext(context, () => model.streamText(request));
      await assert.rejects(async () => {
        for await (const _event of events) {
          // Drain the one recorded request.
        }
      });
    }
    return priority;
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

test("Orvlet Engine agent turns send interactive priority in generation and streaming", async () => {
  assert.equal(
    await capturePriority({
      endpoint: "engine",
      operation: "agent_step",
      actorKind: "main",
      sessionType: "main",
      method: "generate",
    }),
    "interactive",
  );
  assert.equal(
    await capturePriority({
      endpoint: "engine",
      operation: "agent_step",
      actorKind: "subagent",
      sessionType: "subagent",
      method: "stream",
    }),
    "interactive",
  );
});

test("Orvlet Engine maintenance sidecars send background priority", async () => {
  for (const [operation, method] of [
    ["context_compaction", "stream"],
    ["session_title_generation", "generate"],
    ["goal_title_generation", "generate"],
    ["goal_completion_verification", "generate"],
    ["workspace_git_commit_message", "generate"],
    ["project_memory_extract", "generate"],
    ["read_session_context_extract", "generate"],
    ["read_session_context_synthesize", "generate"],
  ] as const) {
    assert.equal(
      await capturePriority({
        endpoint: "engine",
        operation,
        actorKind: "system",
        sessionType: "other",
        method,
      }),
      "background",
      `${operation} must not compete as an interactive turn`,
    );
  }
});

test("the exact resolved session type is authoritative, and custom local endpoints get no Engine header", async () => {
  assert.equal(
    await capturePriority({
      endpoint: "engine",
      operation: "session_title_generation",
      actorKind: "system",
      sessionType: "main",
      method: "generate",
    }),
    "interactive",
  );
  assert.equal(
    await capturePriority({
      endpoint: "engine",
      operation: "agent_step",
      actorKind: "main",
      sessionType: "other",
      method: "stream",
    }),
    "background",
  );
  assert.equal(
    await capturePriority({
      endpoint: "custom",
      operation: "session_title_generation",
      actorKind: "system",
      sessionType: "other",
      method: "stream",
    }),
    undefined,
  );
});
