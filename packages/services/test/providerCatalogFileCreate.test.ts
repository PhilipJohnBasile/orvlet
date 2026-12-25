// specs/custom-model-catalog.md, "Add a provider from a catalog file": the Local Host provider
// service creates the provider, its endpoint, its models and their metadata in one update and
// refuses invalid renderer input without writing.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { ProviderInitialModel } from "@orvlet/provider";
import { createProviderConfigRuntime, createProviderRuntimeFromConfigRuntime } from "../src/node.js";

const builtin = fileURLToPath(new URL("../../../config/provider/orvlet-builtin.json", import.meta.url));

function startRuntime(personalFilePath: string, builtinActiveFilePath: string) {
  const configRuntime = createProviderConfigRuntime({
    orvletBuiltinFilePath: builtin,
    orvletBuiltinActiveFilePath: builtinActiveFilePath,
    personalFilePath,
    personalPollingIntervalMs: false,
    watch: false,
  });
  const runtime = createProviderRuntimeFromConfigRuntime({ configRuntime });
  return { runtime, personalRepository: configRuntime.personalRepository };
}

async function withRuntime(
  run: (context: {
    runtime: ReturnType<typeof createProviderRuntimeFromConfigRuntime>;
    personalRepository: ReturnType<typeof createProviderConfigRuntime>["personalRepository"];
    personalFilePath: string;
    dir: string;
  }) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-row159-catalog-create-"));
  const personalFilePath = join(dir, "provider_config.json");
  const { runtime, personalRepository } = startRuntime(personalFilePath, join(dir, "builtin-active.json"));
  try {
    await runtime.start();
    await run({ runtime, personalRepository, personalFilePath, dir });
  } finally {
    runtime.dispose();
    await rm(dir, { recursive: true, force: true });
  }
}

const models: readonly ProviderInitialModel[] = [
  {
    modelId: "chat-large",
    contextWindow: 131_072,
    maxOutputTokens: 8_192,
    price: { inputPerMillion: 2, outputPerMillion: 8, cachedInputPerMillion: 0.5 },
    inputFormat: { supportsImage: true, supportsVideo: false, supportsPdf: false },
    outputFormat: { supportsText: true },
  },
  { modelId: "chat-plain" },
];

test("a catalog record becomes one custom provider with endpoint, format, models and metadata in one update", async () => {
  await withRuntime(async ({ runtime, personalRepository, personalFilePath, dir }) => {
    const before = await personalRepository.read();
    let updates = 0;
    const stop = personalRepository.onDidChange(() => {
      updates += 1;
    });
    const created = await runtime.providerSettings.createPersonalProvider({
      providerName: "Compat Cloud",
      initialConfig: { api: { type: "openai-chat-completions", baseUrl: "https://compat.invalid/v1" } },
      initialModels: models,
    });
    stop();
    assert.equal(updates, 1, "one repository update");

    const view = created.view;
    const provider = view.providers.find((item) => item.providerId === created.providerId);
    assert.ok(provider);
    assert.equal(provider.providerName, "Compat Cloud");
    assert.equal(provider.effectiveConfig.api?.type, "openai-chat-completions");
    assert.equal(provider.effectiveConfig.api?.baseUrl, "https://compat.invalid/v1");
    assert.equal(provider.effectiveConfig.access?.type, "api-key");
    assert.equal(provider.effectiveConfig.access?.apiKey, undefined, "no credential is created");
    assert.deepEqual(provider.models.map((model) => model.modelId), ["chat-large", "chat-plain"]);
    const large = provider.models.find((model) => model.modelId === "chat-large");
    assert.equal(large?.effectiveConfig.enabled, true);
    assert.equal(large?.effectiveConfig.properties?.contextWindow, 131_072);
    assert.equal(large?.effectiveConfig.optionSpecs?.maxOutputTokens?.max, 8_192);
    assert.deepEqual(large?.effectiveConfig.properties?.price, {
      inputPerMillion: 2,
      outputPerMillion: 8,
      cachedInputPerMillion: 0.5,
    });
    assert.equal(large?.effectiveConfig.properties?.inputFormat?.supportsImage, true);
    assert.equal(provider.models.find((model) => model.modelId === "chat-plain")?.effectiveConfig.enabled, true);
    const after = await personalRepository.read();
    assert.deepEqual(after.defaultModelSelection, before.defaultModelSelection, "the default model is unchanged");

    // Persisted: a fresh runtime over the same file sees the same provider and metadata.
    const text = await readFile(personalFilePath, "utf8");
    assert.doesNotMatch(text, /COMPAT_API_KEY|apiKey/u);
    const { runtime: second } = startRuntime(personalFilePath, join(dir, "builtin-active-2.json"));
    try {
      await second.start();
      const reloaded = (await second.providerSettings.getView()).providers.find((item) => item.providerId === created.providerId);
      assert.deepEqual(reloaded?.models.map((model) => model.modelId), ["chat-large", "chat-plain"]);
      assert.equal(
        reloaded?.models.find((model) => model.modelId === "chat-large")?.effectiveConfig.properties?.contextWindow,
        131_072,
      );
    } finally {
      second.dispose();
    }
  });
});

test("a record without an endpoint or format still creates an editable custom provider", async () => {
  await withRuntime(async ({ runtime }) => {
    const created = await runtime.providerSettings.createPersonalProvider({
      providerName: "SDK Only",
      initialModels: [{ modelId: "s1" }],
    });
    const provider = created.view.providers.find((item) => item.providerId === created.providerId);
    assert.equal(provider?.effectiveConfig.api?.baseUrl ?? undefined, undefined);
    assert.deepEqual(provider?.models.map((model) => model.modelId), ["s1"]);
  });
});

test("invalid catalog creations write nothing", async () => {
  await withRuntime(async ({ runtime, personalRepository }) => {
    const before = await personalRepository.read();
    const attempts: Array<[string, Parameters<typeof runtime.providerSettings.createPersonalProvider>[0]]> = [
      ["credentials in the endpoint", { providerName: "X", initialConfig: { api: { baseUrl: "https://user:pw@x.invalid/v1" } }, initialModels: [{ modelId: "m" }] }],
      ["non-http endpoint", { providerName: "X", initialConfig: { api: { baseUrl: "file:///etc/hosts" } }, initialModels: [{ modelId: "m" }] }],
      ["unknown format", { providerName: "X", initialConfig: { api: { type: "made-up" as never, baseUrl: "https://x.invalid/v1" } }, initialModels: [{ modelId: "m" }] }],
      ["repeated model IDs", { providerName: "X", initialModels: [{ modelId: "m" }, { modelId: "m" }] }],
      ["bad metadata", { providerName: "X", initialModels: [{ modelId: "m", contextWindow: -1 }] }],
      ["unsupported field", { providerName: "X", initialModels: [{ modelId: "m", apiKey: "secret" } as never] }],
      ["no models", { providerName: "X", initialModels: [] }],
      ["too many models", { providerName: "X", initialModels: Array.from({ length: 10_001 }, (_, index) => ({ modelId: `m${index}` })) }],
      ["membership given twice", { providerName: "X", initialConfig: { personalModelIds: ["a"] }, initialModels: [{ modelId: "m" }] }],
      ["template with catalog models", { templateId: "ollama", initialModels: [{ modelId: "m" }] }],
      // Regression (verifier report wf-r159-g1): unsafe characters were accepted and stored.
      ["right-to-left override in the name", { providerName: "Safe\u202Etxt", initialModels: [{ modelId: "m" }] }],
      ["NUL in the name", { providerName: "Nul\u0000", initialModels: [{ modelId: "m" }] }],
      ["BEL in a model ID", { providerName: "X", initialModels: [{ modelId: "model\u0007" }] }],
      ["isolate in a model ID with metadata", { providerName: "X", initialModels: [{ modelId: "m\u2066", contextWindow: 10 }] }],
    ];
    for (const [label, input] of attempts) {
      await assert.rejects(runtime.providerSettings.createPersonalProvider(input), Error, label);
    }
    const after = await personalRepository.read();
    assert.equal(after.revision, before.revision, "nothing was written");
  });
});
