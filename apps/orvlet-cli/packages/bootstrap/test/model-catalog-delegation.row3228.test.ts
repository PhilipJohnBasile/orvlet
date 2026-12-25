// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/model-catalog-delegation.row3228.test.ts
// Row 3228 (specs/multi-ai-chat.md): Orvlet Engine models and Apple Foundation Models are delegation,
// fork and fan-out participants exactly like cloud models. The catalog the delegation tools resolve
// against (`ModelCatalogPort`, read by `subagent_model`) must carry them as ordinary entries, and the
// pure resolver must resolve them by name. Work offline disables only non-local entries.
import assert from "node:assert/strict";
import test from "node:test";
import { resolveModelReference } from "../../core/src/tool/handlers/model-reference.ts";
import { createModelCatalogPort } from "../src/app/model-catalog-port.ts";

function registry(offline = false) {
  const provider = (providerId: string, baseUrl: string, modelIds: string[]) => ({
    providerId,
    providerName: providerId,
    config: { api: { baseUrl } },
    models: modelIds.map((modelId) => ({
      modelId,
      config: {
        optionSpecs: { reasoningLevel: { values: [] } },
        properties: { inputFormat: {} },
      },
    })),
  });
  const view = {
    revision: 1,
    providers: [
      provider("orvlet-engine", "http://127.0.0.1:4317/v1", ["qwen3-8b"]),
      provider("apple-foundation-models", "http://127.0.0.1:4318/v1", ["apple-foundation-model"]),
      provider("cloud-fixture", "https://models.invalid/v1", ["cloud-model"]),
    ],
  };
  return createModelCatalogPort({
    registry: { getView: () => view } as never,
    currentSelection: () => ({ providerId: "cloud-fixture", modelId: "cloud-model" }),
    isOffline: () => offline,
  });
}

test("Engine and Apple models are ordinary delegation catalog entries", () => {
  const entries = registry().listModels();
  assert.deepEqual(
    entries.map((entry) => `${entry.providerId}/${entry.modelId}`),
    ["orvlet-engine/qwen3-8b", "apple-foundation-models/apple-foundation-model", "cloud-fixture/cloud-model"],
  );
  for (const name of ["orvlet-engine/qwen3-8b", "apple-foundation-models/apple-foundation-model"]) {
    const resolved = resolveModelReference(name, entries);
    assert.equal(resolved.ok, true, name);
    if (resolved.ok) assert.equal(resolved.canonical, name);
  }
  const bare = resolveModelReference("apple-foundation-model", entries);
  assert.equal(bare.ok, true, "a bare Apple model name resolves like any other");
});

test("Work offline keeps the local delegation targets and disables the cloud one, with its reason", () => {
  const entries = registry(true).listModels();
  const byId = new Map(entries.map((entry) => [`${entry.providerId}/${entry.modelId}`, entry]));
  assert.equal(byId.get("orvlet-engine/qwen3-8b")?.disabledReason, undefined);
  assert.equal(byId.get("apple-foundation-models/apple-foundation-model")?.disabledReason, undefined);
  assert.match(byId.get("cloud-fixture/cloud-model")?.disabledReason ?? "", /Work offline/u);
  const refused = resolveModelReference("cloud-fixture/cloud-model", entries);
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.equal(refused.reason, "disabled");
});
