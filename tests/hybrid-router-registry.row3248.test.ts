import assert from "node:assert/strict";
import test from "node:test";
import { ProviderRegistry } from "../packages/provider/src/registry.ts";
import { HYBRID_MODEL_ID } from "../packages/shared/src/hybrid-routing.ts";
import { createModelCatalogPort } from "../apps/orvlet-cli/packages/bootstrap/src/app/model-catalog-port.ts";
import { ApiProviderModelRuntime } from "../apps/orvlet-cli/packages/bootstrap/src/app/provider-registry-model-runtime.ts";

function provider(id: string, templateId: string, baseUrl: string) {
  return { providerId: id, templateId, providerName: id,
    config: { visibility: "visible", api: { baseUrl }, access: { apiKeyRequired: false } },
    models: [{ modelId: `${id}-model`, config: { enabled: true, properties: { inputFormat: {} }, optionSpecs: { reasoningLevel: { values: ["none"] } } } }],
  };
}
test("registry -> catalog -> factory keeps one virtual entry and prevents virtual wire dispatch", async () => {
  const engine = provider("local", "orvlet-engine", "http://127.0.0.1:1/v1");
  const cloud = provider("remote", "openai-compatible", "https://example.com/v1");
  const registry = new ProviderRegistry([engine, cloud] as never);
  const selected = { providerId: "local", modelId: HYBRID_MODEL_ID, options: { reasoningLevel: "none" } };
  const catalog = createModelCatalogPort({ registry, currentSelection: () => selected });
  assert.equal(catalog.listModels().filter((m) => m.modelId === HYBRID_MODEL_ID).length, 1);
  assert.equal(catalog.listModels().find((m) => m.modelId === "local-model")?.hybridBackend, "local");
  assert.equal(catalog.listModels().find((m) => m.modelId === "remote-model")?.hybridBackend, "hosted");
  const runtime = new ApiProviderModelRuntime({ registry, modelAdapter: { createModel: () => assert.fail("Virtual selection must not create adapter") } });
  runtime.start();
  const virtual = runtime.modelFactory({ selection: selected });
  await assert.rejects(virtual.generateText({ messages: [] }), /must route/);
  registry.replace(registry.listProviders(), "refresh");
  assert.equal(catalog.listModels().filter((m) => m.modelId === HYBRID_MODEL_ID).length, 1);
  registry.replace([engine] as never, "hosted removed");
  assert.equal(catalog.listModels().some((m) => m.modelId === HYBRID_MODEL_ID), false);
});
test("LAN servers and unconfigured credentials are not hosted targets", () => {
  const engine = provider("local", "orvlet-engine", "http://127.0.0.1:1/v1");
  const lan = provider("lan", "openai-compatible", "http://192.168.1.2/v1");
  const cloud = provider("remote", "openai-compatible", "https://example.com/v1");
  cloud.config.access.apiKeyRequired = true;
  const registry = new ProviderRegistry([engine, lan, cloud] as never);
  assert.equal(registry.getModel("local", HYBRID_MODEL_ID), undefined);
});
