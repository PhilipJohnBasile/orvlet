import assert from "node:assert/strict";
import { test } from "node:test";
import {
  PROVIDER_MODEL_METADATA_FILE_MAX_BYTES,
  parseProviderModelMetadataFile,
  serializeProviderModelMetadataFile,
  validateProviderModelMetadataEntries,
} from "../packages/provider/src/model-metadata-file.js";

test("parses supported models.dev metadata and discards unrelated provider data", () => {
  const metadata = parseProviderModelMetadataFile(
    JSON.stringify({
      example: {
        id: "example",
        name: "Example Provider",
        npm: "@example/sdk",
        api: "https://provider.invalid/v1",
        env: ["EXAMPLE_API_KEY"],
        models: {
          "example-chat": {
            id: "example-chat",
            name: "Example Chat",
            limit: { context: 131_072, output: 8_192 },
            cost: { input: 2.5, output: 10, cache_read: 0.25, cache_write: 1 },
            modalities: { input: ["text", "image", "pdf", "audio"], output: ["text"] },
            tool_call: true,
          },
          "example-without-supported-facts": {
            id: "example-without-supported-facts",
            name: "No metadata",
            tool_call: true,
          },
        },
      },
    }),
  );

  assert.equal(metadata.format, "models.dev");
  assert.equal(metadata.providers.length, 1);
  assert.equal(metadata.providers[0]?.providerName, "Example Provider");
  assert.deepEqual(metadata.providers[0]?.models, [
    {
      modelId: "example-chat",
      contextWindow: 131_072,
      maxOutputTokens: 8_192,
      price: {
        inputPerMillion: 2.5,
        outputPerMillion: 10,
        cachedInputPerMillion: 0.25,
        cacheWritePerMillion: 1,
      },
      inputFormat: { supportsImage: true, supportsVideo: false, supportsPdf: true },
      outputFormat: { supportsText: true },
    },
  ]);
  assert.equal(JSON.stringify(metadata).includes("provider.invalid"), false);
  assert.equal(JSON.stringify(metadata).includes("EXAMPLE_API_KEY"), false);
});

test("Orvlet metadata export round-trips only the supported settings", () => {
  const text = serializeProviderModelMetadataFile({
    providerId: "custom-cloud",
    providerName: "Custom Cloud",
    models: [
      {
        modelId: "chat-1",
        contextWindow: 65_536,
        maxOutputTokens: 4_096,
        price: { inputPerMillion: 1.2, cachedInputPerMillion: 0.3 },
        inputFormat: { supportsImage: true, supportsPdf: false },
        outputFormat: { supportsText: true },
      },
    ],
  });

  const document = JSON.parse(text) as Record<string, unknown>;
  assert.deepEqual(Object.keys(document).sort(), ["format", "models", "provider", "version"]);
  assert.equal(text.includes("api"), false);
  assert.equal(text.includes("key"), false);
  assert.deepEqual(parseProviderModelMetadataFile(text), {
    format: "orvlet",
    providers: [
      {
        providerId: "custom-cloud",
        providerName: "Custom Cloud",
        models: [
          {
            modelId: "chat-1",
            contextWindow: 65_536,
            maxOutputTokens: 4_096,
            price: { inputPerMillion: 1.2, cachedInputPerMillion: 0.3 },
            inputFormat: { supportsImage: true, supportsPdf: false },
            outputFormat: { supportsText: true },
          },
        ],
      },
    ],
  });
});

test("rejects unsafe, ambiguous, and oversized metadata files", () => {
  assert.throws(() => parseProviderModelMetadataFile("{"), /not valid JSON/u);
  assert.throws(
    () => parseProviderModelMetadataFile(" ".repeat(PROVIDER_MODEL_METADATA_FILE_MAX_BYTES + 1)),
    /larger than 16 MiB/u,
  );
  assert.throws(
    () =>
      parseProviderModelMetadataFile(
        JSON.stringify({
          format: "orvlet.provider-model-metadata",
          version: 1,
          provider: { id: "p", name: "Provider", api: { baseUrl: "https://secret.invalid" } },
          models: [],
        }),
      ),
    /not a supported Orvlet/u,
  );
  assert.throws(
    () =>
      parseProviderModelMetadataFile(
        JSON.stringify({
          format: "orvlet.provider-model-metadata",
          version: 1,
          provider: { id: "p", name: "Provider" },
          models: [
            { id: "same", contextWindow: 1_000 },
            { id: "same", contextWindow: 2_000 },
          ],
        }),
      ),
    /repeats a model ID/u,
  );
  assert.throws(
    () => validateProviderModelMetadataEntries([{ modelId: "m", price: { inputPerMillion: -1 } }]),
    /model metadata update is invalid/u,
  );
  assert.throws(
    () => validateProviderModelMetadataEntries([{ modelId: "m", price: {} }]),
    /invalid price/u,
  );
  assert.throws(
    () => validateProviderModelMetadataEntries([{ modelId: "m", inputFormat: {} }]),
    /invalid input modalities/u,
  );
  assert.throws(
    () =>
      validateProviderModelMetadataEntries([
        { modelId: "m", contextWindow: 1_024 },
        { modelId: "m", contextWindow: 2_048 },
      ]),
    /repeats a model ID/u,
  );
  assert.throws(
    () =>
      parseProviderModelMetadataFile(
        JSON.stringify({
          first: { id: "same-provider", name: "First", models: {} },
          second: { id: "same-provider", name: "Second", models: {} },
        }),
      ),
    /repeats a provider ID/u,
  );
});

test("a models.dev zero limit is read as absent, a negative limit is still refused", () => {
  // models.dev writes 0 for limits that image, audio and embedding models do not have; the real
  // api.json contains such records for most large providers.
  const metadata = parseProviderModelMetadataFile(
    JSON.stringify({
      p: {
        id: "p",
        name: "Provider",
        models: {
          image: { id: "image", limit: { context: 0, output: 0 }, modalities: { input: ["text"], output: ["image"] } },
          chat: { id: "chat", limit: { context: 128_000, output: 0 } },
        },
      },
    }),
  );
  assert.deepEqual(
    metadata.providers[0]?.models.map((model) => model),
    [
      { modelId: "image", inputFormat: { supportsImage: false, supportsVideo: false, supportsPdf: false }, outputFormat: { supportsText: false } },
      { modelId: "chat", contextWindow: 128_000 },
    ],
  );
  assert.throws(
    () => parseProviderModelMetadataFile(JSON.stringify({ p: { id: "p", name: "P", models: { m: { id: "m", limit: { context: -1 } } } } })),
    /invalid context window/u,
  );
});
