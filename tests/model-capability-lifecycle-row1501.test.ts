// Run with: pnpm exec tsx --test tests/model-capability-lifecycle-row1501.test.ts
// specs/model-capability-lifecycle.md (ledger row 1501): provider surfaces, availability records
// per surface, the request mapping with a model's declaration across API formats, image detail,
// the schema, and the configuration round trip.
import assert from "node:assert/strict";
import test from "node:test";
import {
  applyProviderRequestOptionFieldsWithOutcomes,
  ApiKeyAccessConfig,
  describeModelRequestControls,
  extractManualModelConfig,
  mapProviderRequestOptions,
  ModelConfig,
  ModelConfigRules,
  modelLifecycleBadge,
  ProviderApiConfig,
  ProviderConfig,
  ProviderConfigMap,
  ProviderConfigResolver,
  ProviderRegistry,
  resolveModelLifecycle,
  resolveProviderSurface,
  type ProviderApiType,
} from "../packages/provider/src/index.ts";
import {
  completeModelConfigDataSchema,
  modelLifecycleSchema,
  modelRequestControlsSchema,
  type ModelLifecycleRecord,
} from "../packages/shared/src/model-config.ts";
import { providerRequestOptionsDataSchema } from "../packages/provider/src/config/provider-data-schema.ts";

const COMPLETE_PROPERTIES = {
  contextWindow: 128_000,
  requiresMfjsToolSchema: false,
  inputFormat: { supportsText: true, supportsImage: true, supportsAudio: false, supportsVideo: false, supportsPdf: false },
  outputFormat: { supportsText: true },
  supportsToolCall: true,
  supportsJsonSchemaOutput: true,
  supportsNativeWebSearch: false,
  supportsMidConversationSystem: true,
};
const OPTION_SPECS = {
  maxOutputTokens: { max: 4096, map: "{}" },
  reasoningLevel: { values: ["low", "high"], map: '{"reasoning": {"effort": reasoningLevel}}' },
};

test("surfaces come from the provider's configuration only", () => {
  assert.equal(resolveProviderSurface({ baseUrl: "http://127.0.0.1:11434/v1" }), "local");
  assert.equal(resolveProviderSurface({ baseUrl: "http://192.168.1.20:1234/v1" }), "local");
  assert.equal(resolveProviderSurface({ baseUrl: "http://studio.local:8080/v1" }), "local");
  // The Orvlet Engine placeholder endpoint is loopback.
  assert.equal(resolveProviderSurface({ baseUrl: "http://127.0.0.1:0/v1" }), "local");
  assert.equal(resolveProviderSurface({ baseUrl: "https://api.openai.com/v1" }), "api");
  assert.equal(resolveProviderSurface({ baseUrl: "https://openrouter.ai/api/v1" }), "api");
  assert.equal(
    resolveProviderSurface({ baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com", credentialSourceType: "aws" }),
    "cloud-marketplace",
  );
  assert.equal(resolveProviderSurface({ baseUrl: "https://x.example/v1", credentialSourceType: "google-adc" }), "cloud-marketplace");
  assert.equal(resolveProviderSurface({ baseUrl: "https://contoso.openai.azure.com/openai/v1" }), "cloud-marketplace");
  // A helper key changes nothing about where requests go.
  assert.equal(resolveProviderSurface({ baseUrl: "https://api.openai.com/v1", credentialSourceType: "command" }), "api");
  assert.equal(resolveProviderSurface({ baseUrl: null }), "api");
});

const GPT4O_RECORDS: readonly ModelLifecycleRecord[] = [
  { surface: "chatgpt", stage: "retired", date: "2026-02-13", source: "https://openai.com/index/retiring-gpt-4o-and-older-models" },
  { surface: "api", stage: "current" },
];

test("a ChatGPT retirement does not retire the model on the API or on this Mac", () => {
  const api = resolveModelLifecycle({ records: GPT4O_RECORDS, surface: "api", today: "2026-10-09" });
  assert.equal(api.current?.effectiveStage, "current");
  assert.deepEqual(api.elsewhere.map((record) => [record.surface, record.effectiveStage]), [["chatgpt", "retired"]]);
  assert.equal(modelLifecycleBadge(api), undefined);

  const local = resolveModelLifecycle({ records: GPT4O_RECORDS, surface: "local", today: "2026-10-09" });
  assert.equal(local.current, undefined);
  assert.equal(local.elsewhere.length, 2);
  assert.equal(modelLifecycleBadge(local), undefined);

  // Only a record of the model's own surface applies.
  const onlyChatgpt = resolveModelLifecycle({ records: [GPT4O_RECORDS[0]!], surface: "api", today: "2026-10-09" });
  assert.equal(onlyChatgpt.current, undefined);
});

test("deprecated records turn into retirements on their date; badges are short and dated", () => {
  const deprecated: ModelLifecycleRecord = { surface: "api", stage: "deprecated", date: "2026-11-01" };
  const before = resolveModelLifecycle({ records: [deprecated], surface: "api", today: "2026-10-09" });
  assert.equal(before.current?.effectiveStage, "deprecated");
  assert.equal(modelLifecycleBadge(before), "Shuts down Nov 1, 2026");
  const after = resolveModelLifecycle({ records: [deprecated], surface: "api", today: "2026-11-01" });
  assert.equal(after.current?.effectiveStage, "retired");
  assert.equal(modelLifecycleBadge(after), "Retired");
  const preview = resolveModelLifecycle({ records: [{ surface: "api", stage: "preview", restricted: true }], surface: "api" });
  assert.equal(modelLifecycleBadge(preview), "Preview · Restricted access");
  const restricted = resolveModelLifecycle({ records: [{ surface: "api", stage: "current", restricted: true }], surface: "api" });
  assert.equal(modelLifecycleBadge(restricted), "Restricted access");
  const planned = resolveModelLifecycle({ records: [{ surface: "local", stage: "planned", date: "2027-01-15" }], surface: "local" });
  assert.equal(modelLifecycleBadge(planned), "Planned for Jan 15, 2027");
});

test("the schema accepts real records and refuses impossible ones", () => {
  assert.equal(modelLifecycleSchema.safeParse(GPT4O_RECORDS).success, true);
  assert.equal(modelLifecycleSchema.safeParse([{ surface: "api", stage: "retired", date: "2026-02-30" }]).success, false);
  assert.equal(modelLifecycleSchema.safeParse([{ surface: "api", stage: "retired" }, { surface: "api", stage: "current" }]).success, false);
  assert.equal(modelLifecycleSchema.safeParse([{ surface: "api", stage: "retired", source: "http://example.com" }]).success, false);
  assert.equal(modelLifecycleSchema.safeParse([{ surface: "store", stage: "retired" }]).success, false);
  assert.equal(modelRequestControlsSchema.safeParse({ serviceTiers: ["default", "flex"], verbosity: false, imageDetail: ["low"], customTools: true }).success, true);
  assert.equal(modelRequestControlsSchema.safeParse({ serviceTiers: ["default", "default"] }).success, false);
  assert.equal(modelRequestControlsSchema.safeParse({ serviceTiers: ["turbo"] }).success, false);
  assert.equal(providerRequestOptionsDataSchema.safeParse({ imageDetail: "original" }).success, true);
  assert.equal(providerRequestOptionsDataSchema.safeParse({ imageDetail: "max" }).success, false);
  assert.equal(
    completeModelConfigDataSchema.safeParse({
      enabled: true,
      properties: { ...COMPLETE_PROPERTIES, requestControls: { verbosity: true }, lifecycle: GPT4O_RECORDS },
      optionSpecs: OPTION_SPECS,
    }).success,
    true,
  );
});

const OPTIONS = { serviceTier: "priority", verbosity: "low", reasoningSummary: "detailed", imageDetail: "high" } as const;
const CONTROLS = { serviceTiers: ["default", "flex"], verbosity: false, imageDetail: ["low", "auto"] } as const;

test("format switches: the API format decides first, then the model's declaration", () => {
  const map = (apiType: ProviderApiType, modelControls?: typeof CONTROLS) =>
    mapProviderRequestOptions({
      apiType,
      options: OPTIONS,
      baseUrl: "https://api.example.invalid/v1",
      ...(modelControls ? { modelControls, modelId: "m-1" } : {}),
    });
  // Without a declaration every option the Responses format has is sent.
  assert.deepEqual(
    map("openai-responses").fields.map((field) => [field.option, field.path.join("."), field.value, field.target ?? null]),
    [
      ["serviceTier", "service_tier", "priority", null],
      ["verbosity", "text.verbosity", "low", null],
      ["verbosity", "text.format.type", "text", null],
      ["reasoningSummary", "reasoning.summary", "detailed", null],
      ["imageDetail", "detail", "high", "responses-image-parts"],
    ],
  );
  const responses = map("openai-responses", CONTROLS);
  assert.deepEqual(responses.fields.map((field) => field.option), ["reasoningSummary"]);
  assert.deepEqual(responses.ignored, [
    { option: "serviceTier", message: 'Not sent: "m-1" does not offer Fast speed on this provider (model settings).' },
    { option: "verbosity", message: 'Not sent: "m-1" does not accept an answer length on this provider (model settings).' },
    { option: "imageDetail", message: 'Not sent: "m-1" does not accept High image detail on this provider (model settings).' },
  ]);
  // Chat Completions has no reasoning summary: the format's note, not the model's.
  const chat = map("openai-chat-completions", CONTROLS);
  assert.deepEqual(chat.fields, []);
  assert.deepEqual(chat.ignored.map((item) => item.message), [
    'Not sent: "m-1" does not offer Fast speed on this provider (model settings).',
    'Not sent: "m-1" does not accept an answer length on this provider (model settings).',
    "Not sent: the Chat Completions API has no reasoning summary setting.",
    'Not sent: "m-1" does not accept High image detail on this provider (model settings).',
  ]);
  const chatImage = map("openai-chat-completions").fields.find((field) => field.option === "imageDetail");
  assert.deepEqual(chatImage, { option: "imageDetail", path: ["image_url", "detail"], value: "high", target: "chat-image-parts" });
  // Anthropic, Bedrock and Vertex have no image detail.
  for (const apiType of ["anthropic-messages", "bedrock-converse"] as const) {
    assert.ok(map(apiType).ignored.some((item) => item.option === "imageDetail" && /has no image detail setting/u.test(item.message)));
  }
  // A declaration that offers the tier lets it through.
  const offered = mapProviderRequestOptions({
    apiType: "openai-responses",
    options: { serviceTier: "flex" },
    modelControls: { serviceTiers: ["flex"] },
    modelId: "m-1",
  });
  assert.deepEqual(offered.fields.map((field) => field.value), ["flex"]);
  // An empty declaration offers no speed at all.
  assert.equal(
    mapProviderRequestOptions({ apiType: "openai-responses", options: { serviceTier: "default" }, modelControls: { serviceTiers: [] } }).ignored[0]!.message,
    "Not sent: This model does not offer Standard speed on this provider (model settings).",
  );
});

test("model switches: two models of one provider send different fields", () => {
  const base = { apiType: "openai-responses" as const, options: { serviceTier: "priority" as const, verbosity: "high" as const } };
  const a = mapProviderRequestOptions({ ...base, modelId: "fast-model", modelControls: { serviceTiers: ["priority", "default"] } });
  const b = mapProviderRequestOptions({ ...base, modelId: "plain-model", modelControls: { serviceTiers: ["default"], verbosity: true } });
  assert.deepEqual(a.fields.map((field) => field.path.join(".")), ["service_tier", "text.verbosity", "text.format.type"]);
  assert.deepEqual(b.fields.map((field) => field.path.join(".")), ["text.verbosity", "text.format.type"]);
  assert.deepEqual(b.ignored.map((item) => item.option), ["serviceTier"]);
});

test("image detail is written on every image part without one and reported", () => {
  const field = mapProviderRequestOptions({ apiType: "openai-responses", options: { imageDetail: "low" } }).fields;
  const body = {
    input: [
      { role: "user", content: [{ type: "input_text", text: "a" }, { type: "input_image", image_url: "data:x" }] },
      { role: "user", content: [{ type: "input_image", image_url: "data:y", detail: "high" }] },
    ],
  };
  const applied = applyProviderRequestOptionFieldsWithOutcomes(body, field);
  assert.equal(applied.outcomes[0]!.outcome, "applied");
  const input = applied.body.input as Array<{ content: Array<Record<string, unknown>> }>;
  assert.equal(input[0]!.content[1]!.detail, "low");
  // A detail the request already carried is kept.
  assert.equal(input[1]!.content[0]!.detail, "high");
  assert.equal(body.input[0]!.content[1]!.hasOwnProperty("detail"), false, "the original body is not mutated");
  const noImage = applyProviderRequestOptionFieldsWithOutcomes({ input: [{ role: "user", content: [{ type: "input_text", text: "a" }] }] }, field);
  assert.equal(noImage.outcomes[0]!.outcome, "skipped");
  const allKept = applyProviderRequestOptionFieldsWithOutcomes({ input: [{ role: "user", content: [{ type: "input_image", detail: "auto" }] }] }, field);
  assert.deepEqual(allKept.outcomes[0], { field: field[0], outcome: "kept", keptValue: "auto" });

  const chatField = mapProviderRequestOptions({ apiType: "openai-chat-completions", options: { imageDetail: "original" } }).fields;
  const chat = applyProviderRequestOptionFieldsWithOutcomes(
    { messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:z" } }] }] },
    chatField,
  );
  assert.deepEqual((chat.body.messages as Array<{ content: Array<{ image_url: unknown }> }>)[0]!.content[0]!.image_url, { url: "data:z", detail: "original" });
  // Other request options report what happened too.
  const kept = applyProviderRequestOptionFieldsWithOutcomes(
    { service_tier: "flex" },
    mapProviderRequestOptions({ apiType: "openai-responses", options: { serviceTier: "priority", reasoningSummary: "auto" } }).fields,
  );
  assert.deepEqual(kept.outcomes.map((item) => item.outcome), ["kept", "skipped"]);
});

test("declarations and records survive overlay, manual extraction and serialization", () => {
  const recommended = ModelConfig.fromData({ enabled: true, properties: COMPLETE_PROPERTIES, optionSpecs: OPTION_SPECS });
  const personal = ModelConfig.fromData({
    properties: { requestControls: { serviceTiers: ["default"], customTools: false }, lifecycle: [GPT4O_RECORDS[0]!] },
  });
  const effective = recommended.overlay(personal);
  assert.deepEqual(effective.toJSON().properties?.requestControls, { serviceTiers: ["default"], customTools: false });
  assert.deepEqual(effective.toJSON().properties?.lifecycle, [GPT4O_RECORDS[0]]);
  assert.deepEqual(effective.validateComplete(), []);
  // A later layer replaces a declaration whole; null clears it.
  const cleared = effective.overlay(ModelConfig.fromData({ properties: { requestControls: null } }));
  assert.equal(cleared.toJSON().properties?.requestControls, undefined);
  assert.deepEqual(cleared.toJSON().properties?.lifecycle, [GPT4O_RECORDS[0]]);
  const manual = extractManualModelConfig(effective.toJSON());
  assert.deepEqual(manual.properties.requestControls, { serviceTiers: ["default"], customTools: false });
  assert.deepEqual(manual.properties.lifecycle, [GPT4O_RECORDS[0]]);
});

test("local user models are retained: a record for another surface never removes, disables or hides a model", () => {
  const model = (lifecycle?: readonly ModelLifecycleRecord[]) =>
    ModelConfig.fromData({
      enabled: true,
      properties: { ...COMPLETE_PROPERTIES, ...(lifecycle ? { lifecycle: [...lifecycle] } : {}) },
      optionSpecs: OPTION_SPECS,
    });
  const provider = (baseUrl: string, modelId: string) =>
    new ProviderConfig({
      group: "standard-personal",
      access: new ApiKeyAccessConfig(baseUrl.startsWith("https") ? { apiKey: "synthetic-test-key" } : {}),
      api: new ProviderApiConfig({ type: "openai-chat-completions", baseUrl }),
      personalModelIds: [modelId],
    });
  const resolution = new ProviderConfigResolver().resolve({
    orvletBuiltinProviders: ProviderConfigMap.empty(),
    personalProviders: new ProviderConfigMap([
      { providerId: "cloud-api", config: provider("https://api.example.invalid/v1", "gpt-4o") },
      { providerId: "this-mac", config: provider("http://127.0.0.1:11434/v1", "gpt-4o") },
    ]),
    // A builtin model-id rule reaches every provider's gpt-4o; only its surface's record applies.
    orvletBuiltinModelRules: new ModelConfigRules([
      { type: "model", modelMatch: "gpt-4o", config: ModelConfig.fromData({ properties: { lifecycle: [...GPT4O_RECORDS] } }) },
    ]),
    personalModels: new ModelConfigRules([
      { type: "provider-model", providerId: "cloud-api", modelId: "gpt-4o", config: model() },
      { type: "provider-model", providerId: "this-mac", modelId: "gpt-4o", config: model() },
    ]),
  });
  assert.deepEqual(resolution.issues, []);
  const registry = new ProviderRegistry(resolution.registryProviders);
  for (const providerId of ["cloud-api", "this-mac"]) {
    assert.deepEqual(registry.validateSelection({ providerId, modelId: "gpt-4o", options: { reasoningLevel: "low" } }), { ok: true });
    const entry = registry.getModel(providerId, "gpt-4o");
    assert.ok(entry, `${providerId} keeps its model`);
    assert.notEqual(entry.config.enabled, false);
    const surface = resolveProviderSurface({ baseUrl: registry.getProvider(providerId)!.config.api.baseUrl });
    const lifecycle = resolveModelLifecycle({ records: entry.config.properties.lifecycle, surface, today: "2026-10-09" });
    assert.equal(modelLifecycleBadge(lifecycle), undefined, `${providerId} shows no retirement`);
    assert.equal(lifecycle.elsewhere.some((record) => record.surface === "chatgpt" && record.effectiveStage === "retired"), true);
  }
});

test("On this provider: one line per control from the same mapping", () => {
  const lines = describeModelRequestControls({
    apiType: "openai-responses",
    baseUrl: "https://api.example.invalid/v1",
    options: { serviceTier: "priority", reasoningSummary: "concise", imageDetail: "low" },
    modelControls: { serviceTiers: ["default"], customTools: true },
    modelId: "m-2",
    reasoningLevels: ["default", "low", "high"],
  });
  assert.deepEqual(
    lines.map((line) => [line.control, line.status, line.text]),
    [
      ["reasoningLevel", "info", "Levels offered: low, high. Each request sends what this model's option map writes for the chosen level."],
      ["serviceTier", "not-sent", 'Speed Fast. Not sent: "m-2" does not offer Fast speed on this provider (model settings).'],
      ["verbosity", "not-chosen", "Not chosen on this provider or model."],
      ["reasoningSummary", "sent", "Reasoning summary Concise. Sent when the request carries a reasoning level: reasoning.summary = concise."],
      ["imageDetail", "sent", "Image detail Low. Sent on image inputs: each image part's detail = low."],
      ["promptCacheRetention", "not-chosen", "Not chosen on this provider or model."],
      ["tools", "sent", "ApplyPatch is sent as a custom tool whose plain-text input follows a Lark grammar of the patch format. Bash is sent as a JSON function tool."],
    ],
  );
  const local = describeModelRequestControls({ apiType: "openai-responses", baseUrl: "http://127.0.0.1:8080/v1", options: { serviceTier: "ultrafast" } });
  assert.equal(local.find((line) => line.control === "serviceTier")?.status, "not-sent");
});
