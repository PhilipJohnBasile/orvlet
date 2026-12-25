import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ModelConfig, parseModelConfig, parseProviderConfig, type ModelId } from "@orvlet/provider";
import { createProviderConfigRuntime } from "../src/model-provider/providerConfigRuntime.js";

async function withConfigService(
  run: (runtime: ReturnType<typeof createProviderConfigRuntime>) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-model-metadata-"));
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
    await run(runtime);
  } finally {
    runtime.dispose();
    await rm(dir, { recursive: true, force: true });
  }
}

test("metadata import is one atomic personal-config update and preserves unrelated provider state", async () => {
  await withConfigService(async (runtime) => {
    const { providerId } = await runtime.configService.createPersonalProvider({
      providerName: "Metadata Test",
      initialConfig: parseProviderConfig({
        api: { type: "openai-chat-completions", baseUrl: "http://127.0.0.1:18080/v1" },
      }),
    });
    const modelId = "custom-chat" as ModelId;
    await runtime.configService.addPersonalModel(
      providerId,
      modelId,
      parseModelConfig({
        properties: {
          contextWindow: 8_192,
          inputFormat: {
            supportsText: true,
            supportsImage: false,
            supportsVideo: true,
            supportsAudio: true,
            supportsPdf: false,
          },
          outputFormat: { supportsText: true },
          supportsToolCall: true,
          price: { outputPerMillion: 9 },
        },
        optionSpecs: { maxOutputTokens: { max: 2_048, map: "{}" } },
      }),
    );
    const before = await runtime.personalRepository.read();
    const originalProvider = before.providers.get(providerId)!;
    const originalDefaults = before.defaultModelSelection;
    let updateEvents = 0;
    const listener = runtime.personalRepository.onDidChange(() => {
      updateEvents += 1;
    });

    await runtime.configService.applyProviderModelMetadata(
      providerId,
      [
        {
          modelId,
          contextWindow: 65_536,
          maxOutputTokens: 4_096,
          price: { inputPerMillion: 1, cachedInputPerMillion: 0.25 },
          inputFormat: { supportsImage: true, supportsVideo: false, supportsPdf: true },
          outputFormat: { supportsText: true },
        },
      ],
      before.revision,
    );
    listener();

    const after = await runtime.personalRepository.read();
    assert.equal(updateEvents, 1);
    assert.equal(after.revision === before.revision, false);
    assert.equal(after.providers.get(providerId)?.toJSON().personalModelIds?.[0], modelId);
    assert.deepEqual(after.providers.get(providerId)?.toJSON(), originalProvider.toJSON());
    assert.equal(after.providers.get(providerId)?.api?.baseUrl, "http://127.0.0.1:18080/v1");
    assert.deepEqual(after.defaultModelSelection, originalDefaults);
    assert.deepEqual(after.models.getExact(providerId, modelId)?.toJSON(), {
      enabled: true,
      properties: {
        contextWindow: 65_536,
        inputFormat: {
          supportsText: true,
          supportsImage: true,
          supportsVideo: false,
          supportsAudio: true,
          supportsPdf: true,
        },
        outputFormat: { supportsText: true },
        price: { inputPerMillion: 1, outputPerMillion: 9, cachedInputPerMillion: 0.25 },
        supportsToolCall: true,
      },
      optionSpecs: { maxOutputTokens: { max: 4_096, map: "{}" } },
    });
  });
});

test("metadata import rejects stale, unknown, and mixed valid/invalid batches without partial writes", async () => {
  await withConfigService(async (runtime) => {
    const { providerId } = await runtime.configService.createPersonalProvider({
      providerName: "Metadata Test",
    });
    const modelId = "existing-chat" as ModelId;
    await runtime.configService.addPersonalModel(providerId, modelId, ModelConfig.empty());
    const before = await runtime.personalRepository.read();
    const valid = { modelId, contextWindow: 32_768 };

    await assert.rejects(
      runtime.configService.applyProviderModelMetadata(providerId, [valid], "stale-revision"),
      /revision conflict/u,
    );
    await assert.rejects(
      runtime.configService.applyProviderModelMetadata(
        providerId,
        [valid, { modelId: "not-configured" as ModelId, contextWindow: 16_384 }],
        before.revision,
      ),
      /no longer has one of the previewed models/u,
    );

    const after = await runtime.personalRepository.read();
    assert.equal(after.revision, before.revision);
    assert.equal(after.models.getExact(providerId, modelId)?.properties?.contextWindow, undefined);
  });
});
