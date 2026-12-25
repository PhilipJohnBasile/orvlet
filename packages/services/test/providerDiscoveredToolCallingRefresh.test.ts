import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { ProviderSettingsView } from "@orvlet/provider";
import { createProviderConfigRuntime } from "../src/model-provider/providerConfigRuntime.js";
import { ProviderRuntime } from "../src/model-provider/providerRuntime.js";

// specs/provider-neutral-models.md, Model discovery: fetching models again refreshes an added model's
// tool calling when the server now reports it differently, unless the user chose a Tool calling mode.

const builtinPath = fileURLToPath(new URL("../../../config/provider/orvlet-builtin.json", import.meta.url));

let entries: Array<Record<string, unknown>> = [];
const fetchImpl: typeof fetch = async (input) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input : input.url);
  if (url.pathname === "/v1/models") {
    return new Response(JSON.stringify({ object: "list", data: entries }), { headers: { "content-type": "application/json" } });
  }
  return new Response("not found", { status: 404 });
};

function toolCalling(view: ProviderSettingsView, providerId: string) {
  const provider = view.providers.find((item) => item.providerId === providerId);
  return Object.fromEntries(
    (provider?.models ?? []).map((model) => [model.modelId, model.effectiveConfig.properties?.supportsToolCall]),
  );
}

test("fetching models again refreshes a changed tool-calling report, but never a chosen Tool calling mode", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-tool-refresh-"));
  const runtime = new ProviderRuntime({
    configRuntime: createProviderConfigRuntime({
      orvletBuiltinFilePath: builtinPath,
      personalFilePath: join(dir, "provider_config.json"),
      personalPollingIntervalMs: false,
      watch: false,
    }),
    discovery: { fetchImpl },
  });
  try {
    await runtime.start();
    const created = await runtime.providerSettings.createPersonalProvider({
      templateId: "local-openai-compatible",
      initialConfig: { api: { type: "openai-chat-completions", baseUrl: "http://127.0.0.1:18778/v1" } },
    });
    const id = created.providerId;
    // Added under an engine that still claimed tools for every template.
    entries = [
      { id: "gemma-3", context_length: 32768, supports_tools: true },
      { id: "pinned", context_length: 32768, supports_tools: true },
      { id: "qwen3", context_length: 32768, supports_tools: true },
    ];
    let discovered = await runtime.providerSettings.discoverModels!(id);
    assert.equal(discovered.ok, true);
    if (!discovered.ok) return;
    let view = await runtime.providerSettings.addDiscoveredModels!(id, discovered.runtime, discovered.models);
    assert.deepEqual(toolCalling(view, id), { "gemma-3": true, pinned: true, qwen3: true });

    // The user chose Native for "pinned" in its model settings.
    const pinned = view.providers.find((item) => item.providerId === id)!.models.find((model) => model.modelId === "pinned")!;
    const personal = structuredClone(pinned.personalExactConfig ?? {}) as { properties?: Record<string, unknown> };
    view = await runtime.providerSettings.savePersonalModelDraft({
      providerId: id,
      originalModelId: "pinned" as never,
      nextModelId: "pinned" as never,
      personalConfig: { ...personal, properties: { ...personal.properties, toolCalling: "native" } } as never,
      useRecommendedConfig: false,
      basedOnRevision: view.revision,
    });

    // The fixed engine reports the truth; fetching again updates the unpinned model only.
    entries = entries.map((entry) => (entry.id === "qwen3" ? entry : { ...entry, supports_tools: false }));
    discovered = await runtime.providerSettings.discoverModels!(id);
    assert.equal(discovered.ok, true);
    if (!discovered.ok) return;
    view = await runtime.providerSettings.addDiscoveredModels!(id, discovered.runtime, discovered.models);
    assert.deepEqual(toolCalling(view, id), { "gemma-3": false, pinned: true, qwen3: true });
  } finally {
    runtime.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});
