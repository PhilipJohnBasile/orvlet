// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/model-request-controls-row1501.test.ts
// specs/model-capability-lifecycle.md (ledger row 1501), through the real model adapter: what each
// model of a provider is sent across API formats and task speeds, the per-request report of
// applied and ignored settings, and truthful refusals that are sent once and never retried.
import assert from "node:assert/strict";
import test from "node:test";
import { isModelFallbackEligibleFailure, runWithModelInvocationContext } from "@orvlet/contracts";
import {
  ApiKeyAccessConfig,
  createRegistryProviderConfig,
  ProviderApiConfig,
  ProviderConfig,
  type ProviderApiType,
  type ProviderRequestOptions,
} from "@orvlet/provider";
import type { ModelLifecycleRecord, ModelRequestControls } from "@orvlet/shared/model-config";
import { lastModelRequestRecordSchema } from "@orvlet/shared/last-model-request";
import { AiSdkModelAdapter } from "../src/model/runner.ts";
import { clearLastModelRequests, getLastModelRequest } from "../src/model/last-model-request.ts";
import { classifyProviderRefusal } from "../src/model/provider-entitlement-failure.ts";

const CLOUD = "https://api.example.invalid/v1";
const PNG = `data:image/png;base64,${Buffer.from("synthetic-image-bytes").toString("base64")}`;

function modelConfig(extra: { requestControls?: ModelRequestControls; lifecycle?: ModelLifecycleRecord[] } = {}) {
  return {
    enabled: true,
    properties: {
      contextWindow: 128_000,
      requiresMfjsToolSchema: false,
      inputFormat: { supportsText: true, supportsImage: true, supportsAudio: false, supportsVideo: false, supportsPdf: false },
      outputFormat: { supportsText: true },
      supportsToolCall: false,
      supportsJsonSchemaOutput: false,
      supportsNativeWebSearch: false,
      supportsMidConversationSystem: true,
      ...extra,
    },
    optionSpecs: {
      maxOutputTokens: { max: 256, map: "{}" },
      reasoningLevel: {
        values: ["low", "high"],
        map: '{"reasoning": {"effort": reasoningLevel}, "reasoning_effort": reasoningLevel}',
      },
    },
  } as never;
}

interface Recorded {
  url: string;
  body: Record<string, unknown>;
}

function fakeTransport(reply: (recorded: Recorded) => Response = () => refusal(400, { error: { message: "recorded", type: "invalid_request_error" } })) {
  const requests: Recorded[] = [];
  const transport = (async (input: string | URL | Request, init?: RequestInit) => {
    const recorded = { url: String(input instanceof Request ? input.url : input), body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> };
    requests.push(recorded);
    return reply(recorded);
  }) as typeof globalThis.fetch;
  return { transport, requests };
}

function refusal(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function provider(apiType: ProviderApiType, requestOptions?: ProviderRequestOptions, baseUrl = CLOUD) {
  const created = createRegistryProviderConfig(
    new ProviderConfig({
      group: "standard-personal",
      access: new ApiKeyAccessConfig({ apiKey: "synthetic-row1501-key" }),
      api: new ProviderApiConfig({ type: apiType, baseUrl, ...(requestOptions ? { requestOptions } : {}) }),
    }),
  );
  if (!created.ok) throw new Error(JSON.stringify(created.issues));
  return created.config;
}

async function send(input: {
  readonly adapter: AiSdkModelAdapter;
  readonly apiType: ProviderApiType;
  readonly requestOptions?: ProviderRequestOptions;
  readonly baseUrl?: string;
  readonly modelId: string;
  readonly config: unknown;
  readonly sessionId: string;
  readonly reasoningLevel?: string;
  readonly tierOverride?: "priority" | "default" | "flex";
}): Promise<{ error?: Error & { code?: string; context?: Record<string, unknown> } }> {
  const model = input.adapter.createModel({
    providerId: `provider-${input.apiType}`,
    modelId: input.modelId,
    providerConfig: provider(input.apiType, input.requestOptions, input.baseUrl),
    modelConfig: input.config as never,
    options: { maxOutputTokens: 64, reasoningLevel: input.reasoningLevel ?? "high" },
  });
  try {
    await runWithModelInvocationContext(
      {
        metadata: { sessionId: input.sessionId },
        ...(input.tierOverride ? { requestServiceTierOverride: input.tierOverride } : {}),
      },
      async () => {
        for await (const _event of model.streamText({
          messages: [
            { role: "user", content: [{ type: "text", text: "Describe this image." }, { type: "image", mediaType: "image/png", dataUrl: PNG }] },
          ],
        } as never)) {
          // Drain until the fixture's refusal ends the stream.
        }
      },
    );
    return {};
  } catch (error) {
    return { error: error as Error & { code?: string; context?: Record<string, unknown> } };
  }
}

function adapter(transport: typeof globalThis.fetch, maxAttempts = 1) {
  return new AiSdkModelAdapter({
    env: {},
    transport,
    retry: { maxAttempts, baseDelayMs: 1, maxDelayMs: 1, jitter: false },
  });
}

const OPTIONS: ProviderRequestOptions = { serviceTier: "priority", verbosity: "low", reasoningSummary: "detailed", imageDetail: "high" };
const FAST = modelConfig({ requestControls: { serviceTiers: ["priority", "default"] } });
const PLAIN = modelConfig({ requestControls: { serviceTiers: ["default"], verbosity: false, imageDetail: ["low"] } });

function imageDetails(body: Record<string, unknown>): unknown[] {
  const details: unknown[] = [];
  for (const key of ["input", "messages"]) {
    for (const item of (body[key] as Array<{ content?: unknown }> | undefined) ?? []) {
      if (!Array.isArray(item.content)) continue;
      for (const part of item.content as Array<Record<string, unknown>>) {
        if (part.type === "input_image") details.push(part.detail);
        if (part.type === "image_url") details.push((part.image_url as Record<string, unknown>).detail);
      }
    }
  }
  return details;
}

test("model switches: two models of one provider are sent what each accepts, and each request reports it", { timeout: 20_000 }, async () => {
  clearLastModelRequests();
  const { transport, requests } = fakeTransport();
  const models = adapter(transport);
  await send({ adapter: models, apiType: "openai-responses", requestOptions: OPTIONS, modelId: "fast-model", config: FAST, sessionId: "s-fast" });
  await send({ adapter: models, apiType: "openai-responses", requestOptions: OPTIONS, modelId: "plain-model", config: PLAIN, sessionId: "s-plain" });
  assert.equal(requests.length, 2);
  const [fast, plain] = requests.map((request) => request.body);
  assert.equal(fast!.service_tier, "priority");
  assert.deepEqual((fast!.text as Record<string, unknown>).verbosity, "low");
  assert.deepEqual(fast!.reasoning, { effort: "high", summary: "detailed" });
  assert.deepEqual(imageDetails(fast!), ["high"]);
  assert.equal(plain!.service_tier, undefined);
  assert.equal((plain!.text as Record<string, unknown> | undefined)?.verbosity, undefined);
  assert.deepEqual(plain!.reasoning, { effort: "high", summary: "detailed" });
  assert.deepEqual(imageDetails(plain!), [undefined]);

  const fastReport = getLastModelRequest("s-fast")?.requestControls;
  assert.ok(fastReport, "the record carries the request settings");
  assert.equal(fastReport.reasoningLevel, "high");
  assert.ok(fastReport.effort.some((field) => field.path === "reasoning.effort" && field.value === "high"));
  assert.deepEqual(
    fastReport.applied.map((item) => [item.label, item.path, item.value]),
    [
      ["Speed Fast", "service_tier", "priority"],
      ["Answer length Short", "text.verbosity", "low"],
      ["Reasoning summary Detailed", "reasoning.summary", "detailed"],
      ["Image detail High", "each image part's detail", "high"],
    ],
  );
  assert.deepEqual(fastReport.notSent, []);
  const plainReport = getLastModelRequest("s-plain")?.requestControls;
  assert.deepEqual(plainReport?.applied.map((item) => item.option), ["reasoningSummary"]);
  assert.deepEqual(plainReport?.notSent.map((item) => item.message), [
    'Not sent: "plain-model" does not offer Fast speed on this provider (model settings).',
    'Not sent: "plain-model" does not accept an answer length on this provider (model settings).',
    'Not sent: "plain-model" does not accept High image detail on this provider (model settings).',
  ]);
});

test("the report stays within the Host's record schema for a long model id", { timeout: 20_000 }, async () => {
  clearLastModelRequests();
  const { transport } = fakeTransport();
  const longId = `/Users/someone/models/${"q".repeat(700)}.gguf`;
  await send({ adapter: adapter(transport), apiType: "openai-responses", requestOptions: OPTIONS, modelId: longId, config: PLAIN, sessionId: "s-long" });
  const record = getLastModelRequest("s-long");
  assert.ok(record?.requestControls);
  assert.equal(record.requestControls.notSent.length, 3);
  assert.ok(record.requestControls.notSent.every((item) => item.message.length <= 500));
  // The Host validates every record it reads from the agent with this schema.
  assert.equal(lastModelRequestRecordSchema.safeParse(record).success, true);
});

test("format switches: the same model on Chat Completions and Anthropic Messages", { timeout: 20_000 }, async () => {
  clearLastModelRequests();
  const { transport, requests } = fakeTransport();
  const models = adapter(transport);
  await send({ adapter: models, apiType: "openai-chat-completions", requestOptions: OPTIONS, modelId: "fast-model", config: FAST, sessionId: "s-chat" });
  await send({ adapter: models, apiType: "anthropic-messages", requestOptions: OPTIONS, modelId: "fast-model", config: FAST, sessionId: "s-anthropic" });
  const [chat, anthropic] = requests.map((request) => request.body);
  assert.equal(chat!.service_tier, "priority");
  assert.equal(chat!.verbosity, "low");
  assert.equal(chat!.reasoning_effort, "high");
  assert.deepEqual(imageDetails(chat!), ["high"]);
  // The model's option map writes both effort fields; Orvlet adds no reasoning summary here.
  assert.deepEqual(chat!.reasoning, { effort: "high" }, "no reasoning summary on Chat Completions");
  const chatReport = getLastModelRequest("s-chat")?.requestControls;
  assert.deepEqual(chatReport?.notSent.map((item) => item.message), ["Not sent: the Chat Completions API has no reasoning summary setting."]);
  assert.deepEqual(chatReport?.applied.find((item) => item.option === "imageDetail")?.path, "each image part's image_url.detail");
  assert.equal(anthropic!.service_tier, "auto");
  assert.ok(requests[1]!.url.endsWith("/messages"));
  const anthropicReport = getLastModelRequest("s-anthropic")?.requestControls;
  assert.deepEqual(anthropicReport?.notSent.map((item) => item.option), ["verbosity", "reasoningSummary", "imageDetail"]);
});

test("a task speed the model does not offer is not sent; one it offers is", { timeout: 20_000 }, async () => {
  clearLastModelRequests();
  const { transport, requests } = fakeTransport();
  const models = adapter(transport);
  const base = { adapter: models, apiType: "openai-responses" as const, requestOptions: { serviceTier: "default" as const }, modelId: "plain-model", config: PLAIN };
  await send({ ...base, sessionId: "s-tier-priority", tierOverride: "priority" });
  await send({ ...base, sessionId: "s-tier-default", tierOverride: "default" });
  assert.deepEqual(requests.map((request) => request.body.service_tier), [undefined, "default"]);
  assert.deepEqual(getLastModelRequest("s-tier-priority")?.requestControls?.notSent.map((item) => item.option), ["serviceTier"]);
  // A request without reasoning or images reports the settings it skipped.
  clearLastModelRequests();
  const { transport: plainTransport } = fakeTransport();
  const model = adapter(plainTransport).createModel({
    providerId: "provider-skip",
    modelId: "fast-model",
    providerConfig: provider("openai-responses", { reasoningSummary: "auto", imageDetail: "low" }),
    modelConfig: modelConfig({}) as never,
    options: { maxOutputTokens: 64, reasoningLevel: "high" },
  });
  await runWithModelInvocationContext({ metadata: { sessionId: "s-skip" } }, async () => {
    try {
      for await (const _event of model.streamText({ messages: [{ role: "user", content: "hello" }] } as never)) {
        // Drain.
      }
    } catch {
      // The fixture refuses the request after recording it.
    }
  });
  const skip = getLastModelRequest("s-skip")?.requestControls;
  assert.deepEqual(skip?.skipped.map((item) => [item.option, item.reason]), [["imageDetail", "The request has no image input."]]);
  assert.deepEqual(skip?.applied.map((item) => item.option), ["reasoningSummary"]);
});

const REFUSALS: ReadonlyArray<{
  readonly name: string;
  readonly apiType: ProviderApiType;
  readonly status: number;
  readonly body: unknown;
  readonly code: string;
  readonly includes: readonly string[];
  readonly config?: unknown;
  readonly baseUrl?: string;
}> = [
  {
    name: "a model the account cannot use",
    apiType: "openai-responses",
    status: 403,
    body: { error: { message: "Project `proj_synthetic` does not have access to model `gpt-sol-1`", type: "invalid_request_error", code: "model_not_found" } },
    code: "model_not_found",
    includes: ['This provider refused model "fast-model" for this account: Project `proj_synthetic` does not have access to model `gpt-sol-1`', "did not retry or switch models"],
  },
  {
    name: "a retired model with a recorded retirement",
    apiType: "openai-chat-completions",
    status: 404,
    body: { error: { message: "The model `fast-model` has been deprecated, learn more here: https://platform.example/docs/deprecations", type: "invalid_request_error", code: "model_not_found" } },
    code: "model_not_found",
    config: modelConfig({ lifecycle: [{ surface: "api", stage: "retired", date: "2025-06-06" }, { surface: "chatgpt", stage: "current" }] }),
    includes: ['This provider says model "fast-model" is no longer available', "Your settings record: Retired on the API since Jun 6, 2025.", "other providers and models on this Mac are unchanged"],
  },
  {
    name: "a premium speed the organization is not entitled to",
    apiType: "openai-responses",
    status: 400,
    body: { error: { message: "Priority processing is not available for your organization.", type: "invalid_request_error", param: "service_tier", code: "unsupported_value" } },
    code: "invalid_model_request",
    includes: ['This provider refused the speed Fast (service_tier "priority") for model "fast-model" on this account', "Orvlet did not retry with another speed"],
  },
  {
    name: "an answer length the model does not accept",
    apiType: "openai-responses",
    status: 400,
    body: { error: { message: "Unsupported value: 'low' is not supported with this model. Supported values are: 'medium'.", type: "invalid_request_error", param: "text.verbosity", code: "unsupported_value" } },
    code: "invalid_model_request",
    includes: ['This provider refused the answer length (text.verbosity "low") for model "fast-model"', "Set Answer length to Not accepted in this model's settings"],
  },
  {
    name: "an image detail the model does not accept",
    apiType: "openai-responses",
    status: 400,
    body: { error: { message: "Invalid value: 'high'. Supported values are: 'low' and 'auto'.", type: "invalid_request_error", param: "input[0].content[1].detail", code: "invalid_value" } },
    code: "invalid_model_request",
    includes: ['This provider refused the image detail (detail "high") for model "fast-model"'],
  },
  {
    name: "an Anthropic model the key cannot use",
    apiType: "anthropic-messages",
    status: 404,
    body: { type: "error", error: { type: "not_found_error", message: "model: fast-model" } },
    code: "model_not_found",
    includes: ['This provider refused model "fast-model" for this account: model: fast-model'],
  },
];

for (const scenario of REFUSALS) {
  test(`refusal: ${scenario.name} keeps its meaning and is sent once`, { timeout: 20_000 }, async () => {
    const { transport, requests } = fakeTransport(() => refusal(scenario.status, scenario.body));
    const result = await send({
      adapter: adapter(transport, 4),
      apiType: scenario.apiType,
      requestOptions: OPTIONS,
      modelId: "fast-model",
      config: scenario.config ?? FAST,
      sessionId: `s-${scenario.name}`,
    });
    assert.ok(result.error, "the request fails");
    for (const text of scenario.includes) assert.ok(result.error.message.includes(text), `${result.error.message}\n  should include: ${text}`);
    assert.equal(result.error.code, scenario.code);
    assert.equal(result.error.context?.retryable, false);
    // Never a model fallback reason (specs/provider-neutral-models.md "Model fallback").
    assert.equal(isModelFallbackEligibleFailure(result.error.context ?? {}), false);
    assert.equal(requests.length, 1, "never retried, never on another tier");
    assert.equal(requests[0]!.body.service_tier, scenario.apiType === "anthropic-messages" ? "auto" : "priority");
  });
}

test("local and key refusals keep their existing handling", { timeout: 20_000 }, async () => {
  const local = fakeTransport(() => refusal(404, { error: { message: "model 'fast-model' not found, try pulling it first", type: "not_found_error" } }));
  const localResult = await send({
    adapter: adapter(local.transport, 1),
    apiType: "openai-chat-completions",
    baseUrl: "http://127.0.0.1:11434/v1",
    modelId: "fast-model",
    config: FAST,
    sessionId: "s-local",
  });
  assert.ok(localResult.error);
  assert.ok(!localResult.error.message.includes("refused model"), localResult.error.message);
  assert.ok(!localResult.error.message.includes("no longer available"), localResult.error.message);
  const key = fakeTransport(() => refusal(401, { error: { message: "Incorrect API key provided", type: "invalid_request_error", code: "invalid_api_key" } }));
  const keyResult = await send({ adapter: adapter(key.transport, 1), apiType: "openai-responses", modelId: "fast-model", config: FAST, sessionId: "s-key" });
  assert.ok(keyResult.error);
  assert.ok(!keyResult.error.message.includes("refused model"), keyResult.error.message);
  // A local server refusing a sent setting is still named.
  assert.equal(
    classifyProviderRefusal(
      { status: 400, message: "Unknown parameter: 'verbosity'.", param: "verbosity" },
      { modelId: "qwen", apiType: "openai-chat-completions", surface: "local", requestBody: { verbosity: "low" } },
    )?.code,
    "orvlet_request_control_unsupported",
  );
  // A setting the request did not carry is not blamed.
  assert.equal(
    classifyProviderRefusal(
      { status: 400, message: "service_tier is invalid", param: "service_tier" },
      { modelId: "m", apiType: "openai-responses", surface: "api", requestBody: {} },
    ),
    undefined,
  );
  // Anthropic thinking and effort rejections keep their own handling.
  assert.equal(
    classifyProviderRefusal(
      { status: 400, message: "reasoning_effort is not supported", type: "invalid_request_error" },
      { modelId: "claude-x", apiType: "anthropic-messages", surface: "api", requestBody: { reasoning_effort: "high" } },
    ),
    undefined,
  );
});
