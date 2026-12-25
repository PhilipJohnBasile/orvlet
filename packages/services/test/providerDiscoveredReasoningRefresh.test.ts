// Run with: pnpm exec tsx --test packages/services/test/providerDiscoveredReasoningRefresh.test.ts
// specs/provider-neutral-models.md, Fetch models: an added model whose server now reports that it
// can reason is offered again and, when selected, gets the disabled/enabled reasoning levels.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { ProviderSettingsView } from "@orvlet/provider";
import { createProviderConfigRuntime } from "../src/model-provider/providerConfigRuntime.js";
import { ProviderRuntime } from "../src/model-provider/providerRuntime.js";

const builtinPath = fileURLToPath(new URL("../../../config/provider/orvlet-builtin.json", import.meta.url));
const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

test("Fetch models refreshes the reasoning levels of an added model whose server now reports reasoning", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-reasoning-refresh-"));
  const state = { template: "{{ messages }}" };
  const fetchImpl: typeof fetch = async (input) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input : input.url);
    if (url.pathname === "/v1/models") return json({ data: [{ id: "qwen.gguf" }] });
    if (url.pathname === "/props") {
      return json({ default_generation_settings: { n_ctx: 16_384 }, chat_template: state.template, total_slots: 1 });
    }
    return new Response("not found", { status: 404 });
  };
  const runtime = new ProviderRuntime({
    configRuntime: createProviderConfigRuntime({
      orvletBuiltinFilePath: builtinPath,
      personalFilePath: join(dir, "provider_config.json"),
      personalPollingIntervalMs: false,
      watch: false,
    }),
    discovery: { fetchImpl },
  });
  const configOf = (view: ProviderSettingsView, providerId: string) =>
    view.providers.find((p) => p.providerId === providerId)?.models.find((m) => m.modelId === "qwen.gguf")
      ?.effectiveConfig as
      | {
          optionSpecs?: { reasoningLevel?: { values?: string[]; map?: string } };
          properties?: { contextWindow?: number };
        }
      | undefined;
  try {
    await runtime.start();
    const settings = runtime.providerSettings;
    const { providerId } = await settings.createPersonalProvider({
      templateId: "local-openai-compatible",
      initialConfig: { api: { type: "openai-chat-completions", baseUrl: "http://127.0.0.1:9932/v1" } },
    });
    const first = await settings.discoverModels!(providerId);
    assert.ok(first.ok);
    if (!first.ok) return;
    let view = await settings.addDiscoveredModels!(providerId, first.runtime, first.models);
    assert.deepEqual(configOf(view, providerId)?.optionSpecs?.reasoningLevel?.values, ["default"]);

    // The server is restarted with a template that can switch thinking on and off.
    state.template = "{% if enable_thinking %}<think>{% endif %}{{ messages }}";
    const second = await settings.discoverModels!(providerId);
    assert.ok(second.ok);
    if (!second.ok) return;
    assert.deepEqual(second.existingReasoningRefreshable, ["qwen.gguf"]);
    view = await settings.addDiscoveredModels!(providerId, second.runtime, second.models);
    const refreshed = configOf(view, providerId);
    assert.deepEqual(refreshed?.optionSpecs?.reasoningLevel?.values, ["disabled", "enabled"]);
    assert.match(refreshed?.optionSpecs?.reasoningLevel?.map ?? "", /enable_thinking/u);
    assert.equal(refreshed?.properties?.contextWindow, 16_384, "the window is kept");
    assert.equal(view.providers.find((p) => p.providerId === providerId)?.models.length, 1);

    const third = await settings.discoverModels!(providerId);
    assert.ok(third.ok);
    if (third.ok) assert.deepEqual(third.existingReasoningRefreshable, [], "nothing left to refresh");
  } finally {
    runtime.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test("Orvlet Engine discovery flags bare existing reasoning models as refreshable and attaches Off/On levels", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-engine-reasoning-refresh-"));
  const modelId = "library/my-models/mlx-community--Inkling-2-Mini-oQ4e-mtp";
  const engineModel = {
    id: modelId,
    name: "Inkling-2-Mini-oQ4e-mtp",
    source: "library",
    format: "mlx",
    path: "/Volumes/ExternalModels/Models/mlx-community--Inkling-2-Mini-oQ4e-mtp",
    sizeBytes: 16_000_000_000,
    kind: "chat" as const,
    readiness: "ready" as const,
    contextTokens: 1_048_576,
    capabilities: ["text", "tools", "reasoning", "vision"],
  };
  const runtime = new ProviderRuntime({
    configRuntime: createProviderConfigRuntime({
      orvletBuiltinFilePath: builtinPath,
      personalFilePath: join(dir, "provider_config.json"),
      personalPollingIntervalMs: false,
      watch: false,
    }),
    discovery: {
      orvletEngine: {
        listModels: async () => [engineModel],
        state: async () => ({ process: "idle" as const, generation: 0 }),
      } as never,
    },
  });
  const configOf = (view: ProviderSettingsView, providerId: string) =>
    view.providers.find((p) => p.providerId === providerId)?.models.find((m) => m.modelId === modelId)
      ?.effectiveConfig as
      | { optionSpecs?: { reasoningLevel?: { values?: string[]; map?: string } } }
      | undefined;
  try {
    await runtime.start();
    const settings = runtime.providerSettings;
    const { providerId } = await settings.createPersonalProvider({ templateId: "orvlet-engine" as never });
    // Simulate a bare `{ enabled: true }` registration without discovery metadata.
    let view = await settings.addPersonalModel(providerId, modelId as never, {}, true);
    assert.deepEqual(configOf(view, providerId)?.optionSpecs?.reasoningLevel?.values, ["default"]);

    const discovered = await settings.discoverModels!(providerId);
    assert.ok(discovered.ok);
    if (!discovered.ok) return;
    assert.deepEqual(discovered.existingReasoningRefreshable, [modelId]);

    view = await settings.addDiscoveredModels!(providerId, discovered.runtime, discovered.models);
    const refreshed = configOf(view, providerId);
    assert.deepEqual(refreshed?.optionSpecs?.reasoningLevel?.values, ["disabled", "enabled"]);
    assert.match(refreshed?.optionSpecs?.reasoningLevel?.map ?? "", /reasoning_effort/u);
    assert.match(refreshed?.optionSpecs?.reasoningLevel?.map ?? "", /enable_thinking/u);

    const after = await settings.discoverModels!(providerId);
    assert.ok(after.ok);
    if (after.ok) assert.deepEqual(after.existingReasoningRefreshable, []);
  } finally {
    runtime.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});
