import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const root = new URL("../", import.meta.url);
const source = (path: string) => readFile(new URL(path, root), "utf8");

/**
 * The Apple Foundation Models bridge is optional infrastructure: when it is missing the provider
 * must simply be unavailable. These checks pin the contract between the Swift helper, the port the
 * desktop supervises, and the builtin provider template so the three cannot drift apart.
 */
test("Apple Foundation Models bridge matches the supervised port and provider template", async () => {
  const bridge = await source("packages/desktop/native/foundation-models/main.swift");
  // Framework surface the bridge actually implements.
  for (const symbol of [
    "SystemLanguageModel.default",
    "LanguageModelSession(",
    "streamResponse(",
    "GenerationSchema(root:",
    "DynamicGenerationSchema(",
    "Tool",
    "ConvertibleFromGeneratedContent",
  ]) {
    assert.ok(bridge.includes(symbol), symbol);
  }
  // The on-device model must never be described as an account or hosted service.
  assert.equal(/z\.ai|bigmodel|apiKey\s*=\s*"/i.test(bridge), false);

  // The well-known port the supervisor prefers and requests are resolved against
  // (specs/foundation-models-supervision.md, "Port and endpoint").
  const endpoint = await source("packages/shared/src/foundation-models-endpoint.ts");
  const portMatch = /FOUNDATION_MODELS_DEFAULT_PORT = (\d+)/.exec(endpoint);
  assert.ok(portMatch, "well-known port constant");
  const port = portMatch![1];
  const supervision = await source("packages/desktop/src/main/foundationModelsBridgePlan.ts");
  assert.ok(supervision.includes("FOUNDATION_MODELS_DEFAULT_PORT"), "the supervisor prefers the well-known port");

  const catalog = JSON.parse(await source("config/provider/orvlet-builtin.json"));
  const templates: Array<{ templateId?: string; config?: { api?: { baseUrl?: string }; builtinModelIds?: string[] } }> =
    catalog.config.providerConfigRules.templateRules;
  const apple = templates.find((template) => template.templateId === "apple-foundation-models");
  assert.ok(apple, "apple-foundation-models template");
  assert.equal(apple!.config?.api?.baseUrl, `http://127.0.0.1:${port}/v1`);
  assert.deepEqual(apple!.config?.builtinModelIds, [
    "apple-foundation-model",
    "apple-foundation-model-content-tagging",
    "apple-private-cloud-compute",
  ]);
  const appleRules = catalog.config.modelConfigRules.modelRules.filter((rule: { modelMatch?: string }) =>
    rule.modelMatch?.includes("apple"),
  );
  const onDeviceRule = appleRules.find((rule: { modelMatch: string }) =>
    rule.modelMatch.includes("apple-foundation-model(?"),
  );
  assert.equal(onDeviceRule?.config?.properties?.contextWindow, 8192);
  assert.equal(onDeviceRule?.config?.properties?.inputFormat?.supportsImage, true);
  assert.equal(onDeviceRule?.config?.properties?.supportsToolCall, true);
  const cloudRule = appleRules.find((rule: { modelMatch: string }) =>
    rule.modelMatch.includes("apple-private-cloud-compute"),
  );
  // The cloud model's window is not published, so no figure is invented for it, and it stays off
  // until a person enables it.
  assert.equal(cloudRule?.config?.properties?.contextWindow, undefined);
  assert.equal(cloudRule?.config?.enabled, false);

  const builder = await source("packages/desktop/electron-builder.config.js");
  assert.match(builder, /resources\/foundation-models/);

  const buildScript = await source("packages/desktop/scripts/build-foundation-models-bridge.mjs");
  assert.match(buildScript, /apple-macos27\.0/);
  assert.match(buildScript, /FoundationModels/);
});

/**
 * Tool support is what makes this provider usable by the agent: the bridge must hand tool calls back
 * to Orvlet instead of executing them itself, so approvals stay in the host.
 */
test("bridge returns tool calls to the client instead of executing them", async () => {
  const bridge = await source("packages/desktop/native/foundation-models/main.swift");
  assert.match(bridge, /finish_reason": "tool_calls"/);
  assert.match(bridge, /throw ToolCallCaptured\(\)/);
  // No filesystem or process execution may happen inside the tool call path.
  assert.equal(/Process\(\)|FileManager\.default\.createFile|NSWorkspace/.test(bridge), false);
});

/**
 * The framework exposes more than a single on-device model. The bridge must report every model and
 * capability it can actually reach, and translate the framework's own request shapes rather than a
 * subset of them.
 */
test("bridge exposes the framework's full model and capability surface", async () => {
  const bridge = await source("packages/desktop/native/foundation-models/main.swift");
  assert.match(bridge, /apple-foundation-model-content-tagging/);
  assert.match(bridge, /apple-private-cloud-compute/);
  assert.match(bridge, /PrivateCloudComputeLanguageModel\(\)/);
  assert.match(bridge, /SystemLanguageModel\(useCase: \.contentTagging/);
  assert.match(bridge, /capabilities\.contains\(\.vision\)/);
  assert.match(bridge, /capabilities\.contains\(\.toolCalling\)/);
  // Images arrive as OpenAI content parts and become prompt attachments.
  assert.match(bridge, /case imageURL\(String\)/);
  assert.match(bridge, /Attachment\(imageURL: file\)/);
  // Token accounting comes from the framework.
  assert.match(bridge, /session\.usage\.input/);
  assert.match(bridge, /cachedTokenCount/);
});

/**
 * Private Cloud Compute's window comes from the framework's own `contextSize` (never a catalog
 * guess), read only while listing models and only when the model is available, with a bounded wait.
 * Its quota is reported as plain facts, not the framework's debug description.
 */
test("bridge reports Private Cloud Compute's framework window and a structured quota", async () => {
  const bridge = await source("packages/desktop/native/foundation-models/main.swift");
  assert.match(bridge, /try\? await model\.contextSize/);
  assert.match(bridge, /guard model\.isAvailable else \{ return nil \}/);
  assert.match(bridge, /Task\.sleep\(nanoseconds: 2_000_000_000\)/);
  assert.match(bridge, /case \("GET", "\/v1\/models"\):\s*let payload: \[String: Any\] = await modelListPayload\(\)/);
  assert.equal(/String\(describing: model\.quotaUsage\)/.test(bridge), false);
  assert.match(bridge, /payload\["quota"\] = quotaPayload\(model\.quotaUsage\)/);
  for (const status of ["below_limit", "approaching_limit", "limit_reached"]) {
    assert.ok(bridge.includes(`"${status}"`), status);
  }
});

/**
 * A window overflow must name both numbers, and the bridge must fit an oversized request by reducing
 * tool schemas while leaving the conversation untouched.
 */
test("bridge reports window overflows precisely and fits oversized tool sets", async () => {
  const bridge = await source("packages/desktop/native/foundation-models/main.swift");
  assert.match(bridge, /case \.contextSizeExceeded\(let payload\)/);
  assert.match(bridge, /payload\.tokenCount/);
  assert.match(bridge, /payload\.contextSize/);
  assert.match(bridge, /func toolFitAttempts/);
  assert.match(bridge, /isWindowOverflow\(error\)/);
  assert.match(bridge, /ORVLET_FM_TOOL_FITTING/);
  // Fitting removes tool schemas only: prompts and transcript entries are never rewritten.
  const fitBlock = bridge.slice(bridge.indexOf("func toolFitAttempts"), bridge.indexOf("extension BridgeError"));
  assert.match(fitBlock, /tools\.prefix\(keep\)/);
  assert.equal(/transcript|prompt/i.test(fitBlock), false);
});

/**
 * Clients pointed at a local endpoint often send a model name of their own choosing. The bridge must
 * serve such a request rather than reject it, and must report the model that actually answered.
 */
test("an unrecognised model name serves the default model and is reported truthfully", async () => {
  const bridge = await source("packages/desktop/native/foundation-models/main.swift");
  assert.match(bridge, /bridgeModels\.first\(where: \{ \$0\.id == requested \}\) \?\? bridgeModels\[0\]/);
  assert.match(bridge, /answeredModelId: String/);
  assert.match(bridge, /"model": answeredModelId/);
});

/**
 * Tool state is per request, and tool schemas must never use constraints the model rejects, or one
 * turn leaks into the next and ordinary replies come back as tool calls.
 */
test("tool state is per request and tool schemas avoid rejected constraints", async () => {
  const bridge = await source("packages/desktop/native/foundation-models/main.swift");
  assert.match(bridge, /let requestToolRecorder = ToolCallRecorder\(\)/);
  assert.match(bridge, /requestToolRecorder\.reset\(\)\n\n    let transcript/);
  assert.match(bridge, /Pattern guides are never used for tools/);
  assert.match(bridge, /allowPatterns: false, lenient: true/);
  // A tool that takes no arguments is legal, so translation degrades instead of failing the request.
  assert.match(bridge, /guard lenient \|\| object\["additionalProperties"\]\?\.asBool != false/);
});

test("bridge listens only on the requested loopback address, not on every interface", async () => {
  const bridge = await source("packages/desktop/native/foundation-models/main.swift");
  // `NWListener(using: .tcp, on: port)` binds every interface and ignores --host.
  assert.equal(/NWListener\(using:\s*\.tcp,\s*on:/.test(bridge), false);
  assert.match(bridge, /requiredLocalEndpoint\s*=\s*NWEndpoint\.hostPort\(host:\s*NWEndpoint\.Host\(bindHost\)/);
  assert.match(bridge, /var host = "127\.0\.0\.1"/);
});

test("a rate limit is HTTP 429 with Retry-After; a guardrail refusal stays 400", async () => {
  const bridge = await source("packages/desktop/native/foundation-models/main.swift");
  // Only a 429 (or the rate_limited code in a stream) lets the client treat it as a rate limit and
  // switch to a fallback model (specs/provider-neutral-models.md "Model fallback").
  assert.match(bridge, /mapped\.code == "rate_limited" \? 429 : 400/);
  assert.match(bridge, /mapped\.code == "rate_limited", let retryAfter[\s\S]{0,120}"Retry-After"/);
  assert.match(bridge, /code: "guardrail_violation"/);
});
