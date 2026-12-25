import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  ModelConfig,
  parseModelConfig,
  type ModelId,
  type ProviderConfigService,
  type ProviderId,
  type ProviderSettingsFacade,
} from "@orvlet/provider";
import { createProviderConfigRuntime } from "../src/model-provider/providerConfigRuntime.js";
import { createProviderModelDiscoveryOperations } from "../src/model-provider/providerModelDiscoveryService.js";

// specs/provider-neutral-models.md, Model discovery: the first runnable model the user adds becomes
// the chat default when none is stored; a stored default is never replaced.

async function withConfigService(
  run: (configService: ProviderConfigService) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-default-model-"));
  const runtime = createProviderConfigRuntime({
    orvletBuiltinFilePath: fileURLToPath(
      new URL("../../../config/provider/orvlet-builtin.json", import.meta.url),
    ),
    personalFilePath: join(dir, "provider_config.json"),
    personalPollingIntervalMs: false,
    watch: false,
  });
  try {
    await runtime.start();
    await run(runtime.configService);
  } finally {
    runtime.dispose();
    await rm(dir, { recursive: true, force: true });
  }
}

async function createLocalProvider(configService: ProviderConfigService): Promise<ProviderId> {
  const { providerId } = await configService.createPersonalProvider({ templateId: "ollama" });
  return providerId;
}

const model = (id: string) => id as ModelId;

test("the first runnable model the user adds becomes the default; later adds keep it", async () => {
  await withConfigService(async (configService) => {
    const providerId = await createLocalProvider(configService);
    const first = await configService.addPersonalModel(
      providerId,
      model("qwen3:8b"),
      new ModelConfig({}),
    );
    assert.deepEqual(first.defaultModelSelection, {
      providerId,
      modelId: "qwen3:8b",
      options: { reasoningLevel: "default" },
    });

    const second = await configService.addPersonalModel(
      providerId,
      model("llama3.2"),
      new ModelConfig({}),
    );
    assert.deepEqual(second.defaultModelSelection, first.defaultModelSelection);

    const otherProviderId = await createLocalProvider(configService);
    const third = await configService.addPersonalModel(
      otherProviderId,
      model("gemma3"),
      new ModelConfig({}),
    );
    assert.deepEqual(third.defaultModelSelection, first.defaultModelSelection);
  });
});

test("a stored default is never replaced, even when it names a model that is gone", async () => {
  await withConfigService(async (configService) => {
    const providerId = await createLocalProvider(configService);
    const created = await configService.addPersonalModel(
      providerId,
      model("qwen3:8b"),
      new ModelConfig({}),
    );
    const stale = { providerId: "removed-provider", modelId: "removed-model" };
    await configService.replacePersonalConfig({ ...created, defaultModelSelection: stale });

    const next = await configService.addPersonalModel(
      providerId,
      model("llama3.2"),
      new ModelConfig({}),
    );
    assert.deepEqual(next.defaultModelSelection, stale);
  });
});

test("a model without tool calling never becomes the default", async () => {
  await withConfigService(async (configService) => {
    const providerId = await createLocalProvider(configService);
    const noTools = await configService.addPersonalModel(
      providerId,
      model("embed-chat"),
      parseModelConfig({ properties: { supportsToolCall: false } }),
    );
    assert.equal(noTools.defaultModelSelection, undefined);

    const reportedWithoutTools = await configService.addPersonalModel(
      providerId,
      model("tiny"),
      new ModelConfig({}),
      undefined,
      undefined,
      { adoptAsDefaultWhenUnset: false },
    );
    assert.equal(reportedWithoutTools.defaultModelSelection, undefined);

    const withTools = await configService.addPersonalModel(
      providerId,
      model("qwen3:8b"),
      new ModelConfig({}),
    );
    assert.equal(withTools.defaultModelSelection?.modelId, "qwen3:8b");
  });
});

test("adding discovered models passes the endpoint's tool-calling report to the default rule", async () => {
  const calls: Array<{ modelId: string; adopt: boolean | undefined; toolCall: unknown }> = [];
  const providerId = "local-provider" as ProviderId;
  const inheritedConfig = {
    enabled: true,
    properties: {
      contextWindow: 200000,
      inputFormat: { supportsText: true, supportsImage: false, supportsVideo: false, supportsAudio: false, supportsPdf: false },
      outputFormat: { supportsText: true },
      supportsToolCall: true,
      supportsJsonSchemaOutput: false,
      supportsNativeWebSearch: false,
      supportsMidConversationSystem: false,
      requiresMfjsToolSchema: false,
    },
    optionSpecs: {
      maxOutputTokens: { max: 32000, map: "{}" },
      reasoningLevel: { values: ["default"], map: "{}" },
    },
  };
  const facade = {
    getView: () => ({
      providers: [
        {
          providerId,
          effectiveConfig: {
            api: { type: "openai-chat-completions", baseUrl: "http://127.0.0.1:11434/v1" },
          },
          models: [],
        },
      ],
    }),
    resolveModelConfig: () => ({ inheritedConfig }),
    addPersonalModel: async (
      _providerId: ProviderId,
      modelId: ModelId,
      config: { properties?: { supportsToolCall?: boolean } },
      _useRecommendedConfig?: boolean,
      options?: { adoptAsDefaultWhenUnset?: boolean },
    ) => {
      calls.push({
        modelId,
        adopt: options?.adoptAsDefaultWhenUnset,
        toolCall: config.properties?.supportsToolCall,
      });
      return facade.getView();
    },
  } as unknown as ProviderSettingsFacade;
  const operations = createProviderModelDiscoveryOperations(facade, async () => {});

  await operations.addDiscoveredModels(providerId, "ollama", [
    { modelId: "no-tools", kind: "chat", supportsToolCall: false },
    { modelId: "tools", kind: "chat", supportsToolCall: true },
    { modelId: "unreported", kind: "chat" },
  ]);

  // The reported flag is also stored with the model; an unreported one is left to the recommended rules.
  assert.deepEqual(calls, [
    { modelId: "no-tools", adopt: false, toolCall: false },
    { modelId: "tools", adopt: true, toolCall: true },
    { modelId: "unreported", adopt: true, toolCall: undefined },
  ]);
});

test("a stored default whose reasoning level is no longer offered stays the default model", async () => {
  const { resolveInitialModelSelection } = await import("@orvlet/provider");
  const provider = (providerId: string, modelId: string, levels: string[]) => ({
    providerId,
    config: {},
    models: [{ modelId, config: { optionSpecs: { reasoningLevel: { values: levels } } } }],
  });
  const registry = {
    providers: [
      provider("apple-fm", "apple-foundation-model", ["disabled"]),
      // Fetch models refreshed the model: it now reports reasoning levels without "default".
      provider("ollama-local", "qwen3:8b", ["disabled", "enabled"]),
    ],
  } as unknown as Parameters<typeof resolveInitialModelSelection>[0]["registry"];
  const resolved = resolveInitialModelSelection({
    registry,
    configuredDefault: { providerId: "ollama-local", modelId: "qwen3:8b", options: { reasoningLevel: "default" } },
  });
  assert.deepEqual(resolved, {
    source: "configured-default",
    selection: { providerId: "ollama-local", modelId: "qwen3:8b", options: { reasoningLevel: "enabled" } },
  });
  // A default that names a removed model still falls back to the registry's first model.
  assert.equal(
    resolveInitialModelSelection({
      registry,
      configuredDefault: { providerId: "ollama-local", modelId: "gone", options: { reasoningLevel: "default" } },
    }).source,
    "registry-fallback",
  );
});
