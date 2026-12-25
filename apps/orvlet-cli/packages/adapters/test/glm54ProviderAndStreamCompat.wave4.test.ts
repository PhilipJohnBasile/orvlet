import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, test } from "node:test";
import {
  ModelErrorCode,
  ModelFailureReason,
  createModelId,
  createModelProviderId,
} from "@orvlet/contracts";
import { compileModelOptionMaps } from "@orvlet/model-option-map";
import {
  ApiKeyAccessConfig,
  ProviderApiConfig,
  ProviderConfig,
  createRegistryProviderConfig,
  parseOrvletBuiltinModelConfigRules,
  parseOrvletBuiltinProviderConfigRules,
} from "@orvlet/provider";
import { createAnthropicStreamCompatFetch } from "../src/model/anthropic-stream-compat.js";
import { classifyModelFailure } from "../src/model/failure-classifier.js";
import {
  getProviderBusinessCodeMapping,
  isRetryableProviderBusinessNetworkFailure,
} from "../src/model/failure-provider-business-codes.js";
import {
  ProviderBusinessError,
  isProviderCodeShaped,
  readProviderBusinessFailureFromBody,
} from "../src/model/model-execution.js";
import { createModelOptionMapFetch } from "../src/model/model-option-map-fetch.js";
import {
  PROVIDER_BUILTIN_TOOL_SERVER_NAME,
  ProviderBuiltinToolStreamRewriter,
  rewriteProviderBuiltinToolContent,
} from "../src/model/provider-builtin-tool-compat/contract.js";
import {
  BRACKETED_BUSINESS_CODE_PATTERN,
  detectProviderBusinessFinishError,
} from "../src/model/provider-finish-business-error.js";
import { toModelStreamEvent } from "../src/model/runner-normalization.js";
import { AiSdkModelAdapter } from "../src/model/runner.js";

const BUILTIN_CATALOG = JSON.parse(
  await readFile(new URL("../../../../../config/provider/orvlet-builtin.json", import.meta.url), "utf8"),
);
const BUILTIN_MODEL_RULES = parseOrvletBuiltinModelConfigRules(
  BUILTIN_CATALOG.config.modelConfigRules,
);
const BUILTIN_PROVIDER_RULES = parseOrvletBuiltinProviderConfigRules(
  BUILTIN_CATALOG.config.providerConfigRules,
);

type ResolvedModelJson = {
  properties: {
    contextWindow?: number;
    supportsJsonSchemaOutput?: boolean;
    preservedThinking?: boolean;
    inputFormat?: {
      supportsImage?: boolean;
      supportsVideo?: boolean;
      supportsPdf?: boolean;
    };
  };
  optionSpecs: {
    reasoningLevel: { values: string[]; map: string };
    maxOutputTokens: { max: number; map: string };
  };
};

function resolveBuiltinModel(modelId: string, apiType: string, baseUrl = "https://api.example.invalid/v1") {
  return BUILTIN_MODEL_RULES.resolve({
    providerId: "byok-glm",
    modelId,
    apiType,
    baseUrl,
  }).toJSON() as unknown as ResolvedModelJson;
}

function applyReasoningMap(mapSource: string, reasoningLevel: string): Record<string, unknown> {
  const compiled = compileModelOptionMaps({
    reasoningLevel: { map: mapSource },
    maxOutputTokens: { map: "{}" },
  });
  return JSON.parse(
    JSON.stringify(compiled.apply({}, { reasoningLevel, maxOutputTokens: 1024 })),
  ) as Record<string, unknown>;
}

function sseFrame(payload: Record<string, unknown>, separator = "\n\n"): string {
  const type = typeof payload.type === "string" ? payload.type : "message";
  return `event: ${type}\ndata: ${JSON.stringify(payload)}${separator}`;
}

async function readStreamPayloads(response: Response): Promise<Array<Record<string, unknown>>> {
  const raw = await response.text();
  const payloads: Array<Record<string, unknown>> = [];
  for (const frame of raw.split(/\r\n\r\n|\n\n|\r\r/)) {
    const dataLine = frame
      .split(/\r\n|\n|\r/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice("data:".length).replace(/^ /, ""))
      .join("\n");
    if (!dataLine || dataLine === "[DONE]") continue;
    payloads.push(JSON.parse(dataLine) as Record<string, unknown>);
  }
  return payloads;
}

function makeBusinessError(options: {
  providerCode?: string | number;
  providerMessage?: string;
  statusCode?: number;
  responseStatus?: number;
}): ProviderBusinessError {
  return new ProviderBusinessError({
    providerId: "byok-bigmodel",
    providerKind: "openai-compatible",
    providerCode: options.providerCode,
    providerMessage: options.providerMessage ?? "Provider returned an error.",
    statusCode: options.statusCode,
    responseStatus: options.responseStatus,
  });
}

describe("Wave 4A-1: BYOK GLM-5.x / GLM-5.4 builtin rules and opt-in clear_thinking", () => {
  test("builtin catalog stays strictly BYOK with zero product accounts or bundled GLM model lists", () => {
    assert.deepEqual(BUILTIN_CATALOG.config.providerConfigRules.providerRules, []);
    const serialized = JSON.stringify(BUILTIN_CATALOG.config.providerConfigRules);
    assert.equal(/zhipu-account|coding-plan|quota-sync/i.test(serialized), false);
    for (const templateId of ["zai", "bigmodel"]) {
      const template = BUILTIN_PROVIDER_RULES.providerTemplates.get(templateId);
      assert.ok(template, `${templateId} template exists`);
      const json = template.config.toJSON();
      assert.equal(json.access?.type, "api-key");
      assert.deepEqual(json.builtinModelIds, []);
    }
  });

  test("resolves capabilities and reasoning options for glm-5, glm-5v-turbo, glm-5.2, glm-5.3, glm-5.3-flash, and glm-5.4", () => {
    const glm5 = resolveBuiltinModel("glm-5", "openai-chat-completions");
    assert.equal(glm5.properties.contextWindow, 200_000);
    assert.equal(glm5.optionSpecs.maxOutputTokens.max, 64_000);
    assert.equal(glm5.properties.inputFormat?.supportsImage, false);
    assert.equal(glm5.properties.inputFormat?.supportsVideo, false);
    assert.deepEqual(glm5.optionSpecs.reasoningLevel.values, ["disabled", "enabled"]);
    assert.equal(glm5.properties.preservedThinking, undefined);

    const glm5v = resolveBuiltinModel("glm-5v-turbo", "openai-chat-completions");
    assert.equal(glm5v.properties.contextWindow, 200_000);
    assert.equal(glm5v.optionSpecs.maxOutputTokens.max, 131_072);
    assert.equal(glm5v.properties.inputFormat?.supportsImage, true);
    assert.equal(glm5v.properties.inputFormat?.supportsVideo, true);
    assert.deepEqual(glm5v.optionSpecs.reasoningLevel.values, ["disabled", "enabled"]);

    const glm52 = resolveBuiltinModel("glm-5.2", "openai-chat-completions");
    assert.equal(glm52.properties.contextWindow, 1_000_000);
    assert.equal(glm52.optionSpecs.maxOutputTokens.max, 128_000);
    assert.deepEqual(glm52.optionSpecs.reasoningLevel.values, ["disabled", "high", "max"]);

    const glm53 = resolveBuiltinModel("glm-5.3", "openai-chat-completions");
    assert.equal(glm53.properties.contextWindow, 1_000_000);
    assert.equal(glm53.optionSpecs.maxOutputTokens.max, 128_000);
    assert.equal(glm53.properties.inputFormat?.supportsImage, false);
    assert.equal(glm53.properties.inputFormat?.supportsVideo, false);
    assert.deepEqual(glm53.optionSpecs.reasoningLevel.values, ["low", "high", "max"]);

    const glm53Flash = resolveBuiltinModel("glm-5.3-flash", "openai-chat-completions");
    assert.equal(glm53Flash.properties.contextWindow, 1_000_000);
    assert.equal(glm53Flash.optionSpecs.maxOutputTokens.max, 128_000);
    assert.equal(glm53Flash.properties.inputFormat?.supportsImage, true);
    assert.equal(glm53Flash.properties.inputFormat?.supportsVideo, true);
    assert.equal(glm53Flash.properties.inputFormat?.supportsPdf, true);
    assert.deepEqual(glm53Flash.optionSpecs.reasoningLevel.values, ["low", "high", "max"]);

    const glm54 = resolveBuiltinModel("z-ai/glm-5.4-20260401", "openai-chat-completions");
    assert.equal(glm54.properties.contextWindow, 1_000_000);
    assert.equal(glm54.optionSpecs.maxOutputTokens.max, 128_000);
    assert.equal(glm54.properties.inputFormat?.supportsImage, true);
    assert.equal(glm54.properties.inputFormat?.supportsVideo, false);
    assert.equal(glm54.properties.inputFormat?.supportsPdf, true);
    assert.equal(glm54.properties.supportsJsonSchemaOutput, true);
    assert.deepEqual(glm54.optionSpecs.reasoningLevel.values, ["low", "high", "max"]);
    assert.equal(glm54.properties.preservedThinking, undefined);
  });

  test("maps Anthropic Messages and OpenAI Chat Completions reasoning options with clear_thinking strictly opt-in", () => {
    // Anthropic Messages mappings
    const glm5Anthropic = resolveBuiltinModel("glm-5", "anthropic-messages");
    assert.deepEqual(applyReasoningMap(glm5Anthropic.optionSpecs.reasoningLevel.map, "enabled"), {
      thinking: { type: "enabled" },
    });
    assert.deepEqual(applyReasoningMap(glm5Anthropic.optionSpecs.reasoningLevel.map, "disabled"), {
      thinking: { type: "disabled" },
    });
    assert.deepEqual(applyReasoningMap(glm5Anthropic.optionSpecs.reasoningLevel.map, "default"), {});

    const glm52Anthropic = resolveBuiltinModel("glm-5.2", "anthropic-messages");
    assert.deepEqual(applyReasoningMap(glm52Anthropic.optionSpecs.reasoningLevel.map, "disabled"), {
      thinking: { type: "disabled" },
    });
    assert.deepEqual(applyReasoningMap(glm52Anthropic.optionSpecs.reasoningLevel.map, "high"), {
      thinking: { type: "enabled" },
      output_config: { effort: "high" },
    });

    for (const modelId of ["glm-5.3", "glm-5.4"]) {
      const resolved = resolveBuiltinModel(modelId, "anthropic-messages");
      assert.deepEqual(applyReasoningMap(resolved.optionSpecs.reasoningLevel.map, "max"), {
        thinking: { type: "enabled" },
        output_config: { effort: "max" },
      });
      assert.deepEqual(applyReasoningMap(resolved.optionSpecs.reasoningLevel.map, "default"), {});
    }

    // OpenAI Chat Completions mappings: default omits clear_thinking
    const glm54Chat = resolveBuiltinModel("glm-5.4", "openai-chat-completions");
    assert.deepEqual(applyReasoningMap(glm54Chat.optionSpecs.reasoningLevel.map, "high"), {
      thinking: { type: "enabled" },
      enable_thinking: true,
      reasoning_effort: "high",
      reasoning: { effort: "high" },
    });
    assert.deepEqual(applyReasoningMap(glm54Chat.optionSpecs.reasoningLevel.map, "disabled"), {
      thinking: { type: "disabled" },
      enable_thinking: false,
      reasoning_effort: "none",
      reasoning: { effort: "none" },
    });
    assert.deepEqual(applyReasoningMap(glm54Chat.optionSpecs.reasoningLevel.map, "default"), {});

    // Explicit preserved option values opt into thinking.clear_thinking: false
    assert.deepEqual(applyReasoningMap(glm54Chat.optionSpecs.reasoningLevel.map, "high-preserved"), {
      thinking: { type: "enabled", clear_thinking: false },
      enable_thinking: true,
      reasoning_effort: "high",
      reasoning: { effort: "high" },
    });
    assert.deepEqual(applyReasoningMap(glm54Chat.optionSpecs.reasoningLevel.map, "low-preserved"), {
      thinking: { type: "enabled", clear_thinking: false },
      enable_thinking: true,
      reasoning_effort: "low",
      reasoning: { effort: "low" },
    });
  });

  test("properties.preservedThinking emits clear_thinking: false only on OpenAI-compatible enabled thinking", async () => {
    const glm54Chat = resolveBuiltinModel("glm-5.4", "openai-chat-completions");
    const maps = compileModelOptionMaps({
      reasoningLevel: { map: glm54Chat.optionSpecs.reasoningLevel.map },
      maxOutputTokens: { map: '{"max_completion_tokens": maxOutputTokens}' },
    });

    const captureBody = async (options: {
      reasoningLevel: string;
      preservedThinking?: boolean;
    }): Promise<Record<string, unknown>> => {
      let seenBody: Record<string, unknown> = {};
      const wrapped = createModelOptionMapFetch({
        fetch: (async (_req, init) => {
          seenBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          return new Response("{}", { status: 200 });
        }) as typeof globalThis.fetch,
        maps,
        values: { reasoningLevel: options.reasoningLevel, maxOutputTokens: 4096 },
        preservedThinking: options.preservedThinking,
      });
      await wrapped("https://api.example.invalid/v1/chat/completions", {
        method: "POST",
        body: JSON.stringify({ model: "glm-5.4", messages: [] }),
      });
      return seenBody;
    };

    const defaultOff = await captureBody({ reasoningLevel: "high" });
    assert.deepEqual(defaultOff.thinking, { type: "enabled" });

    const optInEnabled = await captureBody({ reasoningLevel: "high", preservedThinking: true });
    assert.deepEqual(optInEnabled.thinking, { type: "enabled", clear_thinking: false });

    const optInDisabled = await captureBody({ reasoningLevel: "disabled", preservedThinking: true });
    assert.deepEqual(optInDisabled.thinking, { type: "disabled" });

    // End-to-end wire check through AiSdkModelAdapter: Anthropic must never get clear_thinking
    const capturedAnthropic: Array<Record<string, unknown>> = [];
    const anthropicProviderCfg = createRegistryProviderConfig(
      new ProviderConfig({
        group: "standard-personal",
        access: new ApiKeyAccessConfig({ apiKey: "synthetic-glm-key" }),
        api: new ProviderApiConfig({
          type: "anthropic-messages",
          baseUrl: "https://api.example.invalid/anthropic",
        }),
      }),
    );
    assert.equal(anthropicProviderCfg.ok, true);
    if (!anthropicProviderCfg.ok) throw new Error("unreachable");
    const adapter = new AiSdkModelAdapter({
      env: {},
      retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, jitter: false },
      transport: (async (_input: string | URL | Request, init?: RequestInit) => {
        capturedAnthropic.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return new Response(
          JSON.stringify({
            id: "msg_1",
            type: "message",
            role: "assistant",
            model: "glm-5.4",
            content: [{ type: "text", text: "ok" }],
            stop_reason: "end_turn",
            usage: { input_tokens: 10, output_tokens: 2 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof globalThis.fetch,
    });
    const glm54Anthropic = resolveBuiltinModel("glm-5.4", "anthropic-messages");
    const model = adapter.createModel({
      providerId: createModelProviderId("byok-glm-anthropic"),
      modelId: createModelId("glm-5.4"),
      providerConfig: anthropicProviderCfg.config,
      modelConfig: {
        enabled: true,
        properties: {
          contextWindow: 1_000_000,
          requiresMfjsToolSchema: false,
          preservedThinking: true,
          inputFormat: {
            supportsText: true,
            supportsImage: true,
            supportsAudio: false,
            supportsVideo: false,
            supportsPdf: true,
          },
          outputFormat: { supportsText: true },
          supportsToolCall: true,
          supportsJsonSchemaOutput: true,
          supportsNativeWebSearch: false,
          supportsMidConversationSystem: false,
        },
        optionSpecs: glm54Anthropic.optionSpecs,
      } as never,
      options: { maxOutputTokens: 256, reasoningLevel: "high" },
    });
    await model.generateText({ messages: [{ role: "user", content: "hi" }] });
    assert.equal(capturedAnthropic.length, 1);
    assert.deepEqual(capturedAnthropic[0]!.thinking, { type: "enabled" });
    assert.deepEqual(capturedAnthropic[0]!.output_config, { effort: "high" });
  });
});

describe("Wave 4A-1: Anthropic provider built-in tool stream & JSON compatibility", () => {
  test("rewrites legacy unknown server_tool_use + paired bare tool_result and strips confirmed duplicate markdown", async () => {
    const sseBody = [
      sseFrame({ type: "message_start", message: { id: "msg_legacy" } }),
      // Confirmed call header -> stripped when followed by server_tool_use
      sseFrame({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
      sseFrame({
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "**🌐 Calling analyze_image**" },
      }),
      sseFrame({ type: "content_block_stop", index: 0 }),
      // Unknown server_tool_use -> rewritten to mcp_tool_use with server_name: "orvlet-provider-builtin"
      sseFrame({
        type: "content_block_start",
        index: 1,
        content_block: { type: "server_tool_use", id: "srv_1", name: "analyze_image", input: { url: "img.png" } },
      }),
      sseFrame({ type: "content_block_stop", index: 1 }),
      // Legacy result copy -> stripped when followed by matching bare tool_result
      sseFrame({ type: "content_block_start", index: 2, content_block: { type: "text", text: "" } }),
      sseFrame({
        type: "content_block_delta",
        index: 2,
        delta: { type: "text_delta", text: "**Output:** Order Console screenshot" },
      }),
      sseFrame({ type: "content_block_stop", index: 2 }),
      // Paired bare tool_result -> rewritten to mcp_tool_result
      sseFrame({
        type: "content_block_start",
        index: 3,
        content_block: {
          type: "tool_result",
          tool_use_id: "srv_1",
          content: "Order Console",
          is_error: false,
        },
      }),
      sseFrame({ type: "content_block_stop", index: 3 }),
      // Unpaired bare tool_result -> dropped by outer anthropic-stream-compat
      sseFrame({
        type: "content_block_start",
        index: 4,
        content_block: { type: "tool_result", tool_use_id: "orphan_bare", content: "ignored" },
      }),
      sseFrame({ type: "content_block_stop", index: 4 }),
      // Final visible answer
      sseFrame({ type: "content_block_start", index: 5, content_block: { type: "text", text: "" } }),
      sseFrame({
        type: "content_block_delta",
        index: 5,
        delta: { type: "text_delta", text: "The screenshot shows the Order Console." },
      }),
      sseFrame({ type: "content_block_stop", index: 5 }),
      sseFrame({ type: "message_stop" }),
    ].join("");

    const compatFetch = createAnthropicStreamCompatFetch(async () => {
      return new Response(sseBody, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    });

    const response = await compatFetch("https://api.example.invalid/v1/messages", { method: "POST" });
    const events = await readStreamPayloads(response);

    const starts = events
      .filter((e) => e.type === "content_block_start")
      .map((e) => e.content_block as Record<string, unknown>);
    assert.deepEqual(
      starts.map((b) => b.type),
      ["mcp_tool_use", "mcp_tool_result", "text"],
    );
    assert.equal(starts[0]!.server_name, PROVIDER_BUILTIN_TOOL_SERVER_NAME);
    assert.equal(PROVIDER_BUILTIN_TOOL_SERVER_NAME, "orvlet-provider-builtin");
    assert.equal(starts[0]!.name, "analyze_image");
    assert.deepEqual(starts[1]!.content, [{ type: "text", text: "Order Console" }]);

    const emittedText = events
      .filter((e) => e.type === "content_block_delta")
      .map((e) => (e.delta as Record<string, unknown>).text)
      .join("");
    assert.equal(emittedText, "The screenshot shows the Order Console.");
  });

  test("handles native mcp_tool_use/mcp_tool_result, patches missing server_name, drops unpaired results, and confirms summary tags", async () => {
    const sseBody = [
      sseFrame({ type: "message_start", message: { id: "msg_native" } }),
      // SDK-known server_tool_use passes through untouched
      sseFrame({
        type: "content_block_start",
        index: 0,
        content_block: { type: "server_tool_use", id: "ws_1", name: "web_search", input: { query: "orvlet" } },
      }),
      sseFrame({ type: "content_block_stop", index: 0 }),
      // Native mcp_tool_use without server_name -> patched
      sseFrame({
        type: "content_block_start",
        index: 1,
        content_block: { type: "mcp_tool_use", id: "mcp_1", name: "webReader", input: { url: "https://example.invalid" } },
      }),
      sseFrame({ type: "content_block_stop", index: 1 }),
      // Paired mcp_tool_result passes through
      sseFrame({
        type: "content_block_start",
        index: 2,
        content_block: { type: "mcp_tool_result", tool_use_id: "mcp_1", content: [{ type: "text", text: "Page body" }] },
      }),
      sseFrame({ type: "content_block_stop", index: 2 }),
      // Confirmed new-format summary -> stripped
      sseFrame({ type: "content_block_start", index: 3, content_block: { type: "text", text: "" } }),
      sseFrame({
        type: "content_block_delta",
        index: 3,
        delta: { type: "text_delta", text: "**Output:**\n**webReader_result_summary:** Page body" },
      }),
      sseFrame({ type: "content_block_stop", index: 3 }),
      // Unpaired mcp_tool_result -> dropped across start, delta, stop
      sseFrame({
        type: "content_block_start",
        index: 4,
        content_block: { type: "mcp_tool_result", tool_use_id: "missing_call", content: [] },
      }),
      sseFrame({ type: "content_block_delta", index: 4, delta: { type: "text_delta", text: "dropped" } }),
      sseFrame({ type: "content_block_stop", index: 4 }),
      // Ordinary model text starting with **Output:** (NOT immediately after mcp_tool_result with matching summary tag) -> preserved!
      sseFrame({ type: "content_block_start", index: 5, content_block: { type: "text", text: "" } }),
      sseFrame({
        type: "content_block_delta",
        index: 5,
        delta: { type: "text_delta", text: "**Output:** Here is the real answer." },
      }),
      sseFrame({ type: "content_block_stop", index: 5 }),
      sseFrame({ type: "message_stop" }),
    ].join("");

    const compatFetch = createAnthropicStreamCompatFetch(async () => {
      return new Response(sseBody, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    });

    const response = await compatFetch("https://api.example.invalid/v1/messages", { method: "POST" });
    const events = await readStreamPayloads(response);
    const starts = events
      .filter((e) => e.type === "content_block_start")
      .map((e) => e.content_block as Record<string, unknown>);

    assert.deepEqual(
      starts.map((b) => [b.type, b.name ?? b.tool_use_id ?? ""]),
      [
        ["server_tool_use", "web_search"],
        ["mcp_tool_use", "webReader"],
        ["mcp_tool_result", "mcp_1"],
        ["text", ""],
      ],
    );
    assert.equal(starts[1]!.server_name, "orvlet-provider-builtin");
    const emittedText = events
      .filter((e) => e.type === "content_block_delta")
      .map((e) => (e.delta as Record<string, unknown>).text)
      .join("");
    assert.equal(emittedText, "**Output:** Here is the real answer.");
  });

  test("flushes unconfirmed buffered call headers intact on non-matching blocks and at stream end", () => {
    const rewriter = new ProviderBuiltinToolStreamRewriter();
    const start = { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } };
    const delta = { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "**🌐 Globe emoji in prose" } };
    const stop = { type: "content_block_stop", index: 0 };

    assert.deepEqual(rewriter.push({ frame: sseFrame(start, ""), separator: "\n\n" }, start), []);
    assert.deepEqual(rewriter.push({ frame: sseFrame(delta, ""), separator: "\n\n" }, delta), []);
    assert.deepEqual(rewriter.push({ frame: sseFrame(stop, ""), separator: "\n\n" }, stop), []);

    // Stream ends without a following tool call -> finish() flushes all 3 frames intact
    const flushed = rewriter.finish();
    assert.equal(flushed.length, 3);
  });

  test("normalizes non-streaming JSON responses identically to streaming (legacy, native, unpaired, unsigned thinking)", async () => {
    const rewritten = rewriteProviderBuiltinToolContent([
      { type: "text", text: "**🌐 Calling analyze_image**" },
      { type: "server_tool_use", id: "s1", name: "analyze_image", input: { path: "x.png" } },
      { type: "text", text: "**Legacy duplicate copy**" },
      { type: "tool_result", tool_use_id: "s1", content: "Chart data" },
      { type: "text", text: "**🌐 Calling webReader**" },
      { type: "mcp_tool_use", id: "m1", name: "webReader", input: { url: "https://example.invalid" } },
      { type: "mcp_tool_result", tool_use_id: "m1", content: [{ type: "text", text: "Docs" }] },
      { type: "text", text: "**Output:**\n**webReader_result_summary:** Docs" },
      { type: "mcp_tool_result", tool_use_id: "unpaired_id", content: [] },
      { type: "text", text: "Final JSON answer" },
    ]);
    assert.equal(rewritten.changed, true);
    assert.deepEqual(rewritten.content, [
      {
        type: "mcp_tool_use",
        id: "s1",
        name: "analyze_image",
        input: { path: "x.png" },
        server_name: "orvlet-provider-builtin",
      },
      {
        type: "mcp_tool_result",
        tool_use_id: "s1",
        is_error: false,
        content: [{ type: "text", text: "Chart data" }],
      },
      {
        type: "mcp_tool_use",
        id: "m1",
        name: "webReader",
        input: { url: "https://example.invalid" },
        server_name: "orvlet-provider-builtin",
      },
      {
        type: "mcp_tool_result",
        tool_use_id: "m1",
        content: [{ type: "text", text: "Docs" }],
      },
      { type: "text", text: "Final JSON answer" },
    ]);

    // Also verify JSON path through createAnthropicStreamCompatFetch strips unsigned thinking blocks too
    const compatFetch = createAnthropicStreamCompatFetch(async () => {
      return new Response(
        JSON.stringify({
          id: "msg_json",
          type: "message",
          role: "assistant",
          content: [
            { type: "thinking", thinking: "unsigned" },
            { type: "server_tool_use", id: "s2", name: "analyze_image", input: {} },
            { type: "tool_result", tool_use_id: "s2", content: "ok" },
            { type: "text", text: "done" },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    const res = await compatFetch("https://api.example.invalid/v1/messages", { method: "POST" });
    const body = (await res.json()) as { content: Array<Record<string, unknown>> };
    assert.deepEqual(
      body.content.map((b) => b.type),
      ["mcp_tool_use", "mcp_tool_result", "text"],
    );
  });

  test("toModelStreamEvent forwards providerExecuted tool-result and tool-error as provider_tool_result", () => {
    const okEvent = toModelStreamEvent({
      type: "tool-result",
      toolCallId: "srv_1",
      toolName: "analyze_image",
      output: [{ type: "text", text: "Order Console" }],
      providerExecuted: true,
    } as never);
    assert.deepEqual(okEvent, {
      type: "provider_tool_result",
      toolCallId: "srv_1",
      toolName: "analyze_image",
      output: [{ type: "text", text: "Order Console" }],
      isError: false,
    });

    const errEvent = toModelStreamEvent({
      type: "tool-error",
      toolCallId: "srv_2",
      toolName: "webReader",
      error: "Upstream timeout",
      providerExecuted: true,
    } as never);
    assert.deepEqual(errEvent, {
      type: "provider_tool_result",
      toolCallId: "srv_2",
      toolName: "webReader",
      output: "Upstream timeout",
      isError: true,
    });

    // Non-provider-executed tool results stay ignored in adapter normalization
    assert.equal(
      toModelStreamEvent({
        type: "tool-result",
        toolCallId: "local_1",
        toolName: "Read",
        output: "abc",
      } as never),
      undefined,
    );
  });
});

describe("Wave 4A-1: BYOK API business error hardening", () => {
  test("isProviderCodeShaped rejects prose and script payloads so HTTP 499 proxy bodies fall back to HTTP status", () => {
    assert.equal(isProviderCodeShaped("1261"), true);
    assert.equal(isProviderCodeShaped("insufficient_quota"), true);
    assert.equal(isProviderCodeShaped("err.code:v1-2"), true);
    assert.equal(isProviderCodeShaped(""), false);
    assert.equal(isProviderCodeShaped("client closed request"), false);
    assert.equal(isProviderCodeShaped("<script>alert(1)</script>\n499"), false);
    assert.equal(isProviderCodeShaped("a".repeat(65)), false);

    // Body parser ignores prose/script `code` fields
    assert.equal(
      readProviderBusinessFailureFromBody({
        code: "<script>window.close()</script>\nclient closed request",
        msg: "proxy closed",
      }),
      undefined,
    );

    // Finish detector ignores prose/script `code` fields
    assert.equal(
      detectProviderBusinessFinishError({
        providerId: "byok-proxy",
        source: {
          type: "error",
          code: "<html><body>499 Client Closed Request</body></html>",
          message: "proxy closed",
        },
      }),
      undefined,
    );

    // Classifier ignores prose `providerCode` and falls back to HTTP status
    const classified = classifyModelFailure(
      makeBusinessError({
        providerCode: "<html><body>502 Bad Gateway</body></html>",
        statusCode: 502,
      }),
    );
    assert.equal(classified.reason, ModelFailureReason.ServerError);
    assert.equal(classified.retryable, true);
  });

  test("BRACKETED_BUSINESS_CODE_PATTERN extracts only strict leading [NNNN][...] prefixes", () => {
    assert.equal(BRACKETED_BUSINESS_CODE_PATTERN.exec("[1302][High concurrency][req-1]")?.[1], "1302");
    assert.equal(BRACKETED_BUSINESS_CODE_PATTERN.exec("[1261][Prompt too long][req-2]")?.[1], "1261");
    assert.equal(BRACKETED_BUSINESS_CODE_PATTERN.exec("[123][short]"), null);
    assert.equal(BRACKETED_BUSINESS_CODE_PATTERN.exec("[warn][text]"), null);
    assert.equal(BRACKETED_BUSINESS_CODE_PATTERN.exec("[1302] missing second bracket"), null);
    assert.equal(BRACKETED_BUSINESS_CODE_PATTERN.exec("prefix [1302][text]"), null);

    const detected = detectProviderBusinessFinishError({
      providerId: "byok-bigmodel",
      source: { type: "error", message: "[1261][Input exceeds context window][req-99]" },
    });
    assert.ok(detected);
    assert.equal(detected.providerCode, "1261");
    const classified = classifyModelFailure(detected);
    assert.equal(classified.code, ModelErrorCode.ModelContextExceeded);
    assert.equal(classified.reason, ModelFailureReason.ContextExceeded);
    assert.equal(classified.retryable, false);
  });

  test("maps documented BYOK BigModel API codes and explicitly excludes hosted cloud-account codes 3002..3010", () => {
    // 1261 -> context_exceeded (non-retryable, triggers Reactive Compact)
    const c1261 = classifyModelFailure(makeBusinessError({ providerCode: "1261", statusCode: 400 }));
    assert.equal(c1261.code, ModelErrorCode.ModelContextExceeded);
    assert.equal(c1261.reason, ModelFailureReason.ContextExceeded);
    assert.equal(c1261.retryable, false);

    // 1234 -> retryable network_error
    const err1234 = makeBusinessError({ providerCode: "1234" });
    const c1234 = classifyModelFailure(err1234);
    assert.equal(c1234.code, ModelErrorCode.ModelRequestFailed);
    assert.equal(c1234.reason, ModelFailureReason.NetworkError);
    assert.equal(c1234.retryable, true);
    assert.equal(isRetryableProviderBusinessNetworkFailure(err1234, "1234"), true);

    // 1120, 1230, 2007 -> retryable server_error
    for (const code of ["1120", "1230", "2007"]) {
      const classified = classifyModelFailure(makeBusinessError({ providerCode: code }));
      assert.equal(classified.code, ModelErrorCode.ModelRequestFailed, code);
      assert.equal(classified.reason, ModelFailureReason.ServerError, code);
      assert.equal(classified.retryable, true, code);
    }

    // 1302, 1303, 1305 -> retryable rate_limited
    for (const code of ["1302", "1303", "1305"]) {
      const classified = classifyModelFailure(makeBusinessError({ providerCode: code }));
      assert.equal(classified.code, ModelErrorCode.ModelRateLimited, code);
      assert.equal(classified.reason, ModelFailureReason.RateLimited, code);
      assert.equal(classified.retryable, true, code);
    }

    // 1312 -> retryable provider_overloaded
    const c1312 = classifyModelFailure(makeBusinessError({ providerCode: "1312" }));
    assert.equal(c1312.code, ModelErrorCode.ModelRequestFailed);
    assert.equal(c1312.reason, ModelFailureReason.ProviderOverloaded);
    assert.equal(c1312.retryable, true);

    // 1304, 2056 -> terminal rate_limited (non-retryable even with HTTP 429)
    for (const code of ["1304", "2056"]) {
      const classified = classifyModelFailure(makeBusinessError({ providerCode: code, statusCode: 429 }));
      assert.equal(classified.code, ModelErrorCode.ModelRateLimited, code);
      assert.equal(classified.reason, ModelFailureReason.RateLimited, code);
      assert.equal(classified.retryable, false, code);
    }

    // 1113 -> terminal business failure (non-retryable even with HTTP 429)
    const c1113 = classifyModelFailure(makeBusinessError({ providerCode: "1113", statusCode: 429 }));
    assert.equal(c1113.code, ModelErrorCode.ModelRequestFailed);
    assert.equal(c1113.reason, ModelFailureReason.Unknown);
    assert.equal(c1113.retryable, false);

    // Cloud-account plan codes 3002..3010 remain unmapped
    for (let code = 3002; code <= 3010; code += 1) {
      const str = String(code);
      assert.equal(getProviderBusinessCodeMapping(str), undefined, str);
      const bare = classifyModelFailure(makeBusinessError({ providerCode: str }));
      assert.equal(bare.reason, ModelFailureReason.Unknown, str);
      assert.equal(bare.retryable, false, str);
    }
  });
});
