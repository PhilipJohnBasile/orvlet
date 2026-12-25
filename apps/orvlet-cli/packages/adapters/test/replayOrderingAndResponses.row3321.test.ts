import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import {
  createModelId,
  createModelProviderId,
  type ModelInputMessage,
  type ModelReasoningContentBlock,
  type ModelStreamEvent,
  type ModelTextContentBlock,
  type ModelToolCall,
} from "@orvlet/contracts";
import { compileModelOptionMaps } from "@orvlet/model-option-map";
import {
  hasOpenAiEncryptedReasoning,
  orderedAssistantItems,
  toAiSdkMessages,
} from "../src/model/transform.js";
import {
  isThinkingSignatureRejection,
  normalizeReasoningHistory,
  removeRejectedReasoning,
  repairReasoningHistoryAfterSignatureRejection,
  thinkingSignatureRejectionEvidence,
} from "../src/model/reasoning-history-normalization.js";
import {
  OPENAI_ENCRYPTED_REASONING_INCLUDE,
  withOpenAiResponsesReplayOptions,
} from "../src/model/model-execution.js";
import { orderGeneratedContent } from "../src/model/runner-normalization.js";
import {
  applyAdmissionRetryCooldown,
  calculateRetryDelay,
  clearSharedAdmissionRetryCooldowns,
  providerRateLimitResetDelayMs,
  readSharedAdmissionRetryCooldownMs,
  recordSharedAdmissionRetryCooldown,
  retryDelayWithAdmissionCooldown,
} from "../src/model/runner-retry.js";
import { retryWaitJitterSpreadMs, type ResolvedAiSdkModelRetryOptions } from "../src/model/retry-policy.js";
import { runGenerateText } from "../src/model/runner-generate.js";
import { runStreamText } from "../src/model/runner-stream.js";
import { AiSdkModelAdapter } from "../src/model/runner.js";
import { ORVLET_METADATA_KEY, THINKING_PREFIX_FIELD, projectBoundThinking } from "../src/model/thinking-binding.js";
import { ApiKeyAccessConfig, ProviderApiConfig, ProviderConfig, createRegistryProviderConfig } from "@orvlet/provider";
import type { AiSdkGenerateTextResult, AiSdkModelRuntime, ResolvedAiSdkModel } from "../src/model/runner-runtime.js";

const ANTHROPIC_PROVIDER = createModelProviderId("anthropic");
const ANTHROPIC_MODEL = createModelId("claude-sonnet-4-5");
const OTHER_MODEL = createModelId("claude-opus-4-5");

const DEFAULT_RETRY: ResolvedAiSdkModelRetryOptions = {
  maxAttempts: 3,
  baseDelayMs: 1_000,
  backoffFactor: 2,
  maxDelayMs: 30_000,
  jitter: true,
};

function signedThinking(text: string, signature: string, blockIndex?: number): ModelReasoningContentBlock {
  return {
    type: "reasoning",
    text,
    providerOptions: { anthropic: { signature } },
    ...(blockIndex !== undefined ? { blockIndex } : {}),
  };
}

function redactedThinking(redactedData: string, blockIndex?: number): ModelReasoningContentBlock {
  return {
    type: "reasoning",
    text: "",
    providerOptions: { anthropic: { redactedData } },
    ...(blockIndex !== undefined ? { blockIndex } : {}),
  };
}

function textBlock(text: string, blockIndex?: number): ModelTextContentBlock {
  return {
    type: "text",
    text,
    ...(blockIndex !== undefined ? { blockIndex } : {}),
  };
}

function toolCall(id: string, name: string, blockIndex?: number): ModelToolCall {
  return {
    id,
    name,
    input: { path: `${id}.ts` },
    ...(blockIndex !== undefined ? { blockIndex } : {}),
  };
}

function createMockResolvedModel(providerKind: "anthropic" | "openai" = "anthropic"): ResolvedAiSdkModel {
  return {
    providerId: ANTHROPIC_PROVIDER,
    modelId: ANTHROPIC_MODEL,
    model: {} as ResolvedAiSdkModel["model"],
    providerKind,
    properties: {
      contextWindow: 200_000,
      inputFormat: {
        supportsImage: true,
        supportsPdf: false,
        supportsVideo: false,
        supportsAudio: false,
      },
      supportsJsonSchemaOutput: true,
      supportsMidConversationSystem: true,
      supportsToolCall: true,
      supportsReasoning: true,
    } as ResolvedAiSdkModel["properties"],
  };
}

afterEach(() => {
  clearSharedAdmissionRetryCooldowns();
});

describe("Row #3321: Assistant blockIndex interleaved replay ordering", () => {
  test("orderedAssistantItems and toAiSdkMessages preserve exact interleaved order without leaking blockIndex", () => {
    const content: Array<ModelReasoningContentBlock | ModelTextContentBlock> = [
      signedThinking("think-0", "sig-0", 0),
      textBlock("answer-1", 1),
      signedThinking("think-3", "sig-3", 3),
      textBlock("answer-4", 4),
    ];
    const calls = [toolCall("call_2", "Read", 2), toolCall("call_5", "Edit", 5)];

    const ordered = orderedAssistantItems(content, calls);
    assert.ok(ordered);
    assert.deepEqual(
      ordered.map((item) => (item.kind === "content" ? `${item.block.type}:${item.blockIndex}` : `tool:${item.call.id}:${item.blockIndex}`)),
      ["reasoning:0", "text:1", "tool:call_2:2", "reasoning:3", "text:4", "tool:call_5:5"],
    );

    const aiMessages = toAiSdkMessages(
      [
        {
          role: "assistant",
          content,
          toolCalls: calls,
        },
      ],
      { providerKind: "anthropic", apiFormat: "anthropic-messages" },
    );
    assert.equal(aiMessages.length, 1);
    const parts = aiMessages[0]!.content as Array<Record<string, unknown>>;
    assert.deepEqual(
      parts.map((part) => (part.type === "tool-call" ? `tool-call:${part.toolCallId}` : `${part.type}:${part.text}`)),
      [
        "reasoning:think-0",
        "text:answer-1",
        "tool-call:call_2",
        "reasoning:think-3",
        "text:answer-4",
        "tool-call:call_5",
      ],
    );
    for (const part of parts) {
      assert.equal("blockIndex" in part, false, "blockIndex must never leak into provider wire parts");
    }
  });

  test("ties in blockIndex keep content blocks before tool calls deterministically", () => {
    const ordered = orderedAssistantItems([textBlock("before", 2)], [toolCall("call_tie", "Read", 2)]);
    assert.ok(ordered);
    assert.deepEqual(
      ordered.map((item) => item.kind),
      ["content", "tool"],
    );
  });

  test("missing or invalid blockIndex on any block falls back cleanly to legacy ordering", () => {
    const content = [signedThinking("think-0", "sig-0", 0), textBlock("legacy-text")];
    const calls = [toolCall("call_1", "Read", 1)];
    assert.equal(orderedAssistantItems(content, calls), undefined);

    const negative = orderedAssistantItems([textBlock("bad", -1)], []);
    assert.equal(negative, undefined);

    const aiMessages = toAiSdkMessages(
      [{ role: "assistant", content, toolCalls: calls }],
      { providerKind: "anthropic", apiFormat: "anthropic-messages" },
    );
    const parts = aiMessages[0]!.content as Array<Record<string, unknown>>;
    assert.deepEqual(
      parts.map((part) => part.type),
      ["reasoning", "text", "tool-call"],
    );
  });

  test("orderGeneratedContent assigns shared monotonic blockIndex on non-streamed responses and rejects mismatches", () => {
    const reasoning = [signedThinking("r0", "sig0"), signedThinking("r2", "sig2")];
    const toolCalls = [toolCall("c3", "Read")];
    const rawResult = {
      content: [
        { type: "reasoning", text: "r0" },
        { type: "text", text: "hello " },
        { type: "source", sourceType: "url", url: "https://example.invalid" },
        { type: "reasoning", text: "r2" },
        { type: "tool-call", toolCallId: "c3", toolName: "Read", input: {} },
        { type: "text", text: "world" },
      ],
    } as unknown as AiSdkGenerateTextResult;

    const textBlocks = orderGeneratedContent(rawResult, {
      text: "hello world",
      reasoning,
      toolCalls,
    });
    assert.deepEqual(textBlocks, [
      { type: "text", text: "hello ", blockIndex: 1 },
      { type: "text", text: "world", blockIndex: 4 },
    ]);
    assert.equal(reasoning[0]!.blockIndex, 0);
    assert.equal(reasoning[1]!.blockIndex, 2);
    assert.equal(toolCalls[0]!.blockIndex, 3);

    // Mismatching text leaves everything untouched and returns undefined
    const mismatchReasoning = [signedThinking("r0", "sig0")];
    const mismatchResult = orderGeneratedContent(rawResult, {
      text: "different text",
      reasoning: mismatchReasoning,
      toolCalls: [toolCall("c3", "Read")],
    });
    assert.equal(mismatchResult, undefined);
    assert.equal(mismatchReasoning[0]!.blockIndex, undefined);
  });
});

describe("Row #3321: Persistent signedReasoningReset & Anthropic normalization", () => {
  test("folding rules preserve whitespace only between reasoning blocks, relocate trailing tool_use, and keep reasoning->tool->reasoning intact", () => {
    // Whitespace between two reasoning blocks stays; trailing whitespace is dropped
    const [betweenReasoning] = normalizeReasoningHistory([
      {
        role: "assistant",
        content: [
          signedThinking("r0", "s0", 0),
          textBlock("   ", 1),
          signedThinking("r2", "s2", 2),
          textBlock("visible", 3),
          textBlock("  \n ", 4),
        ],
      },
      { role: "user", content: "next" },
    ]);
    const betweenContent = betweenReasoning!.content as Array<ModelReasoningContentBlock | ModelTextContentBlock>;
    assert.deepEqual(
      betweenContent.map((b) => `${b.type}:${JSON.stringify(b.text)}`),
      ['reasoning:"r0"', 'text:"   "', 'reasoning:"r2"', 'text:"visible"'],
    );

    // Tool call before text moves tool call to end
    const [toolBeforeText] = normalizeReasoningHistory([
      {
        role: "assistant",
        content: [textBlock("after tool", 1)],
        toolCalls: [toolCall("c0", "Read", 0)],
      },
      { role: "user", content: "next" },
    ]);
    const orderedMoved = orderedAssistantItems(
      toolBeforeText!.content as ModelTextContentBlock[],
      toolBeforeText!.toolCalls,
    );
    assert.deepEqual(
      orderedMoved?.map((item) => (item.kind === "content" ? `text:${item.blockIndex}` : `tool:${item.blockIndex}`)),
      ["text:0", "tool:1"],
    );

    // reasoning -> tool_use -> reasoning stays in original interleaved order
    const [interleavedThinking] = normalizeReasoningHistory([
      {
        role: "assistant",
        content: [signedThinking("r0", "s0", 0), signedThinking("r2", "s2", 2)],
        toolCalls: [toolCall("c1", "Read", 1)],
      },
      { role: "user", content: "next" },
    ]);
    const orderedKept = orderedAssistantItems(
      interleavedThinking!.content as ModelReasoningContentBlock[],
      interleavedThinking!.toolCalls,
    );
    assert.deepEqual(
      orderedKept?.map((item) => (item.kind === "content" ? `reasoning:${item.blockIndex}` : `tool:${item.blockIndex}`)),
      ["reasoning:0", "tool:1", "reasoning:2"],
    );

    // Trailing reasoning on final assistant message is stripped in wire order
    const trailingNormalized = normalizeReasoningHistory([
      { role: "user", content: "go" },
      {
        role: "assistant",
        content: [textBlock("done", 0), signedThinking("trailing", "sig", 1)],
      },
    ]);
    assert.deepEqual(trailingNormalized[1]!.content, [{ type: "text", text: "done", blockIndex: 0 }]);
  });

  test("adapter never deletes reasoning-only or whitespace-only assistants after MCS placement; repairs non-final blank arrays in place", () => {
    const messages: ModelInputMessage[] = [
      { role: "user", content: "first" },
      { role: "system", content: "mid-conversation reminder" },
      { role: "assistant", content: [signedThinking("only thought", "sig")] },
      { role: "user", content: "second" },
      { role: "assistant", content: [textBlock("   ")] },
      { role: "user", content: "third" },
    ];
    const normalized = normalizeReasoningHistory(messages);
    assert.equal(normalized.length, 6, "no messages deleted or user messages merged in adapter");
    assert.equal(normalized[1]!.role, "system");
    assert.equal(normalized[2]!.role, "assistant");
    assert.deepEqual(normalized[4]!.content, [{ type: "text", text: "(no content)" }]);
  });

  test("backtick-stripped isThinkingSignatureRejection and thinkingSignatureRejectionEvidence match gateway errors", () => {
    const backtickError = Object.assign(
      new Error("Invalid `signature` in `thinking` block: block was bound to a different conversation"),
      { statusCode: 400 },
    );
    assert.equal(isThinkingSignatureRejection(backtickError), true);

    const notCreatedError = Object.assign(
      new Error("Thinking block was not created in this conversation"),
      { statusCode: 400 },
    );
    assert.equal(isThinkingSignatureRejection(notCreatedError), true);

    const backtickInvalidSig = Object.assign(
      new Error("`thinking` block has invalid `signature`"),
      { statusCode: 400 },
    );
    assert.equal(isThinkingSignatureRejection(backtickInvalidSig), true);

    const unrelated400 = Object.assign(
      new Error("messages.0.content: field required"),
      { statusCode: 400 },
    );
    assert.equal(isThinkingSignatureRejection(unrelated400), false);

    const non400 = Object.assign(
      new Error("Invalid `signature` in `thinking` block"),
      { statusCode: 500 },
    );
    assert.equal(isThinkingSignatureRejection(non400), false);

    const longError = Object.assign(new Error("x".repeat(2500)), { statusCode: 400 });
    const evidence = thinkingSignatureRejectionEvidence(longError, {
      "Anthropic-Thinking-Prefix-Mismatch": "block:2",
    });
    assert.equal(evidence.providerMessage.length, 2000);
    assert.equal(evidence.thinkingPrefixMismatch, "block:2");
  });

  test("signedReasoningReset tombstone produces byte-identical prefix to repaired retry while keeping post-marker reasoning", () => {
    const preHistory: ModelInputMessage[] = [
      { role: "user", content: "step 1" },
      {
        role: "assistant",
        providerId: ANTHROPIC_PROVIDER,
        modelId: ANTHROPIC_MODEL,
        content: [signedThinking("old bad sig", "bad-sig", 0), textBlock("reply 1", 1)],
      },
      { role: "user", content: "step 2" },
    ];
    const repairedOnce = removeRejectedReasoning(preHistory);

    const nextTurnHistory: ModelInputMessage[] = [
      ...preHistory,
      {
        role: "assistant",
        providerId: ANTHROPIC_PROVIDER,
        modelId: ANTHROPIC_MODEL,
        signedReasoningReset: true,
        content: [signedThinking("fresh valid sig", "good-sig", 0), textBlock("reply 2", 1)],
      },
      { role: "user", content: "step 3" },
    ];

    const normalizedNext = normalizeReasoningHistory(nextTurnHistory, {
      providerId: ANTHROPIC_PROVIDER,
      modelId: ANTHROPIC_MODEL,
    });
    assert.deepEqual(normalizedNext.slice(0, 3), repairedOnce);
    // Assistant at marker keeps its fresh valid signature
    assert.deepEqual(normalizedNext[3]!.content, nextTurnHistory[3]!.content);
  });

  test("strict providerId+modelId equality strips cross-provider signed reasoning without Z.ai account groupings", () => {
    const history: ModelInputMessage[] = [
      { role: "user", content: "hello" },
      {
        role: "assistant",
        providerId: createModelProviderId("builtin:zai-coding-plan"),
        modelId: ANTHROPIC_MODEL,
        content: [
          signedThinking("from old zai id", "sig-zai", 0),
          redactedThinking("redacted-zai", 1),
          textBlock("kept text", 2),
        ],
      },
      { role: "user", content: "follow up" },
    ];
    const normalized = normalizeReasoningHistory(history, {
      providerId: createModelProviderId("zai-individual-coding-plan"),
      modelId: ANTHROPIC_MODEL,
    });
    assert.deepEqual(normalized[1]!.content, [{ type: "text", text: "kept text", blockIndex: 2 }]);

    const differentModel = normalizeReasoningHistory(
      [
        { role: "user", content: "hello" },
        {
          role: "assistant",
          providerId: ANTHROPIC_PROVIDER,
          modelId: ANTHROPIC_MODEL,
          content: [signedThinking("from sonnet", "sig-sonnet", 0), textBlock("kept", 1)],
        },
        { role: "user", content: "follow up" },
      ],
      { providerId: ANTHROPIC_PROVIDER, modelId: OTHER_MODEL },
    );
    assert.deepEqual(differentModel[1]!.content, [{ type: "text", text: "kept", blockIndex: 1 }]);
  });

  test("generateText and streamText set signedReasoningReset: true after successful Anthropic signature repair retry", async () => {
    const historyWithBadSig: ModelInputMessage[] = [
      { role: "user", content: "turn 1" },
      {
        role: "assistant",
        providerId: ANTHROPIC_PROVIDER,
        modelId: ANTHROPIC_MODEL,
        content: [signedThinking("bad", "sig-bad", 0), textBlock("old reply", 1)],
      },
      { role: "user", content: "turn 2" },
    ];
    const resolved = createMockResolvedModel("anthropic");

    // 1. Non-streamed generateText path
    let generateCalls = 0;
    const generateRuntime: AiSdkModelRuntime = {
      generateText: async () => {
        generateCalls += 1;
        if (generateCalls === 1) {
          throw Object.assign(new Error("Invalid `signature` in `thinking` block"), {
            statusCode: 400,
          });
        }
        return {
          text: "repaired ok",
          finishReason: "stop",
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          content: [
            { type: "reasoning", text: "fresh thought" },
            { type: "text", text: "repaired ok" },
          ],
          reasoning: [{ type: "reasoning", text: "fresh thought", providerMetadata: { anthropic: { signature: "sig-new" } } }],
        } as unknown as AiSdkGenerateTextResult;
      },
      streamText: (() => {
        throw new Error("unused");
      }) as AiSdkModelRuntime["streamText"],
    };

    const generated = await runGenerateText({
      env: {},
      request: { messages: historyWithBadSig },
      resolveModel: () => resolved,
      resolved,
      retry: { ...DEFAULT_RETRY, jitter: false },
      runtime: generateRuntime,
    });
    assert.equal(generateCalls, 2);
    assert.equal(generated.signedReasoningReset, true);
    assert.deepEqual(generated.textBlocks, [{ type: "text", text: "repaired ok", blockIndex: 1 }]);
    assert.equal(generated.reasoning?.[0]?.blockIndex, 0);

    // 2. Streamed streamText path
    let streamCalls = 0;
    const streamRuntime: AiSdkModelRuntime = {
      generateText: async () => {
        throw new Error("unused");
      },
      streamText: (() => {
        streamCalls += 1;
        const call = streamCalls;
        return {
          fullStream: (async function* () {
            if (call === 1) {
              yield {
                type: "error",
                error: Object.assign(new Error("Invalid `signature` in `thinking` block"), {
                  statusCode: 400,
                }),
              };
              return;
            }
            yield { type: "text-start", id: "t0" };
            yield { type: "text-delta", id: "t0", text: "stream ok" };
            yield { type: "text-end", id: "t0" };
            yield {
              type: "finish",
              finishReason: "stop",
              totalUsage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 },
            };
          })(),
        };
      }) as unknown as AiSdkModelRuntime["streamText"],
    };

    const events: ModelStreamEvent[] = [];
    for await (const event of runStreamText({
      env: {},
      request: { messages: historyWithBadSig },
      resolveModel: () => resolved,
      resolved,
      retry: { ...DEFAULT_RETRY, jitter: false },
      runtime: streamRuntime,
      streamIdleTimeoutMs: 5_000,
    })) {
      events.push(event);
    }
    assert.equal(streamCalls, 2);
    const finishEvent = events.find((event) => event.type === "finish");
    assert.ok(finishEvent && finishEvent.type === "finish");
    assert.equal(finishEvent.signedReasoningReset, true);
  });

  test("removeReasoningBeforeRepairMarker honors signedReasoningReset propagated onto a non-assistant boundary message", () => {
    const preResetOnly: ModelInputMessage[] = [
      { role: "system", content: "base" },
      { role: "user", content: "turn 1" },
      {
        role: "assistant",
        providerId: ANTHROPIC_PROVIDER,
        modelId: ANTHROPIC_MODEL,
        content: [signedThinking("old bad sig", "bad-sig", 0), textBlock("reply 1", 1)],
      },
      { role: "user", content: "turn 2" },
      { role: "user", content: "Continue.", signedReasoningReset: true },
    ];
    const normalizedPre = normalizeReasoningHistory(preResetOnly, {
      providerId: ANTHROPIC_PROVIDER,
      modelId: ANTHROPIC_MODEL,
    });
    assert.deepEqual(normalizedPre.slice(0, 4), removeRejectedReasoning(preResetOnly.slice(0, 4)));
    assert.deepEqual(normalizedPre[2]!.content, [{ type: "text", text: "reply 1", blockIndex: 1 }]);

    const withPostAssistant: ModelInputMessage[] = [
      ...preResetOnly,
      {
        role: "assistant",
        providerId: ANTHROPIC_PROVIDER,
        modelId: ANTHROPIC_MODEL,
        content: [signedThinking("fresh thought", "good-sig", 0), textBlock("reply 2", 1)],
      },
      { role: "user", content: "turn 3" },
    ];
    const normalizedWithPost = normalizeReasoningHistory(withPostAssistant, {
      providerId: ANTHROPIC_PROVIDER,
      modelId: ANTHROPIC_MODEL,
    });
    assert.deepEqual(normalizedWithPost[2]!.content, [{ type: "text", text: "reply 1", blockIndex: 1 }]);
    assert.deepEqual(normalizedWithPost[5]!.content, withPostAssistant[5]!.content);
  });

  test("non-local Claude 5.x (clientCheck: true) recomputes post-repair thinking-binding prefixDigest on both generateText and streamText without loosening mismatches", async () => {
    const GATEWAY_PROVIDER = createModelProviderId("anthropic-gateway");
    const OPUS_5_5 = createModelId("claude-opus-5-5");
    const SYSTEM_MSG: ModelInputMessage = { role: "system", content: "You are Orvlet." };
    const EXTRA_TOOL = {
      name: "Read",
      description: "Read a file",
      inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    };

    const createGatewayModel = (transport: typeof globalThis.fetch) => {
      const providerCfg = createRegistryProviderConfig(
        new ProviderConfig({
          group: "standard-personal",
          access: new ApiKeyAccessConfig({ apiKey: "synthetic-5x-gateway-key" }),
          api: new ProviderApiConfig({
            type: "anthropic-messages",
            baseUrl: "https://gateway.example.invalid/v1",
          }),
        }),
      );
      assert.equal(providerCfg.ok, true);
      if (!providerCfg.ok) throw new Error("unreachable");
      const adapter = new AiSdkModelAdapter({
        env: {},
        retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, jitter: false },
        transport,
      });
      return adapter.createModel({
        providerId: GATEWAY_PROVIDER,
        modelId: OPUS_5_5,
        providerConfig: providerCfg.config,
        modelConfig: {
          enabled: true,
          properties: {
            contextWindow: 200_000,
            requiresMfjsToolSchema: false,
            inputFormat: {
              supportsText: true,
              supportsImage: false,
              supportsAudio: false,
              supportsVideo: false,
              supportsPdf: false,
            },
            outputFormat: { supportsText: true },
            supportsToolCall: true,
            supportsJsonSchemaOutput: false,
            supportsNativeWebSearch: false,
            supportsMidConversationSystem: true,
          },
          optionSpecs: {
            maxOutputTokens: { max: 4096, map: '{"max_tokens": maxOutputTokens}' },
            reasoningLevel: {
              values: ["high", "medium", "low"],
              map: '{"thinking": {"type": "adaptive"}, "output_config": {"effort": reasoningLevel}}',
            },
          },
        },
        options: { maxOutputTokens: 1024, reasoningLevel: "high" },
      });
    };

    const wireThinkingSignatures = (body: Record<string, unknown>): string[] => {
      const signatures: string[] = [];
      for (const message of (body.messages as Array<{ role?: string; content?: unknown }>) ?? []) {
        if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
        for (const block of message.content as Array<Record<string, unknown>>) {
          if (block.type === "thinking" && typeof block.signature === "string") {
            signatures.push(block.signature);
          }
        }
      }
      return signatures;
    };

    const readPrefixDigest = (options: Record<string, unknown> | undefined): unknown =>
      (options?.[ORVLET_METADATA_KEY] as Record<string, unknown> | undefined)?.[THINKING_PREFIX_FIELD];

    const anthropicJsonReply = (id: string, thinking: string, signature: string, text: string) =>
      new Response(
        JSON.stringify({
          id,
          type: "message",
          role: "assistant",
          model: "claude-opus-5-5",
          content: [
            { type: "thinking", thinking, signature },
            { type: "text", text },
          ],
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: { input_tokens: 12, output_tokens: 6 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    const anthropicSseReply = (id: string, thinking: string, signature: string, text: string) => {
      const sse = [
        `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id, type: "message", role: "assistant", model: "claude-opus-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 12, output_tokens: 0 } } })}\n\n`,
        `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } })}\n\n`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking } })}\n\n`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature } })}\n\n`,
        `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
        `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 1, content_block: { type: "text", text: "" } })}\n\n`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text } })}\n\n`,
        `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 1 })}\n\n`,
        `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 6 } })}\n\n`,
        `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
      ].join("");
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    };

    const signature400Response = () =>
      new Response(
        JSON.stringify({
          type: "error",
          error: {
            type: "invalid_request_error",
            message: "messages.1.content.0: Invalid `signature` in `thinking` block.",
          },
        }),
        { status: 400, headers: { "content-type": "application/json" } },
      );

    // 1. Non-streamed generateText path
    const genRequests: Array<{ body: Record<string, unknown>; beta: string }> = [];
    let genRejectedOnce = false;
    const genModel = createGatewayModel((async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const beta = new Headers(init?.headers).get("anthropic-beta") ?? "";
      genRequests.push({ body, beta });
      const reqNo = genRequests.length;
      if (reqNo === 1) return anthropicJsonReply("msg_g1", "thought 1", "sig-gen-1", "answer 1");
      if (reqNo === 2 && !genRejectedOnce) {
        genRejectedOnce = true;
        return signature400Response();
      }
      if (reqNo === 3) return anthropicJsonReply("msg_g2", "thought 2", "sig-gen-2", "answer 2");
      return anthropicJsonReply(`msg_g${reqNo}`, `thought ${reqNo}`, `sig-gen-${reqNo}`, `answer ${reqNo}`);
    }) as typeof globalThis.fetch);

    const user1: ModelInputMessage = { role: "user", content: "Question 1" };
    const user2: ModelInputMessage = { role: "user", content: "Question 2" };
    const user3: ModelInputMessage = { role: "user", content: "Question 3" };

    const genTurn1 = await genModel.generateText({ messages: [SYSTEM_MSG, user1] });
    assert.doesNotMatch(genRequests[0]!.beta, /thinking-binding-controls/, "gateway uses clientCheck, not beta controls");
    const genA1: ModelInputMessage = {
      role: "assistant",
      providerId: GATEWAY_PROVIDER,
      modelId: OPUS_5_5,
      content: [...(genTurn1.reasoning ?? []), ...(genTurn1.textBlocks ?? [textBlock(genTurn1.text)])],
    };

    const genTurn2Messages: ModelInputMessage[] = [SYSTEM_MSG, user1, genA1, user2];
    const genPreRepairDigest = projectBoundThinking(genTurn2Messages, undefined, { strip: false }).prefixDigest;
    const genPostRepairDigest = projectBoundThinking(removeRejectedReasoning(genTurn2Messages), undefined, {
      strip: false,
    }).prefixDigest;
    assert.notEqual(genPostRepairDigest, genPreRepairDigest);

    const genTurn2 = await genModel.generateText({ messages: genTurn2Messages });
    assert.equal(genRequests.length, 3, "attempt 1 rejects with 400 and attempt 2 succeeds after repair");
    assert.deepEqual(wireThinkingSignatures(genRequests[1]!.body), ["sig-gen-1"]);
    assert.deepEqual(wireThinkingSignatures(genRequests[2]!.body), []);
    assert.equal(genTurn2.signedReasoningReset, true);
    assert.equal(
      readPrefixDigest(genTurn2.reasoning?.[0]?.providerOptions),
      genPostRepairDigest,
      "generateText must annotate repaired reply reasoning with post-repair prefixDigest",
    );

    const genA2: ModelInputMessage = {
      role: "assistant",
      providerId: GATEWAY_PROVIDER,
      modelId: OPUS_5_5,
      signedReasoningReset: genTurn2.signedReasoningReset,
      content: [...(genTurn2.reasoning ?? []), ...(genTurn2.textBlocks ?? [textBlock(genTurn2.text)])],
    };
    await genModel.generateText({ messages: [SYSTEM_MSG, user1, genA1, user2, genA2, user3] });
    assert.deepEqual(
      wireThinkingSignatures(genRequests[3]!.body),
      ["sig-gen-2"],
      "next generateText turn under clientCheck must strip pre-reset sig-gen-1 and keep valid sig-gen-2",
    );

    // Mutating earlier history or tools must still strip sig-gen-2 (never loosen mismatches)
    await genModel.generateText({
      messages: [SYSTEM_MSG, { role: "user", content: "Question 1 edited" }, genA1, user2, genA2, user3],
    });
    assert.deepEqual(wireThinkingSignatures(genRequests[4]!.body), []);
    await genModel.generateText({
      messages: [SYSTEM_MSG, user1, genA1, user2, genA2, user3],
      tools: [EXTRA_TOOL],
    });
    assert.deepEqual(wireThinkingSignatures(genRequests[5]!.body), []);

    // 2. Streamed streamText path
    const streamRequests: Array<{ body: Record<string, unknown>; beta: string }> = [];
    let streamRejectedOnce = false;
    const streamModel = createGatewayModel((async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const beta = new Headers(init?.headers).get("anthropic-beta") ?? "";
      streamRequests.push({ body, beta });
      const reqNo = streamRequests.length;
      if (reqNo === 1) return anthropicSseReply("msg_s1", "stream thought 1", "sig-stream-1", "stream 1");
      if (reqNo === 2 && !streamRejectedOnce) {
        streamRejectedOnce = true;
        return signature400Response();
      }
      if (reqNo === 3) return anthropicSseReply("msg_s2", "stream thought 2", "sig-stream-2", "stream 2");
      return anthropicSseReply(`msg_s${reqNo}`, `stream thought ${reqNo}`, `sig-stream-${reqNo}`, `stream ${reqNo}`);
    }) as typeof globalThis.fetch);

    const collectStream = async (messages: ModelInputMessage[], tools?: typeof EXTRA_TOOL[]) => {
      const events: ModelStreamEvent[] = [];
      let reasoningText = "";
      let reasoningOptions: Record<string, unknown> | undefined;
      let text = "";
      let signedReasoningReset: boolean | undefined;
      for await (const event of streamModel.streamText({ messages, ...(tools ? { tools } : {}) })) {
        events.push(event);
        if (event.type === "reasoning_delta") {
          reasoningText += event.text;
          if (event.providerMetadata) reasoningOptions = { ...reasoningOptions, ...event.providerMetadata };
        } else if (event.type === "reasoning_end" && event.providerMetadata) {
          reasoningOptions = { ...reasoningOptions, ...event.providerMetadata };
        } else if (event.type === "text_delta") {
          text += event.text;
        } else if (event.type === "finish") {
          signedReasoningReset = event.signedReasoningReset;
        }
      }
      const assistant: ModelInputMessage = {
        role: "assistant",
        providerId: GATEWAY_PROVIDER,
        modelId: OPUS_5_5,
        ...(signedReasoningReset ? { signedReasoningReset: true } : {}),
        content: [
          {
            type: "reasoning",
            text: reasoningText,
            ...(reasoningOptions ? { providerOptions: reasoningOptions } : {}),
            blockIndex: 0,
          },
          textBlock(text, 1),
        ],
      };
      return { events, assistant, reasoningOptions, signedReasoningReset };
    };

    const streamTurn1 = await collectStream([SYSTEM_MSG, user1]);
    assert.doesNotMatch(streamRequests[0]!.beta, /thinking-binding-controls/);

    const streamTurn2Messages: ModelInputMessage[] = [SYSTEM_MSG, user1, streamTurn1.assistant, user2];
    const streamPreRepairDigest = projectBoundThinking(streamTurn2Messages, undefined, { strip: false }).prefixDigest;
    const streamPostRepairDigest = projectBoundThinking(removeRejectedReasoning(streamTurn2Messages), undefined, {
      strip: false,
    }).prefixDigest;
    assert.notEqual(streamPostRepairDigest, streamPreRepairDigest);

    const streamTurn2 = await collectStream(streamTurn2Messages);
    assert.equal(streamRequests.length, 3, "stream attempt 1 rejects with 400 and attempt 2 succeeds after repair");
    assert.deepEqual(wireThinkingSignatures(streamRequests[1]!.body), ["sig-stream-1"]);
    assert.deepEqual(wireThinkingSignatures(streamRequests[2]!.body), []);
    assert.equal(streamTurn2.signedReasoningReset, true);
    assert.equal(
      readPrefixDigest(streamTurn2.reasoningOptions),
      streamPostRepairDigest,
      "streamText must annotate repaired reply reasoning events with post-repair prefixDigest",
    );

    await collectStream([SYSTEM_MSG, user1, streamTurn1.assistant, user2, streamTurn2.assistant, user3]);
    assert.deepEqual(
      wireThinkingSignatures(streamRequests[3]!.body),
      ["sig-stream-2"],
      "next streamText turn under clientCheck must strip pre-reset sig-stream-1 and keep valid sig-stream-2",
    );

    // Mutating earlier history must still strip sig-stream-2 (no loosening of mismatches)
    await collectStream([SYSTEM_MSG, user1, streamTurn1.assistant, { role: "user", content: "Question 2 edited" }, streamTurn2.assistant, user3]);
    assert.deepEqual(wireThinkingSignatures(streamRequests[4]!.body), []);

    // 3. Earlier clientCheck-stripped ordered message stays aligned across a later 400 repair + signedReasoningReset
    const orderedRequests: Array<Record<string, unknown>> = [];
    let orderedRejectedOnce = false;
    const orderedModel = createGatewayModel((async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      orderedRequests.push(body);
      const reqNo = orderedRequests.length;
      if (reqNo === 1) return anthropicJsonReply("msg_o1", "t1", "sig-o1", "a1");
      if (reqNo === 2) return anthropicJsonReply("msg_o2", "t2", "sig-o2", "a2");
      if (reqNo === 3 && !orderedRejectedOnce) {
        orderedRejectedOnce = true;
        return signature400Response();
      }
      return anthropicJsonReply(`msg_o${reqNo}`, `t${reqNo}`, `sig-o${reqNo}`, `a${reqNo}`);
    }) as typeof globalThis.fetch);

    const oTurn1 = await orderedModel.generateText({ messages: [SYSTEM_MSG, user1] });
    const oA1: ModelInputMessage = {
      role: "assistant",
      providerId: GATEWAY_PROVIDER,
      modelId: OPUS_5_5,
      content: [...(oTurn1.reasoning ?? []), ...(oTurn1.textBlocks ?? [textBlock(oTurn1.text)])],
    };
    const editedUser1: ModelInputMessage = { role: "user", content: "Question 1 edited" };
    // Turn 2: oA1 mismatches editedUser1 so clientCheck strips oA1; reply oA2 binds to stripped oA1
    const oTurn2 = await orderedModel.generateText({ messages: [SYSTEM_MSG, editedUser1, oA1, user2] });
    assert.deepEqual(wireThinkingSignatures(orderedRequests[1]!), []);
    const oA2: ModelInputMessage = {
      role: "assistant",
      providerId: GATEWAY_PROVIDER,
      modelId: OPUS_5_5,
      content: [...(oTurn2.reasoning ?? []), ...(oTurn2.textBlocks ?? [textBlock(oTurn2.text)])],
    };
    // Turn 3: oA1 stripped by clientCheck, oA2 matches -> sent -> 400 repair -> oA3(signedReasoningReset: true)
    const oTurn3 = await orderedModel.generateText({ messages: [SYSTEM_MSG, editedUser1, oA1, user2, oA2, user3] });
    assert.deepEqual(wireThinkingSignatures(orderedRequests[2]!), ["sig-o2"]);
    assert.deepEqual(wireThinkingSignatures(orderedRequests[3]!), []);
    assert.equal(oTurn3.signedReasoningReset, true);
    const oA3: ModelInputMessage = {
      role: "assistant",
      providerId: GATEWAY_PROVIDER,
      modelId: OPUS_5_5,
      signedReasoningReset: oTurn3.signedReasoningReset,
      content: [...(oTurn3.reasoning ?? []), ...(oTurn3.textBlocks ?? [textBlock(oTurn3.text)])],
    };
    // Turn 4: removeReasoningBeforeRepairMarker strips oA1 & oA2 before bindReplayedThinking; oA3 MUST still match
    await orderedModel.generateText({
      messages: [SYSTEM_MSG, editedUser1, oA1, user2, oA2, user3, oA3, { role: "user", content: "Question 4" }],
    });
    assert.deepEqual(
      wireThinkingSignatures(orderedRequests[4]!),
      ["sig-o4"],
      "ordered blockIndex stripping in clientCheck must stay aligned with signedReasoningReset normalization",
    );
  });
});

describe("Row #3321: Stateless OpenAI Responses replay hardening", () => {
  const reasoningOptionMaps = compileModelOptionMaps({
    reasoningLevel: {
      map: 'reasoningLevel == "off" ? {} : {"reasoning": {"effort": reasoningLevel}}',
    },
    maxOutputTokens: {
      map: '{"max_output_tokens": maxOutputTokens}',
    },
  });

  test("withOpenAiResponsesReplayOptions adds explicit include for stateless reasoning models (including gpt-6/custom) and skips non-reasoning or non-stateless", async () => {
    const statelessConfig = {
      kind: "openai" as const,
      apiType: "openai-responses" as const,
      providerOptions: { apiFormat: "openai-responses", openai: { store: false } },
    };

    // Reasoning enabled on a new/custom model (e.g. gpt-6)
    const withReasoning = withOpenAiResponsesReplayOptions(statelessConfig, reasoningOptionMaps, {
      reasoningLevel: "high",
      maxOutputTokens: 4096,
    });
    assert.deepEqual((withReasoning?.openai as Record<string, unknown>)?.include, [
      OPENAI_ENCRYPTED_REASONING_INCLUDE,
    ]);
    assert.equal((withReasoning?.openai as Record<string, unknown>)?.store, false);

    // Preserves pre-existing include items without duplicates
    const withExistingInclude = withOpenAiResponsesReplayOptions(
      {
        ...statelessConfig,
        providerOptions: {
          apiFormat: "openai-responses",
          openai: { store: false, include: ["web_search_call.action.sources"] },
        },
      },
      reasoningOptionMaps,
      { reasoningLevel: "high", maxOutputTokens: 4096 },
    );
    assert.deepEqual((withExistingInclude?.openai as Record<string, unknown>)?.include, [
      "web_search_call.action.sources",
      OPENAI_ENCRYPTED_REASONING_INCLUDE,
    ]);

    // Reasoning off -> no include (avoids 400 on non-reasoning models)
    const reasoningOff = withOpenAiResponsesReplayOptions(statelessConfig, reasoningOptionMaps, {
      reasoningLevel: "off",
      maxOutputTokens: 4096,
    });
    assert.equal((reasoningOff?.openai as Record<string, unknown>)?.include, undefined);

    // Non-stateless provider (store undefined) -> untouched (preserves row 1537 opt-in contract)
    const nonStateless = withOpenAiResponsesReplayOptions(
      {
        kind: "openai",
        apiType: "openai-responses",
        providerOptions: { apiFormat: "openai-responses" },
      },
      reasoningOptionMaps,
      { reasoningLevel: "high", maxOutputTokens: 4096 },
    );
    assert.equal(nonStateless?.openai, undefined);

    // End-to-end wire check through AiSdkModelAdapter for a future model ID ("gpt-6") not in AI SDK's allowlist
    const capturedBodies: Array<Record<string, unknown>> = [];
    const providerCfg = createRegistryProviderConfig(
      new ProviderConfig({
        group: "standard-personal",
        access: new ApiKeyAccessConfig({ apiKey: "synthetic-gpt6-key" }),
        api: new ProviderApiConfig({
          type: "openai-responses",
          baseUrl: "https://api.example.invalid/v1",
          requestOptions: { responseStorage: "off" },
        }),
      }),
    );
    assert.equal(providerCfg.ok, true);
    if (!providerCfg.ok) throw new Error("unreachable");
    const adapter = new AiSdkModelAdapter({
      env: {},
      retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, jitter: false },
      transport: (async (_input: string | URL | Request, init?: RequestInit) => {
        capturedBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return new Response(
          JSON.stringify({
            id: "resp_gpt6_1",
            object: "response",
            created_at: 1_700_000_000,
            status: "completed",
            model: "gpt-6",
            output: [
              {
                id: "msg_1",
                type: "message",
                role: "assistant",
                status: "completed",
                content: [{ type: "output_text", text: "ok", annotations: [] }],
              },
            ],
            usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof globalThis.fetch,
    });
    const gpt6Model = adapter.createModel({
      providerId: createModelProviderId("openai-stateless"),
      modelId: createModelId("gpt-6"),
      providerConfig: providerCfg.config,
      modelConfig: {
        enabled: true,
        properties: {
          contextWindow: 128_000,
          requiresMfjsToolSchema: false,
          inputFormat: {
            supportsText: true,
            supportsImage: false,
            supportsAudio: false,
            supportsVideo: false,
            supportsPdf: false,
          },
          outputFormat: { supportsText: true },
          supportsToolCall: true,
          supportsJsonSchemaOutput: false,
          supportsNativeWebSearch: false,
          supportsMidConversationSystem: true,
        },
        optionSpecs: {
          maxOutputTokens: { max: 4096, map: '{"max_output_tokens": maxOutputTokens}' },
          reasoningLevel: {
            values: ["off", "high"],
            map: 'reasoningLevel == "off" ? {} : {"reasoning": {"effort": reasoningLevel}}',
          },
        },
      } as never,
      options: { maxOutputTokens: 256, reasoningLevel: "high" },
    });
    await gpt6Model.generateText({ messages: [{ role: "user", content: "hello gpt-6" }] });
    assert.equal(capturedBodies.length, 1);
    assert.equal(capturedBodies[0]!.store, false);
    assert.deepEqual(capturedBodies[0]!.include, [OPENAI_ENCRYPTED_REASONING_INCLUDE]);

    // When reasoningLevel is "off", gpt-6 request omits include
    await gpt6Model.bind({ reasoningLevel: "off" }).generateText({
      messages: [{ role: "user", content: "no reasoning" }],
    });
    assert.equal(capturedBodies.length, 2);
    assert.equal(capturedBodies[1]!.store, false);
    assert.equal(capturedBodies[1]!.include, undefined);
  });

  test("toAiSdkMessages keeps multi-segment itemId with encrypted_content, strips empty encrypted content, and drops dangling trailing reasoning", () => {
    const statelessOptions = {
      providerKind: "openai" as const,
      apiFormat: "openai-responses",
      providerOptions: { apiFormat: "openai-responses", openai: { store: false } },
    };

    // Multi-segment itemId (only segment 2 has encrypted_content) + empty-string itemId + trailing dangling reasoning
    const aiMessages = toAiSdkMessages(
      [
        {
          role: "assistant",
          content: [
            {
              type: "reasoning",
              text: "summary part 1",
              blockIndex: 0,
              providerOptions: { openai: { itemId: "rs_multi" } },
            },
            {
              type: "reasoning",
              text: "summary part 2",
              blockIndex: 1,
              providerOptions: {
                openai: { itemId: "rs_multi", reasoningEncryptedContent: "enc_blob_123" },
              },
            },
            {
              type: "reasoning",
              text: "bad empty encrypted",
              blockIndex: 2,
              providerOptions: {
                openai: { itemId: "rs_empty", reasoningEncryptedContent: "" },
              },
            },
            textBlock("visible answer", 3),
            {
              type: "reasoning",
              text: "dangling trailing thought",
              blockIndex: 4,
              providerOptions: {
                openai: { itemId: "rs_trailing", reasoningEncryptedContent: "enc_trailing" },
              },
            },
          ],
        },
      ],
      statelessOptions,
    );

    const parts = aiMessages[0]!.content as Array<Record<string, unknown>>;
    assert.deepEqual(
      parts.map((part) => `${part.type}:${part.text}`),
      [
        "reasoning:summary part 1",
        "reasoning:summary part 2",
        "text:visible answer",
      ],
    );
    assert.equal(hasOpenAiEncryptedReasoning({ providerOptions: { openai: { reasoningEncryptedContent: "" } } }), false);
    assert.equal(hasOpenAiEncryptedReasoning({ providerOptions: { openai: { reasoningEncryptedContent: "abc" } } }), true);

    // Without store: false, stored itemId reasoning is stripped (never turned into item_reference)
    const statefulMessages = toAiSdkMessages(
      [
        {
          role: "assistant",
          content: [
            {
              type: "reasoning",
              text: "summary",
              providerOptions: {
                openai: { itemId: "rs_1", reasoningEncryptedContent: "enc_1" },
              },
            },
            textBlock("visible"),
          ],
        },
      ],
      {
        providerKind: "openai",
        apiFormat: "openai-responses",
        providerOptions: { apiFormat: "openai-responses" },
      },
    );
    assert.deepEqual(statefulMessages[0]!.content, [{ type: "text", text: "visible" }]);
  });

  test("visible error policy preserved: OpenAI encrypted_content 400 is never auto-repaired by Anthropic signature repair", () => {
    const openAiRefusal = Object.assign(
      new Error("The encrypted content for item rs_x could not be verified."),
      { statusCode: 400, data: { error: { code: "invalid_encrypted_content" } } },
    );
    const messages: ModelInputMessage[] = [
      {
        role: "assistant",
        content: [
          {
            type: "reasoning",
            text: "summary",
            providerOptions: {
              openai: { itemId: "rs_x", reasoningEncryptedContent: "enc_x" },
            },
          },
          textBlock("hi"),
        ],
      },
    ];
    assert.equal(repairReasoningHistoryAfterSignatureRejection(messages, openAiRefusal), undefined);
  });
});

describe("Row #3321 bonus: runner-retry positive Retry-After jitter & shared admission cooldown", () => {
  test("retryWaitJitterSpreadMs scales at +25% capped at +5000ms", () => {
    assert.equal(retryWaitJitterSpreadMs(0), 0);
    assert.equal(retryWaitJitterSpreadMs(-100), 0);
    assert.equal(retryWaitJitterSpreadMs(Number.NaN), 0);
    assert.equal(retryWaitJitterSpreadMs(4_000), 1_000);
    assert.equal(retryWaitJitterSpreadMs(20_000), 5_000);
    assert.equal(retryWaitJitterSpreadMs(120_000), 5_000);
  });

  test("calculateRetryDelay applies strictly positive bounded jitter to Retry-After when jitter is enabled", () => {
    // Exact when jitter is false
    assert.equal(calculateRetryDelay({ ...DEFAULT_RETRY, jitter: false }, 1, 8_000), 8_000);

    const originalRandom = Math.random;
    try {
      Math.random = () => 0;
      assert.equal(calculateRetryDelay(DEFAULT_RETRY, 1, 8_000), 8_000);

      Math.random = () => 0.5;
      assert.equal(calculateRetryDelay(DEFAULT_RETRY, 1, 8_000), 9_000);

      Math.random = () => 1;
      assert.equal(calculateRetryDelay(DEFAULT_RETRY, 1, 8_000), 10_000);
      // Capped at +5_000ms even for large Retry-After (60s -> max 65s)
      assert.equal(calculateRetryDelay(DEFAULT_RETRY, 1, 60_000), 65_000);
      // Total capped at 5 min (300_000ms)
      assert.equal(calculateRetryDelay(DEFAULT_RETRY, 1, 298_000), 300_000);
    } finally {
      Math.random = originalRandom;
    }
  });

  test("shared admission retry cooldown coordinates concurrent callers per (providerId, modelId) bucket with positive jitter", () => {
    const now = 1_000_000;
    recordSharedAdmissionRetryCooldown({
      providerId: "anthropic",
      modelId: "claude-sonnet-4-5",
      delayMs: 12_000,
      nowMs: now,
    });

    // Same bucket sees remaining cooldown; other model bucket stays unaffected
    assert.equal(
      readSharedAdmissionRetryCooldownMs({
        providerId: "anthropic",
        modelId: "claude-sonnet-4-5",
        nowMs: now + 2_000,
      }),
      10_000,
    );
    assert.equal(
      readSharedAdmissionRetryCooldownMs({
        providerId: "anthropic",
        modelId: "claude-opus-4-5",
        nowMs: now + 2_000,
      }),
      0,
    );

    const originalRandom = Math.random;
    try {
      Math.random = () => 1;
      // Backoff (2s) < shared cooldown (10s): extends to 10s + 25% positive jitter (2.5s) = 12.5s
      const extended = retryDelayWithAdmissionCooldown({
        backoffMs: 2_000,
        jitter: true,
        statusContext: { providerId: ANTHROPIC_PROVIDER, modelId: ANTHROPIC_MODEL },
        nowMs: now + 2_000,
      });
      assert.equal(extended.admissionCooldownMs, 10_000);
      assert.equal(extended.backoffMs, 2_000);
      assert.equal(extended.delayMs, 12_500);

      // Port cooldown > shared cooldown wins
      const portLonger = retryDelayWithAdmissionCooldown({
        admission: {
          acquire: async () => ({ publish: () => {}, release: () => {} }),
          retryCooldownMs: () => 20_000,
        },
        backoffMs: 2_000,
        jitter: false,
        statusContext: { providerId: ANTHROPIC_PROVIDER, modelId: ANTHROPIC_MODEL },
        nowMs: now + 2_000,
      });
      assert.equal(portLonger.admissionCooldownMs, 20_000);
      assert.equal(portLonger.delayMs, 20_000);

      // When local backoff already exceeds cooldown, no extra jitter is stacked
      const localLonger = retryDelayWithAdmissionCooldown({
        backoffMs: 15_000,
        jitter: true,
        statusContext: { providerId: ANTHROPIC_PROVIDER, modelId: ANTHROPIC_MODEL },
        nowMs: now + 2_000,
      });
      assert.equal(localLonger.delayMs, 15_000);
    } finally {
      Math.random = originalRandom;
    }

    // Expired bucket returns 0
    assert.equal(
      readSharedAdmissionRetryCooldownMs({
        providerId: "anthropic",
        modelId: "claude-sonnet-4-5",
        nowMs: now + 13_000,
      }),
      0,
    );

    // applyAdmissionRetryCooldown caps at 5 minutes
    assert.equal(applyAdmissionRetryCooldown(1_000, 999_999), 300_000);
    assert.equal(applyAdmissionRetryCooldown(1_000, 0), 1_000);

    // Existing providerRateLimitResetDelayMs remains intact
    const resetDelay = providerRateLimitResetDelayMs({
      providerId: "anthropic",
      statusCode: 429,
      responseHeaders: { "retry-after": "15" },
      nowMs: now,
    });
    assert.equal(resetDelay, 15_000);
  });
});
