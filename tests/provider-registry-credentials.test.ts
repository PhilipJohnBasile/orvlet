import assert from "node:assert/strict";
import test from "node:test";
import {
  ApiKeyAccessConfig,
  ModelConfig,
  ModelConfigRules,
  ProviderApiConfig,
  ProviderConfig,
  ProviderConfigMap,
  ProviderConfigResolver,
  ProviderRegistry,
  serializeRegistryProviderConfig,
} from "../packages/provider/src/index.ts";
import { createProviderRequestAuthResolver } from "../packages/services/src/model-provider/providerRequestAuth.ts";

const ref = "provider:11111111-1111-4111-8111-111111111111";
const providerId = "qa-cloud";
const modelId = "qa-model";
const baseUrl = "https://provider.example/v1";
const selection = { providerId, modelId, options: { reasoningLevel: "off" } };
const completeModel = ModelConfig.fromData({
  enabled: true,
  properties: {
    contextWindow: 8192,
    requiresMfjsToolSchema: false,
    inputFormat: {
      supportsText: true, supportsImage: false, supportsAudio: false,
      supportsVideo: false, supportsPdf: false,
    },
    outputFormat: { supportsText: true },
    supportsToolCall: true,
    supportsJsonSchemaOutput: false,
    supportsNativeWebSearch: false,
    supportsMidConversationSystem: true,
  },
  optionSpecs: {
    maxOutputTokens: { max: 1024, map: "{}" },
    reasoningLevel: { values: ["off"], map: "{}" },
  },
});

function resolve(
  access: ConstructorParameters<typeof ApiKeyAccessConfig>[0],
  api: ConstructorParameters<typeof ProviderApiConfig>[0] = {},
) {
  const config = new ProviderConfig({
    group: "standard-personal",
    access: new ApiKeyAccessConfig(access),
    api: new ProviderApiConfig({ type: "openai-chat-completions", baseUrl, ...api }),
    personalModelIds: [modelId],
  });
  const resolution = new ProviderConfigResolver().resolve({
    orvletBuiltinProviders: ProviderConfigMap.empty(),
    personalProviders: new ProviderConfigMap([{ providerId, config }]),
    orvletBuiltinModelRules: ModelConfigRules.empty(),
    personalModels: new ModelConfigRules([
      { type: "provider-model", providerId, modelId, config: completeModel },
    ]),
  });
  return { resolution, registry: new ProviderRegistry(resolution.registryProviders) };
}

test("a saved HTTPS API key remains selectable without exposing or loading its value", () => {
  const { resolution, registry } = resolve({ credentialRef: ref, hasApiKey: true });
  assert.deepEqual(resolution.issues, []);
  assert.deepEqual(registry.validateSelection(selection), { ok: true });
  const config = registry.getProvider(providerId)!.config;
  assert.equal(config.access.apiKey, undefined);
  assert.deepEqual(serializeRegistryProviderConfig(config).access, {
    type: "api-key", credentialRef: ref, hasApiKey: true,
  });
});

test("saved and transient custom-header-only HTTPS providers remain selectable", () => {
  for (const { access, api } of [
    { access: { credentialRef: ref, hasApiKey: false }, api: { headerNames: ["X-API-Key"] } },
    { access: {}, api: { headers: { "X-API-Key": "synthetic-header-only-secret" } } },
  ]) {
    const { resolution, registry } = resolve(access, api);
    assert.deepEqual(resolution.issues, []);
    assert.deepEqual(registry.validateSelection(selection), { ok: true });
    const serialized = serializeRegistryProviderConfig(registry.getProvider(providerId)!.config);
    assert.deepEqual(serialized.api.headerNames, ["X-API-Key"]);
    assert.equal(JSON.stringify(serialized).includes("synthetic-header-only-secret"), false);
  }
});

test("cloud presence metadata requires a valid reference and credential presence", () => {
  for (const { access, api } of [
    { access: { hasApiKey: true }, api: {} },
    { access: {}, api: { headerNames: ["X-API-Key"] } },
    { access: { credentialRef: ref, hasApiKey: false }, api: {} },
    { access: { credentialRef: ref }, api: { headerNames: [] } },
    { access: { credentialRef: "invalid-reference", hasApiKey: true }, api: {} },
  ]) {
    const { resolution, registry } = resolve(access, api);
    assert.ok(resolution.issues.length > 0);
    assert.equal(registry.getProvider(providerId), undefined);
  }
});

test("keyless loopback providers remain selectable without a credential reference", () => {
  for (const endpoint of ["http://127.0.0.1:1234/v1", "http://localhost:1234/v1", "http://[::1]:1234/v1"]) {
    const { resolution, registry } = resolve({ hasApiKey: false }, { baseUrl: endpoint });
    assert.deepEqual(resolution.issues, []);
    assert.deepEqual(registry.validateSelection(selection), { ok: true });
  }
});

test("a registry credential reference still requires the selected host's bound credential", async () => {
  const { registry } = resolve({ credentialRef: ref, hasApiKey: false }, { headerNames: ["X-API-Key"] });
  let raw: string | null = null;
  const loads: string[] = [];
  const requestAuth = createProviderRequestAuthResolver({
    start: async () => {},
    registry,
    credentialStore: { load: async (key) => { loads.push(key); return raw; } },
  });
  const request = {
    requestId: "qa-request", sessionId: "qa-session", reason: "model-request" as const,
    workspace: { workspaceKey: "/qa", workspacePath: "/qa" },
    providerId, modelSelection: selection,
    credentialBinding: { credentialRef: ref, apiType: "openai-chat-completions" as const, baseUrl },
  };
  assert.equal((await requestAuth(request)).headersApplied, false);
  raw = JSON.stringify({ schemaVersion: 1, providerId: "other", headers: { "X-API-Key": "synthetic" } });
  assert.equal((await requestAuth(request)).headersApplied, false);
  raw = JSON.stringify({ schemaVersion: 1, providerId, headers: { "X-API-Key": "synthetic" } });
  assert.deepEqual(await requestAuth(request), {
    headersApplied: true, requestAuth: { headers: { "X-API-Key": "synthetic" }, credentialRef: ref },
  });
  assert.deepEqual(loads, [ref, ref, ref]);
  assert.equal(registry.getProvider(providerId)!.config.api.headers, undefined);
});
