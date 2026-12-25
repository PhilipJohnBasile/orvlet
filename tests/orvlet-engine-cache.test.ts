// Orvlet Engine prompt cache keys, Stop thinking and the Engine page's cache and parser cards
// (specs/orvlet-engine-cache-and-reasoning.md).
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import test from "node:test";
import { runWithModelInvocationContext } from "../apps/orvlet-cli/packages/contracts/dist/index.js";
import { AiSdkModelAdapter } from "../apps/orvlet-cli/packages/adapters/src/model/runner.ts";
import { derivePromptCacheKey } from "../apps/orvlet-cli/packages/adapters/src/model/prompt-cache-key.ts";
import {
  ApiKeyAccessConfig,
  ProviderApiConfig,
  ProviderConfig,
  createRegistryProviderConfig,
} from "../packages/provider/src/index.ts";
import { endOrvletEngineReasoning, orvletSessionPromptCacheKey } from "../packages/desktop/src/main/orvletEngineReasoning.ts";
import type { OrvletEngineSupervisor } from "../packages/desktop/src/main/orvletEngine.ts";
import { orvletEngineMonitorSnapshotSchema, orvletEngineParsersSchema } from "../packages/shared/src/orvlet-engine-monitor.ts";
import { hostOrvletEngineRequestSchema } from "../packages/shared/src/orvlet-engine.ts";
import { discoveredModelFromEngine } from "../packages/services/src/model-provider/orvletEnginePort.ts";
import {
  cacheSummaryText,
  hitRateText,
  parserRows,
  partitionLabel,
  partitionRows,
  reuseText,
  slotsText,
} from "../packages/ui/src/settings/model-library/engineCacheShared.ts";
import { isOrvletEngineProvider, stopThinkingAction } from "../packages/ui/src/v4/stopThinking.ts";

interface EngineTemplate {
  templateId: string;
  config: { api: { type: string; baseUrl: string; promptCacheKey?: string } };
}

function engineTemplate(): EngineTemplate {
  const catalog = JSON.parse(readFileSync(new URL("../config/provider/orvlet-builtin.json", import.meta.url), "utf8")) as {
    config: { providerConfigRules: { templateRules: EngineTemplate[] } };
  };
  const template = catalog.config.providerConfigRules.templateRules.find((rule) => rule.templateId === "orvlet-engine");
  assert.ok(template, "the builtin catalog has the Orvlet Engine template");
  return template;
}

test("the Orvlet Engine template declares per-task prompt cache keys", () => {
  const template = engineTemplate();
  assert.equal(template.config.api.promptCacheKey, "prompt_cache_key");
  assert.equal(template.config.api.baseUrl, "http://127.0.0.1:0/v1");
});

test("each task's engine requests carry that task's own key, never the session id", { timeout: 30_000 }, async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    bodies.push(JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>);
    const base = { id: "chatcmpl-engine", model: "engine-model", created: 1, object: "chat.completion.chunk" };
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { content: "ok" }, finish_reason: null }] })}\n\n`);
    response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
    response.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  try {
    const template = engineTemplate();
    const registry = createRegistryProviderConfig(
      new ProviderConfig({
        group: "standard-personal",
        access: new ApiKeyAccessConfig({}),
        api: new ProviderApiConfig({
          type: "openai-chat-completions",
          baseUrl: `http://127.0.0.1:${address.port}/v1`,
          promptCacheKey: template.config.api.promptCacheKey as "prompt_cache_key",
        }),
      }),
    );
    if (!registry.ok) throw new Error(JSON.stringify(registry.issues));
    const model = new AiSdkModelAdapter({ env: {}, retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, jitter: false } }).createModel({
      providerId: "orvlet-engine",
      modelId: "engine-model",
      providerConfig: registry.config,
      modelConfig: {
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
        optionSpecs: { maxOutputTokens: { max: 128, map: "{}" }, reasoningLevel: { values: ["default"], map: "{}" } },
      } as never,
      options: { maxOutputTokens: 64, reasoningLevel: "default" },
    });
    const drain = (context: Record<string, unknown>) =>
      runWithModelInvocationContext(context as never, async () => {
        for await (const _event of model.streamText({ messages: [{ role: "user", content: "Hi" }] } as never)) {
          // Drain the stream.
        }
      });
    await drain({ promptCacheScope: "task-one" });
    await drain({ promptCacheScope: "task-one" });
    await drain({ promptCacheScope: "task-two" });
    assert.equal(bodies.length, 3);
    assert.equal(bodies[0]!.prompt_cache_key, derivePromptCacheKey("task-one"));
    assert.equal(bodies[1]!.prompt_cache_key, bodies[0]!.prompt_cache_key, "stable across a task's requests");
    assert.equal(bodies[2]!.prompt_cache_key, derivePromptCacheKey("task-two"));
    assert.notEqual(bodies[2]!.prompt_cache_key, bodies[0]!.prompt_cache_key, "tasks never share a partition");
    assert.doesNotMatch(JSON.stringify(bodies), /task-one|task-two/, "the session id itself is never sent");
    // Main derives exactly the key the agent sends, so Stop thinking reaches the right request.
    assert.equal(orvletSessionPromptCacheKey("task-one"), bodies[0]!.prompt_cache_key);
    assert.equal(orvletSessionPromptCacheKey("  "), undefined);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

function fakeSupervisor(process: "running" | "stopped", port = 1): { supervisor: OrvletEngineSupervisor; endpointCalls: () => number } {
  let calls = 0;
  const supervisor = {
    state: () => ({ process, generation: 1 }),
    endpoint: async () => {
      calls += 1;
      return { baseUrl: `http://127.0.0.1:${port}/v1`, token: "a".repeat(64), generation: 1 };
    },
  } as unknown as OrvletEngineSupervisor;
  return { supervisor, endpointCalls: () => calls };
}

test("Stop thinking posts reasoning_end for the task's key to the running engine only", async () => {
  const stopped = fakeSupervisor("stopped");
  const refused = await endOrvletEngineReasoning(stopped.supervisor, "task-one", async () => {
    throw new Error("must not be called");
  });
  assert.deepEqual(refused, { ok: false, reason: "not-running", message: "The Orvlet Engine is not running." });
  assert.equal(stopped.endpointCalls(), 0, "never starts the engine");
  assert.equal((await endOrvletEngineReasoning(null, "task-one")).ok, false);

  const running = fakeSupervisor("running", 43210);
  const sent: Array<{ url: string; init: RequestInit }> = [];
  const answer = (status: number, body: unknown) => async (url: string | URL | Request, init?: RequestInit) => {
    sent.push({ url: String(url), init: init ?? {} });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  };
  assert.deepEqual(await endOrvletEngineReasoning(running.supervisor, "task-one", answer(200, { success: true }) as typeof fetch), {
    ok: true,
  });
  assert.equal(sent[0]!.url, "http://127.0.0.1:43210/v1/chat/completions/control");
  assert.equal((sent[0]!.init.headers as Record<string, string>).Authorization, `Bearer ${"a".repeat(64)}`);
  assert.deepEqual(JSON.parse(String(sent[0]!.init.body)), {
    action: "reasoning_end",
    prompt_cache_key: derivePromptCacheKey("task-one"),
  });
  assert.doesNotMatch(String(sent[0]!.init.body), /task-one/);
  const missing = await endOrvletEngineReasoning(running.supervisor, "task-one", answer(404, { error: { message: "x" } }) as typeof fetch);
  assert.equal(missing.ok === false && missing.reason, "no-request");
  const notThinking = await endOrvletEngineReasoning(
    running.supervisor,
    "task-one",
    answer(409, { error: { message: "This completion is not thinking." } }) as typeof fetch,
  );
  assert.deepEqual(notThinking, { ok: false, reason: "not-thinking", message: "This completion is not thinking." });
});

test("Stop thinking is offered only for local, writable tasks on an Orvlet Engine provider", async () => {
  const providers = [
    { providerId: "engine", templateId: "orvlet-engine" },
    { providerId: "legacy-engine", templateId: null, config: { api: { baseUrl: "http://127.0.0.1:0/v1" } } },
    { providerId: "ollama", templateId: "ollama", config: { api: { baseUrl: "http://127.0.0.1:11434/v1" } } },
  ];
  assert.equal(isOrvletEngineProvider(providers, "engine"), true);
  assert.equal(isOrvletEngineProvider(providers, "legacy-engine"), true);
  assert.equal(isOrvletEngineProvider(providers, "ollama"), false);
  assert.equal(isOrvletEngineProvider(providers, undefined), false);
  const calls: string[] = [];
  const endEngineReasoning = async ({ sessionId }: { sessionId: string }) => {
    calls.push(sessionId);
    return sessionId === "busy" ? ({ ok: false, reason: "not-thinking", message: "Not thinking." } as const) : ({ ok: true } as const);
  };
  const base = { endEngineReasoning, sessionId: "task-one", remote: false, engineTask: true };
  const action = stopThinkingAction(base);
  assert.ok(action);
  assert.equal(await action(), null);
  assert.equal(await stopThinkingAction({ ...base, sessionId: "busy" })!(), "Not thinking.");
  // A subagent's or workflow actor's read-only live pane passes its own session id.
  assert.equal(await stopThinkingAction({ ...base, sessionId: "sess_subagent_child" })!(), null);
  assert.deepEqual(calls, ["task-one", "busy", "sess_subagent_child"]);
  for (const blocked of [
    { engineTask: false },
    { remote: true },
    { sessionId: null },
    { endEngineReasoning: undefined },
  ]) {
    assert.equal(stopThinkingAction({ ...base, ...blocked }), undefined, JSON.stringify(Object.keys(blocked)));
  }
});

test("engine chat models that can reason offer the reasoning option", () => {
  const model = {
    id: "mlx-community/Qwen3-0.6B-4bit",
    name: "Qwen3-0.6B-4bit",
    source: "huggingface",
    format: "mlx",
    path: "/x",
    sizeBytes: 1,
    kind: "chat" as const,
    readiness: "ready",
    contextTokens: 40_960,
  };
  assert.equal(discoveredModelFromEngine({ ...model, capabilities: ["text", "tools", "reasoning"] }).supportsReasoning, true);
  assert.equal(discoveredModelFromEngine({ ...model, capabilities: ["text", "tools"] }).supportsReasoning, undefined);
  assert.equal(discoveredModelFromEngine({ ...model, kind: "embedding", capabilities: ["reasoning"] }).supportsReasoning, undefined);
});

const cache = {
  enabled: true,
  model: "mlx-community/Qwen3-0.6B-4bit",
  format: "mlx",
  cacheMode: "upstream",
  maximumEntries: 8,
  entries: 2,
  tokens: 1_200,
  bytes: 137_625_600,
  requests: 5,
  hits: 3,
  misses: 2,
  hitRate: 0.6,
  reusedTokens: 1_500,
  promptTokens: 2_900,
  partitions: [
    { id: "pc-0123456789abcdef", retained: false, tokens: 0, bytes: 0, lastUsedAt: 30, requests: 1, hits: 0, misses: 1, reusedTokens: 0, promptTokens: 500 },
    { id: "default", retained: true, tokens: 200, bytes: 1, lastUsedAt: 10, requests: 1, hits: 0, misses: 1, reusedTokens: 0, promptTokens: 400 },
    { id: "pc-fedcba9876543210", retained: true, tokens: 1_000, bytes: 2, lastUsedAt: 20, requests: 3, hits: 3, misses: 0, reusedTokens: 1_500, promptTokens: 2_000 },
  ],
  slots: { count: 1, bytes: 63_774_571, maximumCount: 16, maximumBytes: 17_179_869_184 },
};
const parsers = {
  loaded: {
    model: "mlx-community/Qwen3-0.6B-4bit",
    format: "mlx",
    family: "qwen3",
    toolCalls: { parser: "json", supported: true },
    reasoning: { parser: "think-tags", start: "<think>", end: ["</think>", "<tool_call>"], switchable: true, alwaysOn: false, forcedEnd: "budget-transition" },
    structuredOutput: { method: "token-mask", vocabulary: "byte-level", formats: ["text", "json_object", "json_schema"] },
  },
  available: {
    toolCalls: [{ value: "json", label: "JSON in <tool_call> tags", families: ["qwen3"] }],
    reasoning: [{ value: "think-tags", label: "switchable", families: ["qwen3"] }],
    structuredOutput: [{ value: "json_schema", label: "JSON Schema", families: ["mlx", "gguf"] }],
  },
};

test("the monitor snapshot carries cache statistics and parsers without keys", () => {
  const snapshot = orvletEngineMonitorSnapshotSchema.parse({
    metrics: {
      startedAt: 1,
      uptimeSeconds: 1,
      totals: {
        requests: 0, completed: 0, rejected: 0, failed: 0, cancelled: 0, generationRequests: 0,
        promptTokens: 0, cachedPromptTokens: 0, outputTokens: 0, promptCacheHits: 0, promptCacheReuseRatio: 0,
      },
      live: { generating: false, outputTokens: 0 },
      recent: [],
    },
    system: { physicalBytes: 1 },
    logs: [],
    cache,
    parsers,
  });
  assert.equal(snapshot.cache?.entries, 2);
  assert.equal(snapshot.parsers?.loaded?.family, "qwen3");
  // A partition id is never a key or salt.
  assert.equal(
    orvletEngineMonitorSnapshotSchema.safeParse({ ...snapshot, cache: { ...cache, partitions: [{ ...cache.partitions[0], id: "task-one" }] } }).success,
    false,
  );
  // An older engine without these fields still parses.
  const { cache: _cache, parsers: _parsers, ...older } = snapshot;
  assert.equal(orvletEngineMonitorSnapshotSchema.safeParse(older).success, true);
  // Clear cache names a partition by id only.
  const request = { type: "orvlet-engine-request", requestId: crypto.randomUUID(), operation: "clearCache" };
  assert.equal(hostOrvletEngineRequestSchema.safeParse(request).success, true);
  assert.equal(hostOrvletEngineRequestSchema.safeParse({ ...request, partition: "pc-0123456789abcdef" }).success, true);
  assert.equal(hostOrvletEngineRequestSchema.safeParse({ ...request, partition: "orvlet-secret-key" }).success, false);
});

test("the Engine page's cache and parser rows", () => {
  assert.equal(cacheSummaryText(cache), "2 of 8 partitions kept · 1K tokens · 131 MB");
  assert.equal(cacheSummaryText({ ...cache, enabled: false }), "Prompt reuse is off in this engine.");
  assert.equal(cacheSummaryText({ ...cache, model: null }), "No model loaded; nothing is kept.");
  assert.equal(cacheSummaryText({ ...cache, format: "gguf" }), "GGUF models keep no prompt cache between requests.");
  assert.equal(cacheSummaryText({ ...cache, entries: 0, tokens: 0, bytes: 0 }), "Nothing kept now (up to 8 partitions).");
  assert.equal(reuseText({ ...cache, reusedTokens: 0 }), "Hits 3 of 5 (60%) · reused 0 of 3K prompt tokens since the engine started");
  assert.equal(hitRateText(3, 1), "3 of 4 (75%)");
  assert.equal(hitRateText(0, 0), "No lookups yet");
  assert.equal(partitionLabel("default"), "No key (shared)");
  assert.deepEqual(
    partitionRows(cache).map((row) => row.id),
    ["pc-fedcba9876543210", "default", "pc-0123456789abcdef"],
    "kept partitions first, then the most recently used",
  );
  assert.match(slotsText(cache) ?? "", /^1 saved cache slot, /);
  const rows = parserRows(parsers);
  assert.deepEqual(
    rows.map((row) => row.label),
    ["Model", "Tool calls", "Reasoning", "Structured output"],
  );
  assert.match(rows[2]!.value, /think-tags <think> … <\/think> \/ <tool_call>, switchable; Stop thinking forces the model's own closing sentence/);
  assert.match(rows[3]!.value, /token mask over a byte-level vocabulary: text, json_object, json_schema/);
  assert.deepEqual(parserRows({ ...parsers, loaded: null }), []);
  // The load's architecture patch (specs/orvlet-engine-architecture-model-patches.md, "Record").
  const patched = orvletEngineParsersSchema.parse({
    ...parsers,
    loaded: { ...parsers.loaded, architecturePatch: { modelType: "qwen2", endTokens: ["<|im_end|>"] } },
  });
  const patchedRows = parserRows(patched);
  assert.deepEqual(
    patchedRows.map((row) => row.label),
    ["Model", "Tool calls", "Reasoning", "Structured output", "Architecture patch"],
  );
  assert.equal(patchedRows[4]!.value, "qwen2: turns also end at <|im_end|>");
  assert.equal(
    orvletEngineParsersSchema.safeParse({ ...parsers, loaded: { ...parsers.loaded, architecturePatch: { modelType: "qwen2", endTokens: [] } } }).success,
    false,
    "a record names at least one marker",
  );
});
