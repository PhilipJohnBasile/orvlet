// SPDX-License-Identifier: Apache-2.0
// Row 3454 live progressive context-shedding wiring tests: verifies `planAndApplyProgressiveShedding`
// (delegating to `shedContextBeforeCompaction`), `maybeLocalMicrocompactRuntimeEntries` Stage-1
// reasoning write-back, and `autoCompactIfNeeded` avoiding heavy lossy compaction when progressive
// thinking/media shedding brings context below threshold.
import assert from "node:assert/strict";
import test from "node:test";
import {
  CompactPhase,
  CompactReason,
  SessionEventType,
  createRootTraceContext,
  createSessionEvent,
  createSessionId,
  createTurnId,
  type SessionEvent,
} from "@orvlet/contracts";
import {
  MessageHistoryImpl,
  type RuntimeMessageEntry,
} from "../src/agent/message-history.ts";
import {
  maybeLocalMicrocompactMessages,
  planAndApplyProgressiveShedding,
} from "../src/compact/index.ts";
import { maybeLocalMicrocompactRuntimeEntries } from "../src/runtime/helpers/compact.ts";
import { autoCompactIfNeeded } from "../src/runtime/methods/compact.ts";
import type { AgentRuntimeInternal } from "../src/runtime/internal.ts";

function makeRuntimeEntriesWithThinkingAndMedia(): RuntimeMessageEntry[] {
  const bigThinking = "detailed chain-of-thought reasoning step ".repeat(350);
  const oldImageDataUrl = `data:image/png;base64,${"A".repeat(16_000)}`;
  const latestImageDataUrl = `data:image/png;base64,${"B".repeat(16_000)}`;
  return [
    {
      message: {
        role: "user",
        content: [
          { type: "text", text: "Check the first screenshot." },
          {
            type: "image",
            mediaType: "image/png",
            dataUrl: oldImageDataUrl,
            source: { id: "shot-old", kind: "inline" },
          },
        ],
      },
      metadata: { source: "real_user" },
    },
    {
      message: {
        role: "assistant",
        content: [
          { type: "reasoning", text: bigThinking },
          { type: "text", text: "Analyzed shot-old." },
        ],
      },
    },
    {
      message: { role: "user", content: "Inspect step 2." },
      metadata: { source: "real_user" },
    },
    {
      message: {
        role: "assistant",
        content: [
          { type: "reasoning", text: "recent reasoning turn 2" },
          { type: "text", text: "Step 2 complete." },
        ],
      },
    },
    {
      message: {
        role: "user",
        content: [
          { type: "text", text: "Check the latest screenshot." },
          {
            type: "image",
            mediaType: "image/png",
            dataUrl: latestImageDataUrl,
            source: { id: "shot-latest", kind: "inline" },
          },
        ],
      },
      metadata: { source: "real_user" },
    },
    {
      message: {
        role: "assistant",
        content: [
          { type: "reasoning", text: "recent reasoning turn 3" },
          { type: "text", text: "Working on shot-latest." },
        ],
      },
    },
  ];
}

test("planAndApplyProgressiveShedding drops Stage-1 thinking first and only spills Stage-2 historical user media when still over budget", () => {
  const entries = makeRuntimeEntriesWithThinkingAndMedia();
  const messages = entries.map((e) => (e.kind === "attachment" ? null : e.message)).filter(Boolean);

  // Stage 1 alone is sufficient when budget leaves room after dropping bigThinking (~4,784 tok).
  const stage1Only = planAndApplyProgressiveShedding({
    messages: messages as never,
    maxTokens: 2_500,
    currentTokenCount: 7_000,
    latestRealUserMessageIndex: 4,
  });
  assert.equal(stage1Only.thinkingBlocksDropped, 1);
  assert.equal(stage1Only.mediaBlobsSpilled, 0);
  assert.equal(stage1Only.stillExceedsBudget, false);
  const firstAssistantContent = stage1Only.messages[1]?.content;
  assert.ok(Array.isArray(firstAssistantContent));
  assert.equal(firstAssistantContent.some((b) => b.type === "reasoning"), false);
  assert.equal(firstAssistantContent.some((b) => b.type === "text" && b.text === "Analyzed shot-old."), true);
  // Original input array and blocks are never mutated.
  assert.equal(
    Array.isArray(messages[1]?.content) && messages[1]!.content.some((b) => b.type === "reasoning"),
    true,
  );

  // Tighter budget (1,500 < 7,000 - 4,784) forces Stage 1 thinking drop AND Stage 2 historical
  // user media spill, while keeping latest real user media intact.
  const stage1And2 = planAndApplyProgressiveShedding({
    messages: messages as never,
    maxTokens: 1_500,
    currentTokenCount: 7_000,
    latestRealUserMessageIndex: 4,
  });
  assert.equal(stage1And2.thinkingBlocksDropped, 1);
  assert.equal(stage1And2.mediaBlobsSpilled, 1);
  assert.equal(stage1And2.stillExceedsBudget, false);
  const firstUserContent = stage1And2.messages[0]?.content;
  assert.ok(Array.isArray(firstUserContent));
  assert.equal(firstUserContent.some((b) => b.type === "image"), false);
  assert.equal(
    firstUserContent.some((b) => b.type === "text" && b.text.includes("[spilled-media:shot-old (image/png)]")),
    true,
  );
  // Latest real user screenshot is protected verbatim.
  const latestUserContent = stage1And2.messages[4]?.content;
  assert.ok(Array.isArray(latestUserContent));
  assert.equal(latestUserContent.some((b) => b.type === "image"), true);
});

test("planAndApplyProgressiveShedding protects opaque provider-bound reasoning, tool-result media, and reasoning-only assistants", () => {
  const bigThinking = "opaque reasoning ".repeat(300);
  const toolImage = `data:image/png;base64,${"C".repeat(16_000)}`;
  const messages = [
    {
      role: "assistant" as const,
      content: [
        {
          type: "reasoning" as const,
          text: bigThinking,
          providerOptions: { orvlet: { openaiReasoningBinding: { id: "rs_pinned" } } },
        },
        { type: "text" as const, text: "answer 1" },
      ],
    },
    {
      role: "assistant" as const,
      // Reasoning-only assistant must never become an empty message.
      content: [{ type: "reasoning" as const, text: bigThinking }],
    },
    {
      role: "tool" as const,
      toolCallId: "tc_img",
      content: [{ type: "image" as const, mediaType: "image/png", dataUrl: toolImage }],
    },
    { role: "user" as const, content: "latest user" },
    { role: "assistant" as const, content: [{ type: "text" as const, text: "turn 2" }] },
    { role: "assistant" as const, content: [{ type: "text" as const, text: "turn 3" }] },
  ];

  const result = planAndApplyProgressiveShedding({
    messages,
    maxTokens: 100,
    currentTokenCount: 5_000,
    latestRealUserMessageIndex: 3,
  });
  assert.equal(result.thinkingBlocksDropped, 0);
  assert.equal(result.mediaBlobsSpilled, 0);
  assert.equal(result.stillExceedsBudget, true);
  // Tool-result image stays intact.
  assert.equal(
    Array.isArray(result.messages[2]?.content) && result.messages[2]!.content[0]?.type === "image",
    true,
  );
});

test("maybeLocalMicrocompactRuntimeEntries writes back Stage-1 shed assistant reasoning and reduces subsequent assistant token baselines", () => {
  const bigThinking = "step-by-step analysis ".repeat(400);
  const entries: RuntimeMessageEntry[] = [
    { message: { role: "user", content: "Turn 1" }, metadata: { source: "real_user" } },
    {
      message: {
        role: "assistant",
        content: [
          { type: "reasoning", text: bigThinking },
          { type: "text", text: "Turn 1 reply." },
        ],
      },
      tokens: { input: 2_500, output: 100, total: 2_600, cache: { read: 0, write: 0 } },
    },
    { message: { role: "user", content: "Turn 2" }, metadata: { source: "real_user" } },
    {
      message: {
        role: "assistant",
        content: [
          { type: "reasoning", text: "recent turn 2 reasoning" },
          { type: "text", text: "Turn 2 reply." },
        ],
      },
      tokens: { input: 5_000, output: 100, total: 5_100, cache: { read: 0, write: 0 } },
    },
    { message: { role: "user", content: "Turn 3" }, metadata: { source: "real_user" } },
    {
      message: {
        role: "assistant",
        content: [
          { type: "reasoning", text: "recent turn 3 reasoning" },
          { type: "text", text: "Turn 3 reply." },
        ],
      },
      tokens: { input: 5_200, output: 100, total: 5_300, cache: { read: 0, write: 0 } },
    },
  ];

  // Even with zero clearable tool results, microcompact applies Stage-1 reasoning shedding
  // AND writes the shed assistant entry back into runtime entries.
  const noToolResult = maybeLocalMicrocompactMessages({
    messages: entries.map((e) => (e.kind === "attachment" ? null : e.message)).filter(Boolean) as never,
    config: { thresholdTokens: 1_000, minTokenSavings: 200 },
  });
  assert.equal(noToolResult.decision.reason, "applied");
  assert.ok((noToolResult.payload?.tokensSaved ?? 0) > 1_000);

  const compacted = maybeLocalMicrocompactRuntimeEntries({
    entries,
    config: { thresholdTokens: 1_500, minTokenSavings: 200 },
  });
  assert.equal(compacted.decision.reason, "applied");
  assert.ok(compacted.payload);
  const firstAssistant = compacted.entries[1];
  assert.ok(firstAssistant && firstAssistant.kind !== "attachment");
  assert.ok(Array.isArray(firstAssistant.message.content));
  assert.equal(
    firstAssistant.message.content.some((b) => b.type === "reasoning"),
    false,
    "runtime entries must drop the shed reasoning block",
  );
  // Subsequent assistant token baselines must decrease by the shed reasoning tokens.
  const laterAssistant = compacted.entries[5];
  assert.ok(laterAssistant && laterAssistant.kind !== "attachment" && laterAssistant.tokens);
  assert.ok(
    (laterAssistant.tokens.input ?? 5_200) < 5_200,
    "subsequent assistant token usage baseline must reflect shed reasoning tokens",
  );
  // Original entries are untouched (copy-on-write).
  const origAssistant = entries[1];
  assert.ok(origAssistant && origAssistant.kind !== "attachment" && Array.isArray(origAssistant.message.content));
  assert.equal(origAssistant.message.content.some((b) => b.type === "reasoning"), true);
});

test("autoCompactIfNeeded runs progressive shedding before heavy compaction and skips LLM summarization when brought under threshold", async () => {
  const entries = makeRuntimeEntriesWithThinkingAndMedia();
  const history = new MessageHistoryImpl();
  history.replaceMessages(entries);
  const appended: SessionEvent[] = [];
  let heavyCompactCalls = 0;

  const runtime = {
    config: {
      compact: {
        enabled: true,
        strategy: "summarize",
        thresholdTokensOverride: 2_500,
      },
      workingDirectory: "/tmp",
    },
    messageHistory: history,
    autoCompactConsecutiveFailures: 0,
    lastAutoCompactPostTokens: undefined,
    sessionId: createSessionId("sess-row3454"),
    createEvent: (type: SessionEventType, payload: unknown, traceContext: ReturnType<typeof createRootTraceContext>) =>
      createSessionEvent(type, createSessionId("sess-row3454"), payload as never, traceContext),
    appendEvent: async (event: SessionEvent) => {
      appended.push(event);
    },
    compactActiveConversation: async () => {
      heavyCompactCalls += 1;
      return { displayText: "compacted", entries, outcome: "compacted" as const, tokenCount: 500 };
    },
  } as unknown as AgentRuntimeInternal;

  const traceContext = createRootTraceContext({
    sessionId: createSessionId("sess-row3454"),
    turnId: createTurnId("turn-row3454"),
  });
  const events: SessionEvent[] = [];
  const turnRequestState = {
    entries,
    outputTokenContinuationCount: 0,
    turnLocalEntries: [],
  } as never;

  const outcome = await autoCompactIfNeeded.call(runtime, traceContext, events, undefined, {
    compactReason: CompactReason.ContextLimit,
    modelStepIndex: 0,
    phase: CompactPhase.PreRequest,
    rapidRefill: { shouldBlock: false, consecutiveRapidRefills: 0, toolTurnsSinceCompact: 0 },
    model: {
      providerId: "openai",
      modelId: "test-model",
      properties: { contextWindow: 32_768, supportsMidConversationSystem: false },
      optionSpecs: { maxOutputTokens: { max: 4_096 } },
    } as never,
    turnRequestState,
  });

  assert.equal(outcome, "skipped", "progressive shedding brought context under threshold and avoided heavy compaction");
  assert.equal(heavyCompactCalls, 0, "compactActiveConversation must not be called when progressive shedding succeeds");
  assert.equal(appended.length, 1);
  assert.equal(appended[0]?.type, SessionEventType.MicrocompactBoundary);
  const updatedEntries = (turnRequestState as { entries: readonly RuntimeMessageEntry[] }).entries;
  const firstAssistant = updatedEntries[1];
  assert.ok(firstAssistant && firstAssistant.kind !== "attachment" && Array.isArray(firstAssistant.message.content));
  assert.equal(firstAssistant.message.content.some((b) => b.type === "reasoning"), false);
  // Persisted input array stays unmodified; live history matches updated entries.
  assert.equal(history.borrowReadOnlyRuntimeEntries().length, updatedEntries.length);
});

test("autoCompactIfNeeded proceeds to heavy compaction with intact entries when progressive shedding cannot bring context under threshold", async () => {
  const entries = makeRuntimeEntriesWithThinkingAndMedia();
  // Add a large plain-text body on the latest user turn so shedding older turns alone cannot fit under 1_000 tokens.
  const heavyEntries: RuntimeMessageEntry[] = [
    ...entries,
    {
      message: { role: "user", content: "massive verbatim specification ".repeat(400) },
      metadata: { source: "real_user" },
    },
    {
      message: { role: "assistant", content: [{ type: "text", text: "Acknowledged." }] },
    },
  ];
  const history = new MessageHistoryImpl();
  history.replaceMessages(heavyEntries);
  let receivedEntriesCount = 0;
  let preservedOldThinking = false;

  const runtime = {
    config: {
      compact: {
        enabled: true,
        strategy: "summarize",
        thresholdTokensOverride: 1_000,
      },
      workingDirectory: "/tmp",
    },
    messageHistory: history,
    autoCompactConsecutiveFailures: 0,
    lastAutoCompactPostTokens: undefined,
    sessionId: createSessionId("sess-row3454-heavy"),
    createEvent: (type: SessionEventType, payload: unknown, traceContext: ReturnType<typeof createRootTraceContext>) =>
      createSessionEvent(type, createSessionId("sess-row3454-heavy"), payload as never, traceContext),
    appendEvent: async () => {},
    compactActiveConversation: async (
      _instructions: unknown,
      _trace: unknown,
      _events: unknown,
      opts: { activeEntries?: readonly RuntimeMessageEntry[] },
    ) => {
      receivedEntriesCount = opts.activeEntries?.length ?? 0;
      const firstAssistant = opts.activeEntries?.[1];
      preservedOldThinking = Boolean(
        firstAssistant &&
          firstAssistant.kind !== "attachment" &&
          Array.isArray(firstAssistant.message.content) &&
          firstAssistant.message.content.some((b) => b.type === "reasoning"),
      );
      return { displayText: "compacted", entries: heavyEntries.slice(-2), outcome: "compacted" as const, tokenCount: 200 };
    },
  } as unknown as AgentRuntimeInternal;

  const traceContext = createRootTraceContext({
    sessionId: createSessionId("sess-row3454-heavy"),
    turnId: createTurnId("turn-row3454-heavy"),
  });
  const outcome = await autoCompactIfNeeded.call(runtime, traceContext, [], undefined, {
    compactReason: CompactReason.ContextLimit,
    modelStepIndex: 0,
    phase: CompactPhase.PreRequest,
    rapidRefill: { shouldBlock: false, consecutiveRapidRefills: 0, toolTurnsSinceCompact: 0 },
    model: {
      providerId: "openai",
      modelId: "test-model",
      properties: { contextWindow: 32_768, supportsMidConversationSystem: false },
      optionSpecs: { maxOutputTokens: { max: 4_096 } },
    } as never,
    turnRequestState: { entries: heavyEntries, outputTokenContinuationCount: 0, turnLocalEntries: [] } as never,
  });

  assert.equal(outcome, "compacted");
  assert.equal(receivedEntriesCount, heavyEntries.length);
  assert.equal(
    preservedOldThinking,
    true,
    "when shedding cannot avoid heavy compaction, active entries stay intact for summarization",
  );
});
