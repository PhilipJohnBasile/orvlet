// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/contextAndReasoningLanding.wave4.test.ts
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  InMemorySessionEventStore,
  createMessageId,
  createPartId,
  createSessionId,
  createTraceId,
  createTurnId,
  type Model,
  type ModelRequest,
  type ModelTextResult,
  type SessionId,
} from "@orvlet/contracts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { NodeSkillAdapter } from "../../adapters/src/skills/index.ts";
import { AgentRuntime } from "../src/runtime/agent-runtime.ts";
import {
  MessageHistoryImpl,
  OUTPUT_TOKEN_CONTINUATION_SOURCE,
  buildAssistantEntries,
  type RuntimeMessageEntry,
} from "../src/agent/message-history.ts";
import { buildProviderRequestMessages } from "../src/runtime/helpers/provider-request-messages.ts";
import { hydrateMessageHistoryFromSession } from "../src/agent/session-history-hydrator.ts";
import { handleModelStepFailure } from "../src/runtime/methods/model-step-failure.ts";
import {
  DEFAULT_MAX_OUTPUT_TOKEN_CONTINUATIONS,
  HIGH_REASONING_MAX_OUTPUT_TOKEN_CONTINUATIONS,
  MIN_STEP_DOWN_THINKING_BUDGET_TOKENS,
  OUTPUT_TOKEN_CONTINUE_PROMPT,
  OUTPUT_TOKEN_LIMIT_ERROR_MESSAGE,
  REASONING_TRUNCATED_CONTINUE_PROMPT,
  appendOutputTokenContinuation,
  classifyOutputTokenContinuation,
  completeOutputTokenRecovery,
  isReasoningOnlyTruncation,
  resolveContinuationReasoningStepDown,
  resolveMaxOutputTokenContinuations,
  resolveOutputTokenContinuationReasoningLevel,
  restoreOutputTokenRecoveryModel,
} from "../src/runtime/methods/turn-output-token-continuation.ts";
import {
  HIGH_UTILIZATION_SAFETY_THRESHOLD,
  NEAR_WINDOW_MAX_SAFETY_MARGIN_TOKENS,
  resolveContextWindowBudgetDiagnostics,
  resolveModelStepMaxOutputTokens,
} from "../src/runtime/methods/model-token-limits.ts";
import {
  CONTEXT_COMPOSITION_CATEGORY_IDS,
  CONTEXT_COMPOSITION_MAX_ITEMS,
  CONTEXT_COMPOSITION_MAX_ITEM_NAME_CHARS,
  classifyContextComposition,
  contextCompositionUsageSource,
  previewDraftContextComposition,
  projectContextCompositionToUsageSources,
  resolveAuthoritativeContextTokens,
  toContextCompositionCategories,
} from "../src/runtime/context-composition/classifier.ts";
import type { AgentRuntimeInternal } from "../src/runtime/internal.ts";
import type { RegularTurnLoopState } from "../src/runtime/methods/turn-loop-state.ts";

// ── 1. Thinking-only max_tokens exhaustion landing ──

test("isReasoningOnlyTruncation detects reasoning-only length/loop-guard exhaustion and excludes visible answers or tool calls", () => {
  assert.equal(
    isReasoningOnlyTruncation({
      finishReason: "length",
      text: "",
      toolCallCount: 0,
      reasoning: [{ text: "Let me think through step 1, step 2..." }],
    }),
    true,
  );
  assert.equal(
    isReasoningOnlyTruncation({
      finishReason: "other",
      rawFinishReason: "reasoning_loop_guard",
      text: "",
      toolCallCount: 0,
    }),
    true,
  );
  assert.equal(
    isReasoningOnlyTruncation({
      finishReason: "length",
      text: "   ",
      toolCallCount: 0,
      reasoningTokens: 8_192,
    }),
    true,
  );
  // Visible answer present -> normal mid-answer continuation, not reasoning-only.
  assert.equal(
    isReasoningOnlyTruncation({
      finishReason: "length",
      text: "Here is part 1 of the answer",
      toolCallCount: 0,
      reasoning: [{ text: "thought" }],
    }),
    false,
  );
  // Tool call present -> not truncated without output.
  assert.equal(
    isReasoningOnlyTruncation({
      finishReason: "length",
      text: "",
      toolCallCount: 1,
      reasoning: [{ text: "thought" }],
    }),
    false,
  );
  // Completely empty without reasoning -> suspicious empty, not reasoning-only.
  assert.equal(
    isReasoningOnlyTruncation({
      finishReason: "length",
      text: "",
      toolCallCount: 0,
    }),
    false,
  );
});

test("continuation budget scales 3 default -> 5 for high/max reasoning turns and steps down effort + thinking budget monotonically", () => {
  assert.equal(DEFAULT_MAX_OUTPUT_TOKEN_CONTINUATIONS, 3);
  assert.equal(HIGH_REASONING_MAX_OUTPUT_TOKEN_CONTINUATIONS, 5);
  assert.equal(resolveMaxOutputTokenContinuations(), 3);
  assert.equal(resolveMaxOutputTokenContinuations({ reasoningLevel: "medium" }), 3);
  assert.equal(resolveMaxOutputTokenContinuations({ reasoningLevel: "high" }), 5);
  assert.equal(resolveMaxOutputTokenContinuations({ reasoningLevel: "max" }), 5);
  assert.equal(resolveMaxOutputTokenContinuations({ reasoningLevel: "xhigh" }), 5);
  assert.equal(resolveMaxOutputTokenContinuations({ reasoningLevel: "max", allowStepDown: false }), 3);

  assert.equal(
    classifyOutputTokenContinuation({
      finishReason: "length",
      rawFinishReason: "max_tokens",
      toolCallCount: 0,
      continuationCount: 3,
    }),
    "exhausted",
  );
  assert.equal(
    classifyOutputTokenContinuation({
      finishReason: "length",
      rawFinishReason: "reasoning_loop_guard",
      toolCallCount: 0,
      continuationCount: 4,
      reasoningLevel: "high",
      reasoningOnlyTruncation: true,
    }),
    "continue",
  );
  assert.equal(
    classifyOutputTokenContinuation({
      finishReason: "length",
      rawFinishReason: "reasoning_loop_guard",
      toolCallCount: 0,
      continuationCount: 5,
      reasoningLevel: "high",
      reasoningOnlyTruncation: true,
    }),
    "exhausted",
  );

  // Step-down ladder from max + 32,000 thinking budget.
  const step1 = resolveContinuationReasoningStepDown({
    continuationCount: 0,
    reasoningLevel: "max",
    thinkingBudgetTokens: 32_000,
    reasoningOnlyTruncation: true,
  });
  const step2 = resolveContinuationReasoningStepDown({
    continuationCount: 1,
    reasoningLevel: "max",
    thinkingBudgetTokens: 32_000,
    reasoningOnlyTruncation: true,
  });
  const step3 = resolveContinuationReasoningStepDown({
    continuationCount: 2,
    reasoningLevel: "max",
    thinkingBudgetTokens: 32_000,
    reasoningOnlyTruncation: true,
  });
  const step5 = resolveContinuationReasoningStepDown({
    continuationCount: 4,
    reasoningLevel: "max",
    thinkingBudgetTokens: 32_000,
    reasoningOnlyTruncation: true,
  });

  assert.equal(step1.nextReasoningLevel, "high");
  assert.equal(step1.nextThinkingBudgetTokens, 16_000);
  assert.equal(step2.nextReasoningLevel, "medium");
  assert.equal(step2.nextThinkingBudgetTokens, 8_000);
  assert.equal(step3.nextReasoningLevel, "low");
  assert.equal(step3.nextThinkingBudgetTokens, 4_000);
  assert.equal(step5.nextReasoningLevel, "minimal");
  assert.equal(step5.nextThinkingBudgetTokens, MIN_STEP_DOWN_THINKING_BUDGET_TOKENS);
});

test("appendOutputTokenContinuation emits conclusion-framed prompt, records step-down metadata, rebinds model effort, and cold-resumes byte-identically", async () => {
  const sessionId = createSessionId();
  const traceContext = { traceId: createTraceId(), sessionId };
  const history = new MessageHistoryImpl();
  const messages: Array<{ info: Record<string, unknown>; parts: Array<Record<string, unknown>> }> = [];
  const byId = new Map<string, { info: Record<string, unknown>; parts: Array<Record<string, unknown>> }>();

  const userMsgId = createMessageId();
  const partialAssistantId = createMessageId();
  const created = Date.now();

  history.addUser("Analyze the memory leak and fix it", { source: "real_user" });
  history.addEntries(
    buildAssistantEntries({
      blocks: [
        {
          kind: "content",
          block: { type: "reasoning", text: "Deep marathon analysis that hit max_tokens...", blockIndex: 0 },
        },
      ],
      model: { providerId: "remote-glm" as never, modelId: "glm-5.4" as never },
      tokens: { input: 100, output: 16_000, reasoning: 16_000, total: 16_100, cache: { read: 0, write: 0 } },
    }),
  );

  const saveMessage = async (info: Record<string, unknown>) => {
    const rec = { info, parts: [] };
    byId.set(String(info.id), rec);
    messages.push(rec);
  };
  const savePart = async (part: Record<string, unknown>) => {
    byId.get(String(part.messageID))?.parts.push(part);
  };
  await saveMessage({ id: userMsgId, sessionID: sessionId, role: "user", time: { created }, agent: "orvlet-agent" });
  await savePart({ id: createPartId(), sessionID: sessionId, messageID: userMsgId, type: "text", text: "Analyze the memory leak and fix it" });
  await saveMessage({
    id: partialAssistantId,
    sessionID: sessionId,
    role: "assistant",
    parentID: userMsgId,
    time: { created: created + 1 },
    providerId: "remote-glm",
    modelId: "glm-5.4",
    mode: "build",
    agent: "orvlet-agent",
    path: { cwd: "/tmp", root: "/tmp" },
    cost: 0,
    tokens: { total: 16_100, input: 100, output: 16_000, reasoning: 16_000, cache: { read: 0, write: 0 } },
    finish: "length",
  });
  await savePart({
    id: createPartId(),
    sessionID: sessionId,
    messageID: partialAssistantId,
    type: "reasoning",
    text: "Deep marathon analysis that hit max_tokens...",
    blockIndex: 0,
  });

  const makeModel = (reasoningLevel: string): Model =>
    ({
      providerId: "remote-glm",
      modelId: "glm-5.4",
      properties: { contextWindow: 1_000_000 },
      optionSpecs: { reasoningLevel: { values: ["off", "low", "medium", "high", "max"] }, maxOutputTokens: { max: 64_000 } },
      options: { reasoningLevel },
      bind(next?: { reasoningLevel?: string }) {
        return makeModel(next?.reasoningLevel ?? reasoningLevel);
      },
    }) as unknown as Model;

  const runtime = {
    sessionId,
    config: { agentName: "orvlet-agent", systemPrompt: "You are Orvlet." },
    messageHistory: history,
    latestConversationMessageId: partialAssistantId,
    sessionStore: { saveMessage, savePart },
    persistMessage: saveMessage,
    persistPart: savePart,
    getSessionModelSelection: () => ({ providerId: "remote-glm", modelId: "glm-5.4" }),
    getTools: () => [],
  } as unknown as AgentRuntimeInternal;

  const state = {
    model: makeModel("max"),
    modelResponse: "",
    turnRequestState: {
      entries: history.toRuntimeEntries(),
      outputTokenContinuationCount: 0,
    },
    turnTraceContext: { ...traceContext, turnId: createTurnId() },
  } as unknown as RegularTurnLoopState;

  const appended = await appendOutputTokenContinuation(runtime, state);
  assert.equal(runtime.latestConversationMessageId, partialAssistantId);
  assert.equal(state.turnRequestState.outputTokenContinuationCount, 1);
  assert.equal(appended.kind, undefined);
  assert.equal(appended.metadata?.source, OUTPUT_TOKEN_CONTINUATION_SOURCE);
  assert.equal((appended as { message: { content: string } }).message.content, REASONING_TRUNCATED_CONTINUE_PROMPT);
  // Model was stepped down from max -> high automatically for the landing retry.
  assert.equal(state.model.options.reasoningLevel, "high");
  assert.equal(state.turnRequestState.initialOutputReasoningLevel, "max");
  completeOutputTokenRecovery(state.turnRequestState);
  assert.equal(state.turnRequestState.initialOutputReasoningLevel, undefined);
  assert.equal(state.turnRequestState.outputTokenContinuationCount, 0);

  const persistedContinue = messages[2]!;
  assert.equal(persistedContinue.info.visibility, "model-only");
  const meta = persistedContinue.info.metadata as Record<string, unknown>;
  assert.equal(meta.reasoningOnlyTruncation, true);
  assert.equal((meta.reasoningStepDown as { nextReasoningLevel: string }).nextReasoningLevel, "high");

  // Cold resume matches live projection byte-identically.
  const coldHistory = new MessageHistoryImpl();
  await hydrateMessageHistoryFromSession({ history: coldHistory, messages: messages as never });
  assert.deepEqual(
    buildProviderRequestMessages({ entries: coldHistory.toRuntimeEntries() }).messages,
    buildProviderRequestMessages({ entries: history.toRuntimeEntries() }).messages,
  );

  // Contrast: visible text truncation still uses the standard OUTPUT_TOKEN_CONTINUE_PROMPT.
  const textState = {
    entries: [
      { message: { role: "user" as const, content: "Write docs" }, metadata: { source: "real_user" as const } },
      { message: { role: "assistant" as const, content: "Section 1 partial text" } },
    ] as RuntimeMessageEntry[],
    outputTokenContinuationCount: 0,
  };
  appendOutputTokenContinuation(textState);
  assert.equal(
    (textState.entries.at(-1) as { message: { content: string } }).message.content,
    OUTPUT_TOKEN_CONTINUE_PROMPT,
  );
});

// ── 2. 1M near-window guard in model-token-limits.ts ──

test("resolveModelStepMaxOutputTokens applies conservative safety margin and reasoning headroom above 88% on 1M windows", () => {
  assert.equal(HIGH_UTILIZATION_SAFETY_THRESHOLD, 0.88);
  assert.equal(NEAR_WINDOW_MAX_SAFETY_MARGIN_TOKENS, 40_000);

  // Healthy utilization (50% of 1M): preserves full 64K baseline.
  const healthy = resolveContextWindowBudgetDiagnostics({
    baselineMaxOutputTokens: 64_000,
    contextWindow: 1_000_000,
    estimatedCurrentUsage: 500_000,
    modelContextBudgetStrategy: "preflight-v1",
  });
  assert.equal(healthy.nearWindowBoundary, false);
  assert.equal(healthy.safetyMarginTokens, 1_000);
  assert.equal(healthy.maxOutputTokens, 64_000);

  // High utilization (92% of 1M, unanchored heuristic): applies 40K (4%) safety margin so
  // ceil(chars/3) under-estimation on dense code/CJK cannot overflow.
  const unanchoredHigh = resolveContextWindowBudgetDiagnostics({
    baselineMaxOutputTokens: 64_000,
    contextWindow: 1_000_000,
    estimatedCurrentUsage: 920_000,
    modelContextBudgetStrategy: "preflight-v1",
    reasoningBudgetHeadroomTokens: 48_000,
  });
  assert.equal(unanchoredHigh.nearWindowBoundary, true);
  assert.equal(unanchoredHigh.safetyMarginTokens, 40_000);
  assert.equal(unanchoredHigh.maxOutputTokens, 40_000);
  assert.equal(unanchoredHigh.answerReserveTokens, 4_096);
  assert.equal(unanchoredHigh.recommendedReasoningBudgetTokens, 35_904);

  // Provider-anchored usage at 92% uses tighter 1.5% (15K) margin -> preserves full 64K baseline.
  const anchoredHigh = resolveContextWindowBudgetDiagnostics({
    baselineMaxOutputTokens: 64_000,
    contextWindow: 1_000_000,
    estimatedCurrentUsage: 920_000,
    modelContextBudgetStrategy: "preflight-v1",
    providerUsageAnchored: true,
  });
  assert.equal(anchoredHigh.safetyMarginTokens, 15_000);
  assert.equal(anchoredHigh.maxOutputTokens, 64_000);

  // Near-full 97% of 1M clamps smoothly to conservative floor instead of jumping back to 64K.
  const nearFull = resolveModelStepMaxOutputTokens({
    baselineMaxOutputTokens: 64_000,
    contextWindow: 1_000_000,
    estimatedCurrentUsage: 970_000,
    modelContextBudgetStrategy: "preflight-v1",
  });
  assert.ok(nearFull >= 1_024 && nearFull <= 4_096, `expected clamped floor in [1024, 4096], got ${nearFull}`);
});

// ── 3. 1M-context classifier scaling, media category, and provider_usage precedence ──

test("classifier scales bounds to 200 items / 512 chars, separates multimodal media blocks, and gives provider_usage precedence", () => {
  assert.equal(CONTEXT_COMPOSITION_MAX_ITEMS, 200);
  assert.equal(CONTEXT_COMPOSITION_MAX_ITEM_NAME_CHARS, 512);
  assert.ok(CONTEXT_COMPOSITION_CATEGORY_IDS.includes("media"));
  assert.equal(contextCompositionUsageSource("media"), "messages");

  // 250 items with 600-char names cap at 200 items and 512-char wire-safe truncated names.
  const wire = toContextCompositionCategories({
    categories: [
      {
        id: "mcp_tool_schemas",
        chars: 100_000,
        tokens: 25_000,
        items: Array.from({ length: 250 }, (_, i) => ({
          name: `mcp__workspace__${"segment_".repeat(80)}${i}`,
          chars: 400,
          tokens: i + 1,
        })),
      },
    ],
  });
  assert.equal(wire[0]!.items?.length, 200);
  assert.equal(wire[0]!.items![0]!.tokens, 250);
  assert.equal(wire[0]!.items![0]!.name.length, 512);
  assert.ok(wire[0]!.items![0]!.name.endsWith("…"));

  // Multimodal image, video, and PDF file attachments land in first-class "media" category.
  const breakdown = classifyContextComposition({
    sections: [],
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "Compare this UI mockup, screen recording, and spec PDF." },
          {
            type: "image",
            mediaType: "image/png",
            dataUrl: `data:image/png;base64,${"A".repeat(40_000)}`,
            detail: "high",
            source: { id: "img-1", kind: "local_file", path: "mockup.png" },
          },
          {
            type: "video",
            mediaType: "video/mp4",
            dataUrl: "",
            source: { id: "vid-1", kind: "local_file", path: "walkthrough.mp4", sizeBytes: 4_096_000 },
          },
          {
            type: "file",
            mediaType: "application/pdf",
            name: "architecture.pdf",
            source: { id: "pdf-1", kind: "local_file", path: "architecture.pdf", sizeBytes: 600_000 },
          },
        ],
      },
    ],
    tools: [],
  });
  const byId = new Map(breakdown.categories.map((c) => [c.id, c]));
  const media = byId.get("media")!;
  assert.equal(media.items.length, 3);
  assert.ok(media.tokens > 3_000 && media.tokens < 25_000, `expected bounded media tokens (not raw base64), got ${media.tokens}`);
  assert.ok(media.items.some((item) => item.name === "image:mockup.png"));
  assert.ok(media.items.some((item) => item.name === "video:walkthrough.mp4"));
  assert.ok(media.items.some((item) => item.name === "pdf:architecture.pdf"));
  // Companion text remains in messages without raw base64 pollution.
  assert.ok((byId.get("messages")?.tokens ?? 0) > 0 && (byId.get("messages")?.tokens ?? 0) < 100);

  // Coarse projection folds media cleanly into messages.
  const coarse = new Map(projectContextCompositionToUsageSources(breakdown).map((s) => [s.source, s.tokens]));
  assert.equal(coarse.get("messages"), media.tokens + (byId.get("messages")?.tokens ?? 0));

  // provider_usage takes precedence over local heuristics (both direct and entry-anchored).
  const direct = resolveAuthoritativeContextTokens({
    estimatedTokens: 12_000,
    providerUsage: { inputTokens: 880_000, outputTokens: 2_000, totalTokens: 882_000 },
  });
  assert.equal(direct.tokenMethod, "provider_usage");
  assert.equal(direct.usedTokens, 880_000);
  assert.equal(direct.providerUsageTokens, 880_000);

  const anchoredEntries: RuntimeMessageEntry[] = [
    { message: { role: "user", content: "Initial task" }, metadata: { source: "real_user" } },
    {
      message: { role: "assistant", content: "Done with step 1" },
      tokens: { input: 950_000, output: 10_000, reasoning: 2_000, total: 960_000, cache: { read: 0, write: 0 } },
    },
    { message: { role: "user", content: "Follow up" }, metadata: { source: "real_user" } },
  ];
  const preview = previewDraftContextComposition({
    sessionId: "sess-1m" as SessionId,
    model: { providerId: "remote-glm", modelId: "glm-5.4", contextWindow: 1_000_000 },
    sections: [],
    entries: anchoredEntries,
    tools: [],
  });
  assert.equal(preview.tokenMethod, "provider_usage");
  assert.ok(preview.usedTokens >= 960_000, `expected anchored provider_usage >= 960K, got ${preview.usedTokens}`);
  assert.equal(preview.headroom.headroomState, "critical");
  assert.equal(preview.headroom.shouldTriggerCompaction, true);
  assert.ok(preview.estimatedTokens < 1_000, "heuristic breakdown still reported separately");
});

// ── 4. Row #3321: Initial-effort anchored step-down, skill-effort preservation, and original-effort restoration ──

function makeStepDownTestModel(input: {
  providerId?: string;
  modelId?: string;
  reasoningLevel?: string;
  supportedLevels?: readonly string[];
}): Model {
  const providerId = input.providerId ?? "fixture";
  const modelId = input.modelId ?? "step-model";
  const supported = input.supportedLevels ?? ["minimal", "low", "medium", "high", "max"];
  const build = (level: string | undefined): Model =>
    ({
      providerId,
      modelId,
      properties: { contextWindow: 1_000_000 },
      optionSpecs: { reasoningLevel: { values: [...supported] }, maxOutputTokens: { max: 64_000 } },
      options: level !== undefined ? { reasoningLevel: level } : {},
      bind(next?: { reasoningLevel?: string }) {
        return build(next && "reasoningLevel" in next ? next.reasoningLevel : level);
      },
    }) as unknown as Model;
  return build(input.reasoningLevel);
}

function makeDirectContinuationHarness(model: Model) {
  const sessionId = createSessionId();
  const traceContext = { traceId: createTraceId(), sessionId };
  const history = new MessageHistoryImpl();
  history.addUser("Solve a deep reasoning task", { source: "real_user" });
  const runtime = {
    sessionId,
    config: { agentName: "orvlet-agent", systemPrompt: "You are Orvlet." },
    messageHistory: history,
    getSessionModelSelection: () => ({ providerId: model.providerId, modelId: model.modelId }),
    getTools: () => [],
  } as unknown as AgentRuntimeInternal;
  const state = {
    model,
    modelResponse: "",
    turnRequestState: { entries: history.toRuntimeEntries(), outputTokenContinuationCount: 0 },
    turnTraceContext: { ...traceContext, turnId: createTurnId() },
  } as unknown as RegularTurnLoopState;
  const pushReasoningAssistant = (index: number) => {
    const entry = buildAssistantEntries({
      blocks: [{ kind: "content", block: { type: "reasoning", text: `cut #${index}`, blockIndex: 0 } }],
      model: { providerId: model.providerId, modelId: model.modelId },
    });
    history.addEntries(entry);
    state.turnRequestState.entries = [...state.turnRequestState.entries, ...entry];
  };
  return { runtime, state, pushReasoningAssistant };
}

test("sequential continuation step-down anchors on initial effort (high->medium->low->minimal, max->high->medium->low->minimal) and restores original effort", async () => {
  // High on 5-tier model: must NOT jump high -> medium -> minimal.
  const highHarness = makeDirectContinuationHarness(
    makeStepDownTestModel({ reasoningLevel: "high", supportedLevels: ["minimal", "low", "medium", "high", "max"] }),
  );
  const highLevels: Array<string | undefined> = [highHarness.state.model.options.reasoningLevel];
  for (let i = 1; i <= 5; i += 1) {
    highHarness.pushReasoningAssistant(i);
    await appendOutputTokenContinuation(highHarness.runtime, highHarness.state, { rawFinishReason: "max_tokens" });
    highLevels.push(highHarness.state.model.options.reasoningLevel);
  }
  assert.deepEqual(highLevels, ["high", "medium", "low", "minimal", "minimal", "minimal"]);
  assert.equal(resolveOutputTokenContinuationReasoningLevel(highHarness.state), "high");
  completeOutputTokenRecovery(highHarness.state);
  assert.equal(highHarness.state.model.options.reasoningLevel, "high");
  assert.equal(highHarness.state.turnRequestState.outputTokenContinuationCount, 0);
  assert.equal(highHarness.state.turnRequestState.initialOutputReasoningLevel, undefined);

  // High on claude-opus-5 ladder (no "minimal"): must reach "low" instead of stalling at "medium".
  const opus5Harness = makeDirectContinuationHarness(
    makeStepDownTestModel({ reasoningLevel: "high", supportedLevels: ["low", "medium", "high", "xhigh", "max"] }),
  );
  const opus5Levels: Array<string | undefined> = [opus5Harness.state.model.options.reasoningLevel];
  for (let i = 1; i <= 5; i += 1) {
    opus5Harness.pushReasoningAssistant(i);
    await appendOutputTokenContinuation(opus5Harness.runtime, opus5Harness.state, { rawFinishReason: "max_tokens" });
    opus5Levels.push(opus5Harness.state.model.options.reasoningLevel);
  }
  assert.deepEqual(opus5Levels, ["high", "medium", "low", "low", "low", "low"]);
  completeOutputTokenRecovery(opus5Harness.state);
  assert.equal(opus5Harness.state.model.options.reasoningLevel, "high");

  // Max on 5-tier model: must NOT jump max -> high -> low.
  const maxHarness = makeDirectContinuationHarness(
    makeStepDownTestModel({ reasoningLevel: "max", supportedLevels: ["minimal", "low", "medium", "high", "max"] }),
  );
  const maxLevels: Array<string | undefined> = [maxHarness.state.model.options.reasoningLevel];
  for (let i = 1; i <= 5; i += 1) {
    maxHarness.pushReasoningAssistant(i);
    await appendOutputTokenContinuation(maxHarness.runtime, maxHarness.state, { rawFinishReason: "max_tokens" });
    maxLevels.push(maxHarness.state.model.options.reasoningLevel);
  }
  assert.deepEqual(maxLevels, ["max", "high", "medium", "low", "minimal", "minimal"]);
  completeOutputTokenRecovery(maxHarness.state);
  assert.equal(maxHarness.state.model.options.reasoningLevel, "max");

  // Unset initial reasoningLevel: must step undefined -> medium -> low (not minimal), preserve lower cap 3, and restore undefined.
  const unsetHarness = makeDirectContinuationHarness(
    makeStepDownTestModel({ reasoningLevel: undefined, supportedLevels: ["minimal", "low", "medium", "high"] }),
  );
  const unsetLevels: Array<string | undefined> = [unsetHarness.state.model.options.reasoningLevel];
  for (let i = 1; i <= 2; i += 1) {
    unsetHarness.pushReasoningAssistant(i);
    await appendOutputTokenContinuation(unsetHarness.runtime, unsetHarness.state, { rawFinishReason: "max_tokens" });
    unsetLevels.push(unsetHarness.state.model.options.reasoningLevel);
  }
  assert.deepEqual(unsetLevels, [undefined, "medium", "low"]);
  assert.equal(resolveOutputTokenContinuationReasoningLevel(unsetHarness.state), undefined);
  assert.equal(resolveMaxOutputTokenContinuations({ reasoningLevel: resolveOutputTokenContinuationReasoningLevel(unsetHarness.state) }), 3);
  completeOutputTokenRecovery(unsetHarness.state);
  assert.equal(unsetHarness.state.model.options.reasoningLevel, undefined);

  // Stream-failure path (`completeOutputTokenRecovery(turnRequestState)` + loop-top `restoreOutputTokenRecoveryModel`).
  const streamFailureHarness = makeDirectContinuationHarness(makeStepDownTestModel({ reasoningLevel: "high" }));
  streamFailureHarness.pushReasoningAssistant(1);
  await appendOutputTokenContinuation(streamFailureHarness.runtime, streamFailureHarness.state, { rawFinishReason: "max_tokens" });
  assert.equal(streamFailureHarness.state.model.options.reasoningLevel, "medium");
  completeOutputTokenRecovery(streamFailureHarness.state.turnRequestState);
  assert.equal(streamFailureHarness.state.turnRequestState.outputTokenContinuationCount, 0);
  restoreOutputTokenRecoveryModel(streamFailureHarness.state);
  assert.equal(streamFailureHarness.state.model.options.reasoningLevel, "high");

  // Switching to a different model during recovery must not overwrite the fallback model's effort on restore.
  const fallbackHarness = makeDirectContinuationHarness(makeStepDownTestModel({ providerId: "p1", modelId: "m1", reasoningLevel: "high" }));
  fallbackHarness.pushReasoningAssistant(1);
  await appendOutputTokenContinuation(fallbackHarness.runtime, fallbackHarness.state, { rawFinishReason: "max_tokens" });
  fallbackHarness.state.model = makeStepDownTestModel({ providerId: "p2", modelId: "m2", reasoningLevel: "low" });
  completeOutputTokenRecovery(fallbackHarness.state);
  assert.equal(fallbackHarness.state.model.options.reasoningLevel, "low");

  // Off/disabled/none reasoning never steps UP into thinking levels.
  const disabledHarness = makeDirectContinuationHarness(
    makeStepDownTestModel({ reasoningLevel: "disabled", supportedLevels: ["disabled", "minimal", "low", "medium", "high"] }),
  );
  disabledHarness.pushReasoningAssistant(1);
  await appendOutputTokenContinuation(disabledHarness.runtime, disabledHarness.state, { rawFinishReason: "reasoning_loop_guard" });
  assert.equal(disabledHarness.state.model.options.reasoningLevel, "disabled");
});

async function createRuntimeEffortHarness(
  t: TestContext,
  options: {
    initialEffort?: string;
    supportedLevels: readonly string[];
    skillFrontmatter?: string;
    subagents?: boolean;
    onRequest: (ctx: {
      callIndex: number;
      effort: string | undefined;
      messagesJson: string;
      isChild: boolean;
    }) => ModelTextResult;
  },
) {
  const temporary = await mkdtemp(join(tmpdir(), "orvlet-effort-recovery-"));
  const workspace = await realpath(temporary);
  t.after(() => rm(temporary, { recursive: true, force: true }));
  await writeFile(join(workspace, "note.txt"), "hello-from-note");
  if (options.skillFrontmatter !== undefined) {
    await mkdir(join(workspace, ".agents", "skills", "careful"), { recursive: true });
    await writeFile(
      join(workspace, ".agents", "skills", "careful", "SKILL.md"),
      `---\nname: careful\ndescription: Careful skill.\n${options.skillFrontmatter}---\n\nWork carefully.\n`,
    );
  }
  const parentEfforts: Array<string | undefined> = [];
  const childEfforts: Array<string | undefined> = [];
  const lastPrompts: string[] = [];
  let callIndex = 0;

  function createModel(level: string | undefined): Model {
    const respond = (request: ModelRequest): ModelTextResult => {
      const messagesJson = JSON.stringify(request.messages);
      const isChild = messagesJson.includes("CHILD_RECOVERY_TASK") && !messagesJson.includes("toolCalls");
      if (isChild) childEfforts.push(level);
      else parentEfforts.push(level);
      const lastMsg = request.messages.at(-1);
      lastPrompts.push(typeof lastMsg?.content === "string" ? lastMsg.content : JSON.stringify(lastMsg?.content ?? ""));
      return options.onRequest({ callIndex: callIndex++, effort: level, messagesJson, isChild });
    };
    return {
      providerId: "fixture",
      modelId: "effort-recovery",
      options: level !== undefined ? { reasoningLevel: level } : {},
      promptProfile: "full",
      properties: {
        contextWindow: 131_072,
        supportsToolCall: true,
        supportsMidConversationSystem: true,
        inputFormat: { supportsImage: false },
        outputFormat: {},
      },
      optionSpecs: {
        maxOutputTokens: { max: 16_384 },
        reasoningLevel: { values: [...options.supportedLevels] },
      },
      bind: (bound?: { reasoningLevel?: string }) =>
        createModel(bound && "reasoningLevel" in bound ? bound.reasoningLevel : level),
      async generateText(request: ModelRequest) {
        return respond(request);
      },
      async *streamText(request: ModelRequest) {
        const result = respond(request);
        if (result.text) yield { type: "text_delta", text: result.text };
        yield { type: "finish", finishReason: result.finishReason, usage: result.usage };
      },
    } as unknown as Model;
  }

  const runtime = new AgentRuntime(
    `effort-recovery-${Math.random().toString(36).slice(2)}` as SessionId,
    {
      mcp: { enabled: false },
      workingDirectory: workspace,
      promptProfile: "full",
      modelSelection: {
        providerId: "fixture",
        modelId: "effort-recovery",
        ...(options.initialEffort !== undefined ? { options: { reasoningLevel: options.initialEffort } } : {}),
      },
      modelStreaming: "off",
      streamingToolExecution: "off",
      mode: "full",
      ...(options.subagents
        ? {
            subagents: {
              enabled: true,
              maxTurns: 4,
              maxDepth: 1,
              profiles: [{ name: "helper", description: "Inherits parent effort.", systemPrompt: "Help.", source: "user" }],
            },
          }
        : {}),
    } as never,
    {
      eventStore: new InMemorySessionEventStore(),
      modelFactory: ({ selection }: { selection: { options?: { reasoningLevel?: string } } }) =>
        createModel(selection.options?.reasoningLevel ?? options.initialEffort),
      modelCatalogPort: {
        listModels: () => [
          { providerId: "fixture", modelId: "effort-recovery", reasoningLevels: [...options.supportedLevels], current: true },
        ],
      },
      fileSystemPort: new NodeFileSystemAdapter(),
      ...(options.skillFrontmatter !== undefined
        ? { skillPort: new NodeSkillAdapter({ homeDirectory: join(workspace, "home") }) }
        : {}),
      permissionBroker: { requestPermission: async () => ({ decision: "allow", reason: "fixture" }) },
    } as never,
  );
  t.after(() => runtime.beginShutdown());
  return { runtime, workspace, parentEfforts, childEfforts, lastPrompts };
}

test("AgentRuntime loop preserves cap 5 for high/max, lower cap 3 for medium, and steps down linearly without skipping levels", { timeout: 60_000 }, async (t) => {
  // 1. High starting effort on 5-tier model: 5 cuts then land -> exact ladder high->medium->low->minimal->minimal->minimal.
  let highCuts = 5;
  const highRun = await createRuntimeEffortHarness(t, {
    initialEffort: "high",
    supportedLevels: ["minimal", "low", "medium", "high", "max"],
    onRequest: () => {
      if (highCuts > 0) {
        highCuts -= 1;
        return {
          text: "",
          reasoning: [{ type: "reasoning", text: `high thought ${5 - highCuts}`, blockIndex: 0 }],
          finishReason: "length",
          providerMetadata: { rawFinishReason: "max_tokens" },
          usage: { inputTokens: 20, outputTokens: 100, reasoningTokens: 100 },
        } as unknown as ModelTextResult;
      }
      return { text: "HIGH_LANDED", finishReason: "stop", usage: { inputTokens: 20, outputTokens: 10 } };
    },
  });
  const highRes = await highRun.runtime.executeTurn("Run high 5-cut recovery.");
  assert.equal(highRes.response, "HIGH_LANDED");
  assert.deepEqual(highRun.parentEfforts, ["high", "medium", "low", "minimal", "minimal", "minimal"]);

  // 2. High on claude-opus-5 ladder (no minimal): 5 cuts -> high->medium->low->low->low->low.
  let opusCuts = 5;
  const opusRun = await createRuntimeEffortHarness(t, {
    initialEffort: "high",
    supportedLevels: ["low", "medium", "high", "xhigh", "max"],
    onRequest: () => {
      if (opusCuts > 0) {
        opusCuts -= 1;
        return {
          text: "",
          reasoning: [{ type: "reasoning", text: `opus thought ${5 - opusCuts}`, blockIndex: 0 }],
          finishReason: "length",
          providerMetadata: { rawFinishReason: "max_tokens" },
          usage: { inputTokens: 20, outputTokens: 100, reasoningTokens: 100 },
        } as unknown as ModelTextResult;
      }
      return { text: "OPUS_LANDED", finishReason: "stop", usage: { inputTokens: 20, outputTokens: 10 } };
    },
  });
  const opusRes = await opusRun.runtime.executeTurn("Run opus-5 high 5-cut recovery.");
  assert.equal(opusRes.response, "OPUS_LANDED");
  assert.deepEqual(opusRun.parentEfforts, ["high", "medium", "low", "low", "low", "low"]);

  // 3. Max starting effort: 5 cuts -> max->high->medium->low->minimal->minimal (never max->high->low).
  let maxCuts = 5;
  const maxRun = await createRuntimeEffortHarness(t, {
    initialEffort: "max",
    supportedLevels: ["minimal", "low", "medium", "high", "max"],
    onRequest: () => {
      if (maxCuts > 0) {
        maxCuts -= 1;
        return {
          text: "",
          reasoning: [{ type: "reasoning", text: `max thought ${5 - maxCuts}`, blockIndex: 0 }],
          finishReason: "length",
          providerMetadata: { rawFinishReason: "max_tokens" },
          usage: { inputTokens: 20, outputTokens: 100, reasoningTokens: 100 },
        } as unknown as ModelTextResult;
      }
      return { text: "MAX_LANDED", finishReason: "stop", usage: { inputTokens: 20, outputTokens: 10 } };
    },
  });
  const maxRes = await maxRun.runtime.executeTurn("Run max 5-cut recovery.");
  assert.equal(maxRes.response, "MAX_LANDED");
  assert.deepEqual(maxRun.parentEfforts, ["max", "high", "medium", "low", "minimal", "minimal"]);

  // 4. Medium preserves lower cap of 3 continuations (exhausts on 4th cut).
  const mediumRun = await createRuntimeEffortHarness(t, {
    initialEffort: "medium",
    supportedLevels: ["minimal", "low", "medium", "high", "max"],
    onRequest: ({ callIndex }) =>
      ({
        text: "",
        reasoning: [{ type: "reasoning", text: `medium cut ${callIndex}`, blockIndex: 0 }],
        finishReason: "length",
        providerMetadata: { rawFinishReason: "max_tokens" },
        usage: { inputTokens: 20, outputTokens: 100, reasoningTokens: 100 },
      }) as unknown as ModelTextResult,
  });
  await assert.rejects(
    () => mediumRun.runtime.executeTurn("Run medium cap exhaustion."),
    (error: unknown) => error instanceof Error && error.message.includes(OUTPUT_TOKEN_LIMIT_ERROR_MESSAGE),
  );
  assert.deepEqual(mediumRun.parentEfforts, ["medium", "low", "minimal", "minimal"]);

  // 5. Hidden reasoningTokens without reasoning text blocks still triggers reasoning-only step-down.
  let hiddenCutOnce = false;
  const hiddenRun = await createRuntimeEffortHarness(t, {
    initialEffort: "high",
    supportedLevels: ["low", "medium", "high", "max"],
    onRequest: () => {
      if (!hiddenCutOnce) {
        hiddenCutOnce = true;
        return {
          text: "",
          finishReason: "length",
          providerMetadata: { rawFinishReason: "max_tokens" },
          usage: { inputTokens: 20, outputTokens: 4096, reasoningTokens: 4096 },
        } as unknown as ModelTextResult;
      }
      return { text: "HIDDEN_LANDED", finishReason: "stop", usage: { inputTokens: 20, outputTokens: 10 } };
    },
  });
  const hiddenRes = await hiddenRun.runtime.executeTurn("Hidden reasoning tokens cut.");
  assert.equal(hiddenRes.response, "HIDDEN_LANDED");
  assert.deepEqual(hiddenRun.parentEfforts, ["high", "medium"]);
  assert.ok(hiddenRun.lastPrompts[1]?.includes(REASONING_TRUNCATED_CONTINUE_PROMPT));
});

test("AgentRuntime does not let active skill effort overwrite stepped-down recovery effort and restores effort after recovery including in-turn tools", { timeout: 60_000 }, async (t) => {
  // 1. Active skill (effort: high) during recovery: must step high -> medium -> low without skill overwrite,
  //    then restore to skill's "high" after recovery lands on an in-turn Read tool call, and clean on next turn.
  let skillPhase = 0;
  const skillRun = await createRuntimeEffortHarness(t, {
    initialEffort: "low",
    supportedLevels: ["minimal", "low", "medium", "high", "max"],
    skillFrontmatter: "effort: high\n",
    onRequest: ({ messagesJson }) => {
      skillPhase += 1;
      if (skillPhase === 1) {
        return {
          text: "",
          finishReason: "tool_calls",
          usage: { inputTokens: 10, outputTokens: 5 },
          toolCalls: [{ id: "tc-skill", name: "Skill", input: { skill: "careful" } }],
        };
      }
      if (skillPhase === 2 || skillPhase === 3) {
        return {
          text: "",
          reasoning: [{ type: "reasoning", text: `skill marathon cut ${skillPhase}`, blockIndex: 0 }],
          finishReason: "length",
          providerMetadata: { rawFinishReason: "max_tokens" },
          usage: { inputTokens: 20, outputTokens: 100, reasoningTokens: 100 },
        } as unknown as ModelTextResult;
      }
      if (skillPhase === 4) {
        return {
          text: "",
          finishReason: "tool_calls",
          usage: { inputTokens: 20, outputTokens: 10 },
          toolCalls: [{ id: "tc-read", name: "Read", input: { file_path: join(skillRun.workspace, "note.txt") } }],
        };
      }
      if (skillPhase === 5) {
        assert.ok(messagesJson.includes("hello-from-note"), "Read tool result must be present before final answer");
        return { text: "SKILL_TOOL_RECOVERED", finishReason: "stop", usage: { inputTokens: 20, outputTokens: 10 } };
      }
      return { text: "NEXT_TURN_CLEAN", finishReason: "stop", usage: { inputTokens: 10, outputTokens: 5 } };
    },
  });
  const turn1 = await skillRun.runtime.executeTurn("Load careful skill then read note.txt.");
  assert.equal(turn1.response, "SKILL_TOOL_RECOVERED");
  assert.deepEqual(
    skillRun.parentEfforts,
    ["low", "high", "medium", "low", "high"],
    "skill effort must apply before recovery, NOT overwrite medium/low during recovery, and restore to high after tool recovery",
  );
  skillRun.parentEfforts.length = 0;
  const turn2 = await skillRun.runtime.executeTurn("Follow-up turn without skill.");
  assert.equal(turn2.response, "NEXT_TURN_CLEAN");
  assert.deepEqual(skillRun.parentEfforts, ["low"]);

  // 2. Without a skill: recovery lands on an in-turn Agent subagent tool call.
  //    Original effort ("high") must be restored BEFORE tool execution so BOTH the inherited subagent
  //    and the parent's post-tool request run at "high" (not the stepped-down "medium").
  let parentStep = 0;
  const subagentRun = await createRuntimeEffortHarness(t, {
    initialEffort: "high",
    supportedLevels: ["low", "medium", "high", "max"],
    subagents: true,
    onRequest: ({ isChild }) => {
      if (isChild) {
        return { text: "CHILD_DONE", finishReason: "stop", usage: { inputTokens: 10, outputTokens: 5 } };
      }
      parentStep += 1;
      if (parentStep === 1) {
        return {
          text: "",
          reasoning: [{ type: "reasoning", text: "parent cut 1", blockIndex: 0 }],
          finishReason: "length",
          providerMetadata: { rawFinishReason: "max_tokens" },
          usage: { inputTokens: 20, outputTokens: 100, reasoningTokens: 100 },
        } as unknown as ModelTextResult;
      }
      if (parentStep === 2) {
        return {
          text: "",
          finishReason: "tool_calls",
          usage: { inputTokens: 20, outputTokens: 10 },
          toolCalls: [
            {
              id: "tc-agent",
              name: "Agent",
              input: { description: "Run helper", prompt: "CHILD_RECOVERY_TASK", subagent_type: "helper" },
            },
          ],
        };
      }
      return { text: "PARENT_RESTORED_DONE", finishReason: "stop", usage: { inputTokens: 20, outputTokens: 10 } };
    },
  });
  const subRes = await subagentRun.runtime.executeTurn("Recover then delegate to helper.");
  assert.equal(subRes.response, "PARENT_RESTORED_DONE");
  assert.deepEqual(subagentRun.parentEfforts, ["high", "medium", "high"], "parent must restore high after tool-call recovery");
  assert.deepEqual(subagentRun.childEfforts, ["high"], "in-turn subagent must inherit restored high effort, not stepped-down medium");
});

test("handleModelStepFailure immediately restores full output-token recovery state when stream failure recovery accepts tools", async () => {
  const buildFailureState = async (acceptedToolCalls: number) => {
    const harness = makeDirectContinuationHarness(
      makeStepDownTestModel({ reasoningLevel: "high", supportedLevels: ["minimal", "low", "medium", "high", "max"] }),
    );
    harness.pushReasoningAssistant(1);
    await appendOutputTokenContinuation(harness.runtime, harness.state, { rawFinishReason: "max_tokens" });
    assert.equal(harness.state.model.options.reasoningLevel, "medium");
    assert.equal(harness.state.turnRequestState.outputTokenContinuationCount, 1);

    const state = harness.state as unknown as RegularTurnLoopState;
    state.events = [];
    state.toolCallCount = 0;
    state.turnAbortSignal = new AbortController().signal;

    const result = await handleModelStepFailure.call(
      harness.runtime,
      state,
      {
        messages: [],
        recordedMessages: [],
        requestEntries: state.turnRequestState.entries,
        sourceEntries: [],
        tools: [],
      },
      {
        assistantCreatedAt: Date.now(),
        assistantMessageId: createMessageId(),
        assistantPersistenceAnchor: {},
        executionContextWindow: 1_000_000,
        executionModelSelection: {
          providerId: state.model.providerId,
          modelId: state.model.modelId,
        },
        model: state.model,
        modelStartedAt: Date.now(),
        modelStepIndex: 1,
        modelTraceContext: state.turnTraceContext,
        networkEventStartIndex: 0,
        querySource: "main_turn",
        streamingToolCoordinator: {
          accept() {},
          async abandon() {},
          async drain() {
            return [];
          },
          recordReasoningDelta() {},
          recordTextDelta() {},
          async recoverFromModelFailure() {
            state.toolCallCount += acceptedToolCalls;
            return true;
          },
        },
      } as never,
      {
        latestStreamSnapshot: { reasoning: [], text: "" },
        latestModelRequestId: "req-stream-fail",
        latestFailedModelRequestId: "req-stream-fail",
      },
      new Error("stream interrupted"),
    );

    return { result, state };
  };

  // 1. Stream failure recovered with accepted tool calls -> restores effort and clears recovery state immediately
  const withTools = await buildFailureState(1);
  assert.equal(withTools.result, "continue");
  assert.equal(withTools.state.turnRequestState.outputTokenContinuationCount, 0);
  assert.equal(withTools.state.turnRequestState.initialOutputReasoningLevel, undefined);
  assert.equal(
    withTools.state.model.options.reasoningLevel,
    "high",
    "handleModelStepFailure must immediately restore pre-recovery model effort without waiting for loop top",
  );

  // 2. Stream failure recovered WITHOUT accepted tool calls -> keeps stepped-down effort active
  const withoutTools = await buildFailureState(0);
  assert.equal(withoutTools.result, "continue");
  assert.equal(withoutTools.state.turnRequestState.outputTokenContinuationCount, 1);
  assert.equal(withoutTools.state.turnRequestState.initialOutputReasoningLevel, "high");
  assert.equal(withoutTools.state.model.options.reasoningLevel, "medium");
});
