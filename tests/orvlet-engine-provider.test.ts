// Orvlet Engine provider binding (specs/orvlet-engine.md, "Provider binding"): the endpoint and token
// follow the running engine per request, only for Orvlet Engine providers, and never reach config.
import assert from "node:assert/strict";
import test from "node:test";
import { createProviderRequestAuthResolver } from "../packages/services/src/model-provider/providerRequestAuth.ts";
import { discoveredModelFromEngine } from "../packages/services/src/model-provider/orvletEnginePort.ts";
import { discoveredModelConfig } from "../packages/services/src/model-provider/providerModelDiscoveryService.ts";
import { AiSdkModelExecution } from "../apps/orvlet-cli/packages/adapters/src/model/model-execution.ts";
import {
  ApiKeyAccessConfig,
  ProviderApiConfig,
  ProviderConfig,
  createRegistryProviderConfig,
} from "../packages/provider/src/index.ts";
import {
  ORVLET_ENGINE_PLACEHOLDER_BASE_URL,
  hostOrvletEngineRequestSchema,
  hostOrvletEngineResultSchema,
  isOrvletEngineBaseUrl,
  orvletEngineOutputMessageSchema,
} from "../packages/shared/src/orvlet-engine.ts";
import { orvletProviderRuntimeHeadersResponseSchema } from "../packages/shared/src/index.ts";
import { engineHeadline } from "../packages/ui/src/settings/local-models/orvletEngineShared.ts";
import { orvletEngineMenuStatus } from "../packages/desktop/src/main/desktopEngineMenu.ts";

const TOKEN = "cd".repeat(32);
const request = {
  requestId: "synthetic-request", sessionId: "synthetic-session", reason: "model-request" as const,
  workspace: { workspaceKey: "/qa", workspacePath: "/qa" },
  providerId: "engine", modelSelection: { providerId: "engine", modelId: "mlx-community/Qwen3-0.6B-4bit" },
};

function resolverFor(templateId: string | undefined, engine?: { endpoint(): Promise<{ baseUrl: string; token: string; generation: number }>; load?(): Promise<unknown> }) {
  const provider = { templateId, config: { access: {}, api: { type: "openai-chat-completions", baseUrl: ORVLET_ENGINE_PLACEHOLDER_BASE_URL } } };
  const registry = {
    getProvider: (id: string) => (id === "engine" ? provider : undefined),
    getModel: (providerId: string) => (providerId === "engine" ? { config: { enabled: true } } : undefined),
  };
  let loads = 0;
  const resolve = createProviderRequestAuthResolver({
    start: async () => {},
    registry: registry as never,
    credentialStore: { load: async () => { loads++; return null; } },
    ...(engine ? { orvletEngine: { load: async () => ({ process: "running", generation: 1 }), ...engine } } : {}),
  });
  return { resolve, loads: () => loads };
}

test("an Orvlet Engine provider gets the running engine's endpoint and token for each request", async () => {
  let generation = 0;
  const { resolve, loads } = resolverFor("orvlet-engine", {
    endpoint: async () => ({ baseUrl: `http://127.0.0.1:${50_000 + ++generation}/v1`, token: TOKEN, generation }),
  });
  const first = await resolve(request);
  assert.deepEqual(first, { headersApplied: true, requestAuth: { apiKey: TOKEN, baseUrl: "http://127.0.0.1:50001/v1" } });
  const second = await resolve(request);
  assert.equal(second.headersApplied && second.requestAuth.baseUrl, "http://127.0.0.1:50002/v1");
  assert.equal(loads(), 0, "no stored credential is read");
  assert.equal(orvletProviderRuntimeHeadersResponseSchema.safeParse(first).success, true);
});

test("without an engine (remote or web host) or when it cannot start, the request fails closed", async () => {
  assert.equal((await resolverFor("orvlet-engine").resolve(request)).headersApplied, false);
  const failing = await resolverFor("orvlet-engine", { endpoint: async () => { throw new Error("did not start"); } }).resolve(request);
  assert.equal(failing.headersApplied, false);
  assert.match(failing.headersApplied ? "" : failing.errorMessage ?? "", /did not start/u);
  // Another provider with the same placeholder address is not the engine and has no credential. As a
  // keyless loopback provider it proceeds with an empty credential (specs/unified-memory-lease-broker.md,
  // "Host path"); it never receives the engine's token or endpoint.
  let engineEndpointCalls = 0;
  const other = await resolverFor("local-openai-compatible", {
    endpoint: async () => {
      engineEndpointCalls++;
      return { baseUrl: "http://127.0.0.1:1/v1", token: TOKEN, generation: 1 };
    },
  }).resolve(request);
  assert.deepEqual(other, { headersApplied: true, requestAuth: {} });
  assert.equal(engineEndpointCalls, 0);
});

test("the protocol accepts only a loopback 127.0.0.1 engine endpoint", () => {
  for (const baseUrl of ["http://127.0.0.1:1234/v1", "http://127.0.0.1:65535/v1"]) assert.equal(isOrvletEngineBaseUrl(baseUrl), true);
  for (const baseUrl of ["https://127.0.0.1:1234/v1", "http://localhost:1234/v1", "http://10.0.0.2:1234/v1", "http://127.0.0.1:1234/v1/x", "http://127.0.0.1.evil.example:1/v1"]) {
    assert.equal(isOrvletEngineBaseUrl(baseUrl), false, baseUrl);
    assert.equal(
      orvletProviderRuntimeHeadersResponseSchema.safeParse({ headersApplied: true, requestAuth: { apiKey: TOKEN, baseUrl } }).success,
      false,
      baseUrl,
    );
  }
});

function binding(baseUrl: string) {
  const result = createRegistryProviderConfig(new ProviderConfig({
    group: "standard-personal",
    access: new ApiKeyAccessConfig(),
    api: new ProviderApiConfig({ type: "openai-chat-completions", baseUrl }),
  }));
  if (!result.ok) throw new Error("Invalid synthetic provider fixture");
  return new AiSdkModelExecution({ env: {} }).bindModel({
    providerId: "engine", modelId: "m", providerConfig: result.config, supportsJsonSchemaOutput: false,
    optionSpecs: { maxOutputTokens: { map: "{}" }, reasoningLevel: { map: "{}" } },
  });
}

test("the agent applies the engine endpoint only to a provider stored with the placeholder", () => {
  const engine = binding(ORVLET_ENGINE_PLACEHOLDER_BASE_URL).resolveRequest({
    options: { maxOutputTokens: 64, reasoningLevel: "off" },
    requestAuth: { apiKey: TOKEN, baseUrl: "http://127.0.0.1:50123/v1" },
  });
  assert.equal(engine.baseURL, "http://127.0.0.1:50123/v1");
  const other = binding("http://127.0.0.1:11434/v1").resolveRequest({
    options: { maxOutputTokens: 64, reasoningLevel: "off" },
    requestAuth: { apiKey: TOKEN, baseUrl: "http://127.0.0.1:50123/v1" },
  });
  assert.equal(other.baseURL, "http://127.0.0.1:11434/v1", "a user-configured endpoint is never redirected");
  const unsafe = binding(ORVLET_ENGINE_PLACEHOLDER_BASE_URL).resolveRequest({
    options: { maxOutputTokens: 64, reasoningLevel: "off" },
    requestAuth: { apiKey: TOKEN, baseUrl: "http://attacker.example/v1" },
  });
  assert.equal(unsafe.baseURL, ORVLET_ENGINE_PLACEHOLDER_BASE_URL);
});

test("Host ↔ Main engine messages are schema checked", () => {
  const requestId = crypto.randomUUID();
  assert.equal(hostOrvletEngineRequestSchema.safeParse({ type: "orvlet-engine-request", requestId, operation: "load", model: "m" }).success, true);
  assert.equal(hostOrvletEngineRequestSchema.safeParse({ type: "orvlet-engine-request", requestId, operation: "delete" }).success, false);
  assert.equal(hostOrvletEngineResultSchema.safeParse({
    type: "orvlet-engine-result", requestId, ok: true,
    endpoint: { baseUrl: "http://127.0.0.1:5/v1", token: "short", generation: 1 },
  }).success, false, "a malformed token is refused");
  assert.equal(orvletEngineOutputMessageSchema.safeParse({ type: "ready", protocol: 1, pid: 1, port: 0, version: "x", capabilities: [] }).success, false);
});

test("engine catalog entries become discovered models with their serving window", () => {
  const base = { name: "n", source: "huggingface", path: "/m", sizeBytes: 4_000_000_000, quantization: "4-bit", readiness: "" };
  const mlx = discoveredModelFromEngine({ ...base, id: "mlx", format: "mlx", kind: "chat", contextTokens: 40_960 });
  assert.equal(mlx.contextWindow, 40_960);
  assert.equal(mlx.kind, "chat");
  const gguf = discoveredModelFromEngine({ ...base, id: "gguf", format: "gguf", kind: "chat", contextTokens: 131_072 });
  assert.equal(gguf.contextWindow, 32_768);
  assert.equal(gguf.maxContextWindow, 131_072);
  const loaded = discoveredModelFromEngine({ ...base, id: "gguf", format: "gguf", kind: "chat", contextTokens: 131_072 }, { id: "gguf", contextTokens: 65_536 });
  assert.equal(loaded.contextWindow, 65_536);
  assert.equal(loaded.loaded, true);
});

test("engine chat models advertise JSON Schema output, and discovery pins it in their configuration", () => {
  const base = { name: "n", source: "huggingface", path: "/m", sizeBytes: 1, quantization: "4-bit", readiness: "" };
  assert.equal(discoveredModelFromEngine({ ...base, id: "mlx", format: "mlx", kind: "chat", contextTokens: 8192 }).supportsJsonSchemaOutput, true);
  assert.equal(discoveredModelFromEngine({ ...base, id: "gguf", format: "gguf", kind: "chat", contextTokens: 8192 }).supportsJsonSchemaOutput, true);
  assert.equal(discoveredModelFromEngine({ ...base, id: "embed", format: "mlx", kind: "embedding", contextTokens: 512 }).supportsJsonSchemaOutput, undefined);
  const inherited = {
    enabled: true,
    properties: {
      contextWindow: 32_768,
      inputFormat: { supportsText: true, supportsImage: false, supportsVideo: false, supportsAudio: false, supportsPdf: false },
      outputFormat: { supportsText: true },
      supportsToolCall: true,
      supportsJsonSchemaOutput: false,
      supportsNativeWebSearch: false,
      supportsMidConversationSystem: false,
      requiresMfjsToolSchema: false,
    },
    optionSpecs: { maxOutputTokens: { max: 8192, map: "{}" }, reasoningLevel: { values: ["default"], map: "{}" } },
  };
  // A bare id with only this fact still gets a configuration that turns structured output on.
  const config = discoveredModelConfig(
    inherited as never,
    { modelId: "mlx", supportsJsonSchemaOutput: true, kind: "chat" },
    { localChatCompletions: true, runtime: "orvlet-engine" },
  ) as { properties: { supportsJsonSchemaOutput?: boolean } } | undefined;
  assert.equal(config?.properties.supportsJsonSchemaOutput, true);
  const other = discoveredModelConfig(
    inherited as never,
    { modelId: "x", contextWindow: 4096, kind: "chat" },
    { localChatCompletions: true, runtime: "ollama" },
  ) as { properties: { supportsJsonSchemaOutput?: boolean } };
  assert.equal(other.properties.supportsJsonSchemaOutput, false, "an unreported value keeps the inherited one");
});

test("the Local models card and the menu bar describe the engine state", () => {
  assert.match(engineHeadline({ process: "stopped", generation: 0 }).text, /Not running/u);
  assert.equal(engineHeadline({ process: "running", port: 5555, generation: 1 }).tone, "green");
  assert.match(engineHeadline({ process: "running", port: 5555, generation: 1 }).text, /127\.0\.0\.1:5555/u);
  assert.equal(orvletEngineMenuStatus({ process: "unavailable", generation: 0 }), "Orvlet Engine: not included");
  const status = {
    state: "ready" as const, model: { id: "m", name: "Qwen3-8B-4bit", format: "mlx", contextTokens: 40_960, weightsBytes: 4.3 * 1024 ** 3,
      loadedAt: 0, loadSeconds: 2, supportsTools: true },
    memory: { budgetBytes: 1, availableBytes: 1, reservedBytes: 0, mlxActiveBytes: 0, mlxCacheBytes: 0, mlxPeakBytes: 0, physicalBytes: 1 },
    conditions: { memoryPressure: 0, thermalState: 0, lowPowerMode: false }, requestsServed: 0, requestsWaiting: 0,
    promptReuse: true, retainedPromptTokens: 0, lastReusedPromptTokens: 0, idleUnloadSeconds: 900,
  };
  assert.equal(orvletEngineMenuStatus({ process: "running", generation: 1, status }), "Orvlet Engine: Qwen3-8B-4bit (4.3 GB)");
});

test("Add as provider takes tool calling from the engine catalog: Text for a template without tools", () => {
  const base = { name: "n", source: "orvlet", path: "/m", sizeBytes: 1, quantization: "4-bit", readiness: "", format: "mlx", kind: "chat" as const, contextTokens: 32_768 };
  // specs/orvlet-engine.md, `supports_tools`: Gemma 3's template renders no tools; Qwen3's does.
  const gemma = discoveredModelFromEngine({ ...base, id: "gemma-3", capabilities: ["text"] });
  const qwen = discoveredModelFromEngine({ ...base, id: "qwen3", capabilities: ["text", "tools", "reasoning"] });
  const older = discoveredModelFromEngine({ ...base, id: "older-engine" });
  const embedding = discoveredModelFromEngine({ ...base, id: "embed", kind: "embedding", capabilities: ["embedding"] });
  assert.equal(gemma.supportsToolCall, false);
  assert.equal(qwen.supportsToolCall, true);
  assert.equal("supportsToolCall" in older, false, "an engine without capabilities leaves it to the catalog rules");
  assert.equal("supportsToolCall" in embedding, false);
  const inherited = {
    enabled: true,
    properties: {
      contextWindow: 32_768,
      inputFormat: { supportsText: true, supportsImage: false, supportsVideo: false, supportsAudio: false, supportsPdf: false },
      outputFormat: { supportsText: true },
      supportsToolCall: true,
      supportsJsonSchemaOutput: false,
      supportsNativeWebSearch: false,
      supportsMidConversationSystem: false,
      requiresMfjsToolSchema: false,
    },
    optionSpecs: { maxOutputTokens: { max: 8192 }, reasoningLevel: { values: ["default"], map: "{}" } },
  };
  // The catalog's catch-all rule says true; the stored value overrides it.
  const stored = discoveredModelConfig(inherited as never, gemma, { localChatCompletions: true, runtime: "orvlet-engine" }) as { properties?: { supportsToolCall?: boolean } };
  assert.equal(stored.properties?.supportsToolCall, false);
});
