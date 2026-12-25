import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { ProviderSettingsView } from "@orvlet/provider";
import { discoverProviderModels } from "../src/model-provider/providerModelDiscovery.js";
import { createProviderConfigRuntime } from "../src/model-provider/providerConfigRuntime.js";
import { ProviderRuntime } from "../src/model-provider/providerRuntime.js";

// specs/provider-neutral-models.md, Model discovery: the window a llama.cpp server actually serves
// is read from /props (a single server) or from each model's launch arguments (a router, without
// loading any model), and Fetch models refreshes an added model whose server now serves less.

const builtinPath = fileURLToPath(
  new URL("../../../config/provider/orvlet-builtin.json", import.meta.url),
);

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** A llama.cpp router (`llama serve`): per-model launch arguments, a model-less /props. */
function fakeRouter(state: { ctxSize: number; loaded: boolean; requests: string[] }): typeof fetch {
  return async (input) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input : input.url);
    state.requests.push(`${url.pathname}${url.search}`);
    if (url.pathname === "/v1/models") {
      return json({
        object: "list",
        data: [
          {
            id: "unsloth/Qwen3.5-4B-GGUF:Q4_K_XL",
            object: "model",
            owned_by: "llamacpp",
            status: {
              value: state.loaded ? "loaded" : "unloaded",
              args: ["llama", "serve", "--jinja", "--ctx-size", String(state.ctxSize), "--port", "0"],
            },
            ...(state.loaded
              ? { meta: { n_ctx: state.ctxSize, n_ctx_train: 262_144 } }
              : {}),
          },
        ],
      });
    }
    if (url.pathname === "/props" && !url.search) {
      return json({
        role: "router",
        model_path: "none",
        default_generation_settings: { params: null, n_ctx: 0 },
      });
    }
    return new Response("not found", { status: 404 });
  };
}

test("llama.cpp single server: the serving n_ctx from /props is the context window", async () => {
  const fetchImpl: typeof fetch = async (input) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input : input.url);
    if (url.pathname === "/v1/models")
      return json({ data: [{ id: "qwen.gguf", meta: { n_ctx_train: 131_072 } }] });
    if (url.pathname === "/props")
      return json({
        default_generation_settings: { n_ctx: 8_192 },
        chat_template: "{{ messages }}",
        total_slots: 1,
      });
    return new Response("not found", { status: 404 });
  };
  const result = await discoverProviderModels({
    apiType: "openai-chat-completions",
    baseUrl: "http://127.0.0.1:9931/v1",
    fetchImpl,
  });
  assert.equal(result.runtime, "llama.cpp");
  assert.equal(result.models[0]?.contextWindow, 8_192);
  assert.equal(result.models[0]?.maxContextWindow, 131_072);
});

test("llama.cpp router: each model's --ctx-size is read without loading the model", async () => {
  const state = { ctxSize: 4_096, loaded: false, requests: [] as string[] };
  const result = await discoverProviderModels({
    apiType: "openai-chat-completions",
    baseUrl: "http://127.0.0.1:9931/v1",
    fetchImpl: fakeRouter(state),
  });
  assert.equal(result.runtime, "llama.cpp");
  const model = result.models[0];
  assert.equal(model?.contextWindow, 4_096);
  assert.equal(model?.loaded, false);
  // The router's own /props has no chat template; that is not a missing --jinja.
  assert.deepEqual(result.notes, []);
  assert.equal(
    state.requests.some((request) => request.includes("model=")),
    false,
    "no per-model request that would load a model",
  );

  state.loaded = true;
  const loaded = await discoverProviderModels({
    apiType: "openai-chat-completions",
    baseUrl: "http://127.0.0.1:9931/v1",
    fetchImpl: fakeRouter(state),
  });
  assert.equal(loaded.models[0]?.contextWindow, 4_096);
  assert.equal(loaded.models[0]?.maxContextWindow, 262_144);
  assert.equal(loaded.models[0]?.loaded, true);
});

test("Fetch models refreshes an added model whose server now serves a smaller window", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-serving-window-"));
  const state = { ctxSize: 65_536, loaded: false, requests: [] as string[] };
  const runtime = new ProviderRuntime({
    configRuntime: createProviderConfigRuntime({
      orvletBuiltinFilePath: builtinPath,
      personalFilePath: join(dir, "provider_config.json"),
      personalPollingIntervalMs: false,
      watch: false,
    }),
    discovery: { fetchImpl: fakeRouter(state) },
  });
  const modelId = "unsloth/Qwen3.5-4B-GGUF:Q4_K_XL";
  const effective = (view: ProviderSettingsView, providerId: string) =>
    view.providers
      .find((provider) => provider.providerId === providerId)
      ?.models.find((model) => model.modelId === modelId)?.effectiveConfig as
      | {
          properties?: { contextWindow?: number };
          optionSpecs?: { maxOutputTokens?: { max?: number } };
        }
      | undefined;
  try {
    await runtime.start();
    const settings = runtime.providerSettings;
    const { providerId } = await settings.createPersonalProvider({
      templateId: "local-openai-compatible",
      initialConfig: { api: { type: "openai-chat-completions", baseUrl: "http://127.0.0.1:9931/v1" } },
    });

    const first = await settings.discoverModels!(providerId);
    assert.equal(first.ok, true, JSON.stringify(first));
    if (!first.ok) return;
    let view = await settings.addDiscoveredModels!(providerId, first.runtime, first.models);
    assert.equal(effective(view, providerId)?.properties?.contextWindow, 65_536);

    // The server is restarted with a smaller window.
    state.ctxSize = 4_096;
    const second = await settings.discoverModels!(providerId);
    assert.equal(second.ok, true);
    if (!second.ok) return;
    assert.deepEqual(second.existingContextWindows, { [modelId]: 65_536 });
    assert.equal(second.models[0]?.contextWindow, 4_096);
    view = await settings.addDiscoveredModels!(providerId, second.runtime, second.models);
    const refreshed = effective(view, providerId);
    assert.equal(refreshed?.properties?.contextWindow, 4_096);
    assert.ok((refreshed?.optionSpecs?.maxOutputTokens?.max ?? Infinity) <= 2_048, "output fits the window");
    assert.equal(
      view.providers.find((provider) => provider.providerId === providerId)?.models.length,
      1,
      "no duplicate model",
    );

    // A larger serving window does not replace the configured one.
    state.ctxSize = 131_072;
    const third = await settings.discoverModels!(providerId);
    assert.equal(third.ok, true);
    if (!third.ok) return;
    view = await settings.addDiscoveredModels!(providerId, third.runtime, third.models);
    assert.equal(effective(view, providerId)?.properties?.contextWindow, 4_096);
    assert.equal(
      state.requests.some((request) => request.includes("model=")),
      false,
      "discovery never loads a model",
    );
  } finally {
    runtime.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});
