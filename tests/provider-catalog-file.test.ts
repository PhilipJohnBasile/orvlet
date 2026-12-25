// specs/custom-model-catalog.md, "Add a provider from a catalog file": parsing of a user-selected
// models.dev api.json into provider candidates. Set ORVLET_MODELS_DEV_FILE to also parse a real
// models.dev file (for example ~/.cache/opencode/models.json).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  parseProviderCatalogFile,
  providerCatalogApiType,
  providerCatalogBaseUrl,
} from "../packages/provider/src/provider-catalog-file.js";
import {
  parseProviderModelMetadataFile,
  validateProviderInitialModels,
} from "../packages/provider/src/model-metadata-file.js";

const catalog = {
  compat: {
    id: "compat",
    name: "Compat Cloud",
    npm: "@ai-sdk/openai-compatible",
    api: "https://compat.invalid/v1",
    env: ["COMPAT_API_KEY"],
    doc: "https://compat.invalid/docs",
    models: {
      "chat-large": {
        id: "chat-large",
        name: "Chat Large",
        limit: { context: 131_072, output: 8_192 },
        cost: { input: 2, output: 8, cache_read: 0.5 },
        modalities: { input: ["text", "image", "audio"], output: ["text"] },
        tool_call: true,
      },
      "chat-plain": { id: "chat-plain", name: "Plain", tool_call: false },
      "chat-old": { id: "chat-old", status: "deprecated", limit: { context: 4_096, output: 1_024 } },
      "image-gen": { id: "image-gen", limit: { context: 0, output: 0 }, modalities: { input: ["text"], output: ["image"] } },
      embed: { id: "embed", type: "embedding", modalities: { input: ["text"], output: ["text"] } },
      "no-output-limit": { id: "no-output-limit", limit: { context: 32_000, output: 0 } },
    },
  },
  messages: {
    id: "messages",
    name: "Messages Gateway",
    npm: "@ai-sdk/anthropic",
    api: "https://user:secret@messages.invalid/v1",
    models: { m1: { id: "m1", limit: { context: 200_000, output: 64_000 } } },
  },
  sdkonly: {
    id: "sdkonly",
    name: "SDK Only",
    npm: "@vendor/special-sdk",
    models: { s1: { id: "s1" } },
  },
  broken: {
    id: "broken",
    name: "Broken",
    npm: "@ai-sdk/openai-compatible",
    api: "https://broken.invalid/v1",
    models: { b1: { id: "b1", limit: { context: -5 } } },
  },
  repeated: {
    id: "repeated",
    name: "Repeated",
    models: { a: { id: "same" }, b: { id: "same" } },
  },
  notAProvider: { hello: "world" },
};

test("lists every provider record with endpoint, format and models, keeping bad records with a reason", () => {
  const file = parseProviderCatalogFile(JSON.stringify(catalog));
  assert.equal(file.format, "models.dev");
  assert.deepEqual(
    file.records.map((record) => record.providerId),
    ["compat", "messages", "sdkonly", "broken", "repeated"],
  );
  const [compat, messages, sdkonly, broken, repeated] = file.records;

  assert.equal(compat?.baseUrl, "https://compat.invalid/v1");
  assert.equal(compat?.apiType, "openai-chat-completions");
  assert.equal(compat?.unavailableReason, undefined);
  assert.deepEqual(
    compat?.models.map((model) => model.modelId),
    ["chat-large", "chat-plain", "no-output-limit"],
    "deprecated and non-chat models are skipped, file order is kept",
  );
  assert.equal(compat?.deprecatedModelCount, 1);
  assert.equal(compat?.nonChatModelCount, 2);
  assert.equal(compat?.modelsWithMetadata, 2);
  assert.deepEqual(compat?.models[2], { modelId: "no-output-limit", contextWindow: 32_000 }, "a zero limit is unset");
  assert.deepEqual(compat?.models[0], {
    modelId: "chat-large",
    contextWindow: 131_072,
    maxOutputTokens: 8_192,
    price: { inputPerMillion: 2, outputPerMillion: 8, cachedInputPerMillion: 0.5 },
    inputFormat: { supportsImage: true, supportsVideo: false, supportsPdf: false },
    outputFormat: { supportsText: true },
  });
  assert.deepEqual(compat?.models[1], { modelId: "chat-plain" });
  assert.doesNotMatch(JSON.stringify(compat), /COMPAT_API_KEY|docs|tool_call|npm/u, "nothing else is kept");

  assert.equal(messages?.apiType, "anthropic-messages");
  assert.equal(messages?.baseUrl, undefined, "an endpoint with credentials is never used");
  assert.equal(messages?.unavailableReason, undefined);

  assert.equal(sdkonly?.apiType, undefined, "an unknown package implies no format");
  assert.equal(sdkonly?.baseUrl, undefined);
  assert.equal(sdkonly?.unavailableReason, undefined);

  assert.match(broken?.unavailableReason ?? "", /Model b1: .*context window/u);
  assert.equal(broken?.models.length, 0);
  assert.match(repeated?.unavailableReason ?? "", /same is repeated/u);
});

test("endpoint and format rules", () => {
  assert.equal(providerCatalogBaseUrl("http://127.0.0.1:1234/v1"), "http://127.0.0.1:1234/v1");
  assert.equal(providerCatalogBaseUrl("https://example.invalid/api/v1?x=1"), "https://example.invalid/api/v1?x=1");
  for (const rejected of [
    "ftp://example.invalid/v1",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "https://user@example.invalid/v1",
    "https://example.invalid/v1#frag",
    "relative/path",
    "",
    42,
    undefined,
    `https://example.invalid/${"a".repeat(3_000)}`,
  ]) {
    assert.equal(providerCatalogBaseUrl(rejected), undefined, String(rejected).slice(0, 40));
  }
  assert.equal(providerCatalogApiType("@ai-sdk/openai"), "openai-responses");
  assert.equal(providerCatalogApiType("constructor"), undefined);
  assert.equal(providerCatalogApiType("toString"), undefined);
  assert.equal(providerCatalogApiType(undefined), undefined);
});

test("whole-file failures: not JSON, not a catalog, too large", () => {
  assert.throws(() => parseProviderCatalogFile("{"), /not valid JSON/u);
  assert.throws(() => parseProviderCatalogFile("[]"), /not a models\.dev api\.json/u);
  assert.throws(() => parseProviderCatalogFile(JSON.stringify({ a: { models: [] } })), /not a models\.dev/u);
  assert.throws(
    () => parseProviderCatalogFile(" ".repeat(16 * 1024 * 1024 + 1)),
    /larger than 16 MiB/u,
  );
});

test("a repeated provider ID makes the later record unavailable", () => {
  const file = parseProviderCatalogFile(
    JSON.stringify({ a: { id: "x", name: "X", models: { m: { id: "m" } } }, b: { id: "x", name: "X again", models: { m: { id: "m" } } } }),
  );
  assert.equal(file.records[0]?.unavailableReason, undefined);
  assert.match(file.records[1]?.unavailableReason ?? "", /repeated/u);
});

test("initial-model validation accepts models without metadata and refuses bad batches", () => {
  assert.deepEqual(validateProviderInitialModels([{ modelId: "a" }, { modelId: "b", contextWindow: 10 }]), [
    { modelId: "a" },
    { modelId: "b", contextWindow: 10 },
  ]);
  assert.throws(() => validateProviderInitialModels([]), /invalid/u);
  assert.throws(() => validateProviderInitialModels([{ modelId: "a" }, { modelId: "a" }]), /repeats a model ID/u);
  assert.throws(() => validateProviderInitialModels([{ modelId: "a", contextWindow: 0 }]), /invalid/u);
  assert.throws(() => validateProviderInitialModels([{ modelId: "a", apiKey: "x" }]), /invalid/u);
  assert.throws(
    () => validateProviderInitialModels(Array.from({ length: 10_001 }, (_, index) => ({ modelId: `m${index}` }))),
    /invalid/u,
  );
});

test("control, bidirectional-formatting and zero-width characters make a record unavailable and are never kept", () => {
  // Regression (verifier report wf-r159-g1): a name with U+202E and NUL and a model ID with BEL were
  // accepted from the file and stored.
  const file = parseProviderCatalogFile(
    JSON.stringify({
      rlo: { id: "rlo", name: "Safe\u202Etxt.exe", npm: "@ai-sdk/openai-compatible", api: "https://rlo.invalid/v1", models: { m: { id: "m" } } },
      nul: { id: "nul", name: "Nul\u0000Name", models: { m: { id: "m" } } },
      bel: { id: "bel", name: "Bel", models: { a: { id: "ok" }, b: { id: "model\u0007id" } } },
      bidiModel: { id: "bidiModel", name: "Bidi model", models: { a: { id: "gpt\u2066x\u2069" } } },
      zeroWidth: { id: "zero\u200Bwidth", name: "Zero width", models: { m: { id: "m" } } },
      lineSep: { id: "lineSep", name: "Line\u2028Sep", models: { m: { id: "m" } } },
      c1: { id: "c1", name: "C1", models: { m: { id: "m\u0085" } } },
      tabUrl: { id: "tabUrl", name: "Tab URL", npm: "@ai-sdk/openai-compatible", api: "https://ta\tb.invalid/v1", models: { m: { id: "m" } } },
      fine: { id: "fine", name: "Fine – Ünïcode 模型", models: { m: { id: "vendor/model-1.5:latest" } } },
    }),
  );
  const byId = new Map(file.records.map((record) => [record.providerId, record]));
  for (const [id, pattern] of [
    ["rlo", /provider name contains a control, bidirectional formatting or zero-width character/u],
    ["nul", /provider name contains/u],
    ["bel", /model ID contains/u],
    ["bidiModel", /model ID contains/u],
    ["zero\uFFFDwidth", /provider ID contains/u],
    ["lineSep", /provider name contains/u],
    ["c1", /model ID contains/u],
  ] as const) {
    const record = byId.get(id);
    assert.ok(record, `${id} is listed`);
    assert.match(record.unavailableReason ?? "", pattern, id);
    assert.equal(record.models.length, 0, `${id} offers no models`);
  }
  // Nothing displayed or offered carries an unsafe character; a rejected ID is shown with U+FFFD.
  for (const record of file.records) {
    for (const text of [record.providerId, record.providerName, record.baseUrl ?? "", record.unavailableReason ?? "", ...record.models.map((model) => model.modelId)]) {
      assert.doesNotMatch(text, /[\p{Cc}\p{Cf}\u2028\u2029]/u, JSON.stringify(text));
    }
  }
  assert.equal(byId.get("tabUrl")?.baseUrl, undefined, "a URL with a tab is rejected, not silently cleaned");
  assert.equal(byId.get("tabUrl")?.unavailableReason, undefined);
  assert.equal(byId.get("fine")?.providerName, "Fine – Ünïcode 模型", "ordinary non-ASCII text is kept");
  assert.equal(byId.get("fine")?.unavailableReason, undefined);
  assert.equal(providerCatalogBaseUrl("https://ex\u202Eample.invalid/v1"), undefined);
  assert.equal(providerCatalogBaseUrl("https://example.invalid/v1\n"), "https://example.invalid/v1", "only surrounding whitespace is trimmed");
});

test("initial-model and metadata-file validation refuse unsafe model IDs", () => {
  for (const modelId of ["a\u0007b", "a\u0000", "x\u202Ey", "zero\u200Dwidth", "a\u2029b"]) {
    assert.throws(() => validateProviderInitialModels([{ modelId }]), /contains a control/u, JSON.stringify(modelId));
  }
  assert.throws(
    () => parseProviderModelMetadataFile(JSON.stringify({ p: { id: "p", name: "P\u202E", models: { m: { id: "m", limit: { context: 10 } } } } })),
    /invalid provider entry/u,
  );
  assert.throws(
    () => parseProviderModelMetadataFile(JSON.stringify({ p: { id: "p", name: "P", models: { m: { id: "m\u0007", limit: { context: 10 } } } } })),
    /model ID contains a control/u,
  );
  assert.throws(
    () =>
      parseProviderModelMetadataFile(
        JSON.stringify({ format: "orvlet.provider-model-metadata", version: 1, provider: { id: "p", name: "P\u0000" }, models: [] }),
      ),
    /not a supported Orvlet model metadata file/u,
  );
});

const realFile = process.env.ORVLET_MODELS_DEV_FILE;
test("a real models.dev api.json lists 75+ providers", { skip: realFile ? false : "ORVLET_MODELS_DEV_FILE not set" }, () => {
  const file = parseProviderCatalogFile(readFileSync(realFile!, "utf8"));
  const usable = file.records.filter((record) => !record.unavailableReason);
  const withEndpoint = usable.filter((record) => record.baseUrl && record.apiType);
  const models = usable.reduce((total, record) => total + record.models.length, 0);
  console.log(
    `records=${file.records.length} usable=${usable.length} withEndpointAndFormat=${withEndpoint.length} models=${models} unavailable=${JSON.stringify(
      file.records.filter((record) => record.unavailableReason).map((record) => [record.providerId, record.unavailableReason]),
    )}`,
  );
  assert.ok(file.records.length >= 75, `${file.records.length} providers`);
  assert.ok(usable.length >= 75, `${usable.length} usable providers`);
});
