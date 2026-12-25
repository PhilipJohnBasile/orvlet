import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { ProviderSettingsView } from "@orvlet/provider";
import { createProviderConfigRuntime } from "../src/model-provider/providerConfigRuntime.js";
import { ProviderRuntime } from "../src/model-provider/providerRuntime.js";

// specs/provider-neutral-models.md, Model discovery: Ollama provenance (remote_model/remote_host)
// is reduced to a hostname at the discovery boundary, stored as properties.remoteServing when the
// model is added, and refreshed (changed or cleared) by fetching again.

const builtinPath = fileURLToPath(new URL("../../../config/provider/orvlet-builtin.json", import.meta.url));

let tagsModels: Array<Record<string, unknown>> = [];
const fetchImpl: typeof fetch = async (input) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input : input.url);
  const json = (value: unknown) =>
    new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
  if (url.pathname === "/api/version") return json({ version: "0.40.11" });
  if (url.pathname === "/api/tags") return json({ models: tagsModels });
  if (url.pathname === "/api/ps") return json({ models: [] });
  if (url.pathname === "/api/show") {
    return json({ model_info: { "qwen3.context_length": 40960 }, capabilities: ["completion", "tools"] });
  }
  return new Response("not found", { status: 404 });
};

function remoteServingByModel(view: ProviderSettingsView, providerId: string) {
  const provider = view.providers.find((item) => item.providerId === providerId);
  return Object.fromEntries(
    (provider?.models ?? []).map((model) => [
      model.modelId,
      (model.effectiveConfig.properties as { remoteServing?: unknown } | undefined)?.remoteServing,
    ]),
  );
}

test("adding a remote Ollama model stores sanitized provenance; fetching again refreshes and clears it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-remote-serving-"));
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
      initialConfig: { api: { type: "openai-chat-completions", baseUrl: "http://127.0.0.1:11434/v1" } },
    });
    const id = created.providerId;
    tagsModels = [
      { name: "qwen3:8b", size: 5_000_000_000 },
      {
        name: "gpt-oss:120b-cloud",
        remote_model: "gpt-oss:120b",
        remote_host: "https://user:s3cret@ollama.com:443/serving?key=abc",
        size: 0,
      },
    ];
    let discovered = await runtime.providerSettings.discoverModels!(id);
    assert.equal(discovered.ok, true);
    if (!discovered.ok) return;
    const remote = discovered.models.find((model) => model.modelId === "gpt-oss:120b-cloud");
    // Sanitized at the boundary: hostname only, no scheme, port, credentials or path anywhere.
    assert.equal(remote?.remoteHost, "ollama.com");
    assert.equal(JSON.stringify(discovered).includes("s3cret"), false);
    let view = await runtime.providerSettings.addDiscoveredModels!(id, discovered.runtime, discovered.models);
    assert.deepEqual(remoteServingByModel(view, id), {
      "qwen3:8b": undefined,
      "gpt-oss:120b-cloud": { model: "gpt-oss:120b", host: "ollama.com" },
    });

    // The server now serves the model from a different host: fetching again updates the label.
    tagsModels = [
      { name: "qwen3:8b", size: 5_000_000_000 },
      { name: "gpt-oss:120b-cloud", remote_model: "gpt-oss:120b", remote_host: "https://eu.ollama.com", size: 0 },
    ];
    discovered = await runtime.providerSettings.discoverModels!(id);
    assert.equal(discovered.ok, true);
    if (!discovered.ok) return;
    view = await runtime.providerSettings.addDiscoveredModels!(id, discovered.runtime, discovered.models);
    assert.deepEqual(remoteServingByModel(view, id)["gpt-oss:120b-cloud"], {
      model: "gpt-oss:120b",
      host: "eu.ollama.com",
    });

    // The server no longer reports it as remote: the stored label clears instead of going stale.
    tagsModels = [
      { name: "qwen3:8b", size: 5_000_000_000 },
      { name: "gpt-oss:120b-cloud", size: 0 },
    ];
    discovered = await runtime.providerSettings.discoverModels!(id);
    assert.equal(discovered.ok, true);
    if (!discovered.ok) return;
    view = await runtime.providerSettings.addDiscoveredModels!(id, discovered.runtime, discovered.models);
    assert.deepEqual(remoteServingByModel(view, id), {
      "qwen3:8b": undefined,
      "gpt-oss:120b-cloud": undefined,
    });
  } finally {
    runtime.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});
