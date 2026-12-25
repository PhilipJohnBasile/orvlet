import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  clearManualModelConfig,
  manualModelConfigSchema,
  type ProviderSettingsView,
} from "@orvlet/provider";
import { createProviderConfigRuntime } from "../src/model-provider/providerConfigRuntime.js";
import { ProviderRuntime } from "../src/model-provider/providerRuntime.js";

// specs/provider-neutral-models.md, Model discovery: adding a discovered model stores the tool-calling
// flag the endpoint reported; an unreported flag follows the recommended rules.

const builtinPath = fileURLToPath(
  new URL("../../../config/provider/orvlet-builtin.json", import.meta.url),
);

/** An OpenAI-compatible `/v1/models` listing; native runtime probes answer 404. */
const listing = {
  object: "list",
  data: [
    { id: "with-tools", context_length: 32768, supported_parameters: ["tools", "temperature"] },
    { id: "without-tools", context_length: 32768, supported_parameters: ["temperature"] },
    { id: "unreported", context_length: 32768 },
    { id: "bare" },
  ],
};

const fetchImpl: typeof fetch = async (input) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input : input.url);
  if (url.pathname === "/v1/models") {
    return new Response(JSON.stringify(listing), { headers: { "content-type": "application/json" } });
  }
  return new Response("not found", { status: 404 });
};

async function withRuntime(
  dir: string,
  run: (runtime: ProviderRuntime) => Promise<void>,
): Promise<void> {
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
    await run(runtime);
  } finally {
    runtime.dispose();
  }
}

function toolCallByModel(view: ProviderSettingsView, providerId: string) {
  const provider = view.providers.find((item) => item.providerId === providerId);
  return Object.fromEntries(
    (provider?.models ?? []).map((model) => [
      model.modelId,
      model.effectiveConfig.properties?.supportsToolCall,
    ]),
  );
}

test("adding discovered models persists the reported tool-calling flag", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-discovered-tools-"));
  try {
    let providerId = "";
    await withRuntime(dir, async (runtime) => {
      const created = await runtime.providerSettings.createPersonalProvider({
        templateId: "local-openai-compatible",
        initialConfig: {
          api: { type: "openai-chat-completions", baseUrl: "http://127.0.0.1:18777/v1" },
        },
      });
      providerId = created.providerId;
      const discovered = await runtime.providerSettings.discoverModels!(created.providerId);
      assert.equal(discovered.ok, true, JSON.stringify(discovered));
      if (!discovered.ok) return;
      const reported = Object.fromEntries(
        discovered.models.map((model) => [model.modelId, model.supportsToolCall]),
      );
      assert.deepEqual(reported, {
        "with-tools": true,
        "without-tools": false,
        unreported: undefined,
        bare: undefined,
      });

      const view = await runtime.providerSettings.addDiscoveredModels!(
        created.providerId,
        discovered.runtime,
        discovered.models,
      );
      assert.deepEqual(toolCallByModel(view, providerId), {
        "with-tools": true,
        "without-tools": false,
        // Unreported: the recommended rules decide, and the catalog's catch-all rule says true.
        unreported: true,
        bare: true,
      });
    });

    const file = JSON.parse(await readFile(join(dir, "provider_config.json"), "utf8")) as {
      config: {
        modelConfigRules: {
          providerModelRules: Array<{ modelId: string }>;
          manualProviderModelRules: Array<{
            modelId: string;
            config: { properties: Record<string, unknown> };
          }>;
        };
        defaultModelSelection?: { modelId: string };
      };
    };
    const manual = Object.fromEntries(
      file.config.modelConfigRules.manualProviderModelRules.map((rule) => [
        rule.modelId,
        rule.config.properties,
      ]),
    );
    assert.equal(manual["with-tools"]?.supportsToolCall, true);
    assert.equal(manual["without-tools"]?.supportsToolCall, false);
    assert.equal("supportsToolCall" in (manual.unreported ?? {}), false);
    assert.deepEqual(
      file.config.modelConfigRules.providerModelRules.map((rule) => rule.modelId),
      ["bare"],
    );
    // A model with tool calling became the default, never the one reported without it.
    assert.ok(file.config.defaultModelSelection);
    assert.notEqual(file.config.defaultModelSelection.modelId, "without-tools");

    // A fresh runtime reads the same flags back from the file.
    await withRuntime(dir, async (runtime) => {
      const view = await runtime.providerSettings.getView();
      assert.deepEqual(toolCallByModel(view, providerId), {
        "with-tools": true,
        "without-tools": false,
        unreported: true,
        bare: true,
      });
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the manual model schema accepts an optional boolean tool-calling flag", () => {
  const base = {
    properties: {
      contextWindow: 32768,
      supportsJsonSchemaOutput: false,
      supportsNativeWebSearch: false,
      supportsMidConversationSystem: false,
      inputFormat: { supportsImage: false, supportsVideo: false, supportsPdf: false },
    },
    optionSpecs: {
      reasoningLevel: { values: ["default"], map: "{}" },
      maxOutputTokens: { max: 8192 },
    },
  };
  // Files written before the field existed still parse.
  assert.equal(manualModelConfigSchema.safeParse(base).success, true);
  const withFlag = { ...base, properties: { ...base.properties, supportsToolCall: false } };
  assert.deepEqual(manualModelConfigSchema.parse(withFlag), withFlag);
  const invalid = { ...base, properties: { ...base.properties, supportsToolCall: "no" } };
  assert.equal(manualModelConfigSchema.safeParse(invalid).success, false);
  // Returning a model to the recommended configuration drops the pinned flag with the other manual leaves.
  assert.deepEqual(clearManualModelConfig({ enabled: true, properties: { supportsToolCall: false } }), {
    enabled: true,
  });
});
