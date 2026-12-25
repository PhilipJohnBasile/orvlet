import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  SessionEventType,
  createMessageId,
  createModelId,
  createModelProviderId,
  createPartId,
  createRootTraceContext,
  createSessionId,
  hasOrderedAssistantBlocks,
  type MessageInfo,
  type MessagePart,
  type MessageWithParts,
  type Model,
  type ModelStreamEvent,
  type SessionEvent,
  type SessionStorePort,
} from "@orvlet/contracts";
import {
  MessageHistoryImpl,
  type RuntimeMessageEntry,
} from "../src/agent/message-history.js";
import { hydrateMessageHistoryFromSession } from "../src/agent/session-history-hydrator.js";
import { groupByAssistantStartedRounds } from "../src/compact/rounds.js";
import { buildProviderRequestMessages } from "../src/runtime/helpers/provider-request-messages.js";
import { runModelStream } from "../src/runtime/methods/model-stream-request.js";
import {
  PROVIDER_EXECUTED_TOOL_PART_METADATA_KEY,
  PROVIDER_TOOL_INTERRUPTED_RESULT,
  buildCancelledSnapshotHistoryEntries,
  commitAssistantWithProviderToolRounds,
  isProviderExecutedToolPartMetadata,
  providerToolOutputText,
} from "../src/runtime/provider-tool-rounds/contract.js";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import type { RegularTurnLoopState } from "../src/runtime/methods/turn-loop-state.js";
import type { RuntimeModelStreamSnapshot } from "../src/runtime/types.js";

const PROVIDER_ID = createModelProviderId("byok-glm-anthropic");
const MODEL_ID = createModelId("glm-5.4");

function createFakeModel(streamEvents: () => AsyncGenerator<ModelStreamEvent>): Model {
  return {
    providerId: PROVIDER_ID,
    modelId: MODEL_ID,
    properties: {
      contextWindow: 1_000_000,
      inputFormat: {
        supportsImage: true,
        supportsPdf: true,
        supportsVideo: false,
        supportsAudio: false,
      },
      supportsJsonSchemaOutput: true,
      supportsMidConversationSystem: false,
      supportsToolCall: true,
      supportsReasoning: true,
    } as Model["properties"],
    optionSpecs: {
      maxOutputTokens: { max: 128_000, default: 16_384, map: "{}" },
      reasoningLevel: { values: ["low", "high", "max"], default: "high", map: "{}" },
    } as Model["optionSpecs"],
    options: { maxOutputTokens: 16_384, reasoningLevel: "high" },
    bind() {
      return this;
    },
    async generateText() {
      throw new Error("unused");
    },
    streamText() {
      return streamEvents();
    },
  };
}

function createHarness() {
  const sessionId = createSessionId();
  const traceContext = createRootTraceContext(sessionId);
  const messages = new Map<string, MessageInfo>();
  const partsByMessage = new Map<string, MessagePart[]>();
  const history = new MessageHistoryImpl();
  const appendedEvents: SessionEvent[] = [];

  const store = {
    async saveMessage(info: MessageInfo) {
      messages.set(String(info.id), structuredClone(info));
    },
    async savePart(part: MessagePart) {
      const list = partsByMessage.get(String(part.messageID)) ?? [];
      const idx = list.findIndex((item) => item.id === part.id);
      const copy = structuredClone(part);
      if (idx >= 0) list[idx] = copy;
      else list.push(copy);
      partsByMessage.set(String(part.messageID), list);
    },
    getMessagesWithParts(): MessageWithParts[] {
      return [...messages.values()].map((info) => ({
        info: structuredClone(info),
        parts: structuredClone(partsByMessage.get(String(info.id)) ?? []),
      }));
    },
    getParts(messageId: string): MessagePart[] {
      return structuredClone(partsByMessage.get(messageId) ?? []);
    },
  };

  const runtime = {
    sessionId,
    rootTraceContext: traceContext,
    sessionStore: store as unknown as SessionStorePort,
    messageHistory: history,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    registry: {
      getMetadata() {
        return undefined;
      },
    },
    createEvent(type: SessionEventType, payload: unknown) {
      return { type, payload } as unknown as SessionEvent;
    },
    async appendEvent(event: SessionEvent) {
      appendedEvents.push(event);
    },
    async emitModelStreamingEvent() {},
    async persistMessage(info: MessageInfo) {
      await store.saveMessage(info);
    },
    async persistPart(part: MessagePart) {
      await store.savePart(part);
    },
  } as unknown as AgentRuntimeInternal;

  return { runtime, store, history, traceContext, appendedEvents };
}

describe("Wave 4A-1: Core provider-tool-rounds streaming, cards, replay, compaction, and settlement", () => {
  test("splits multi-round server-executed provider tools with card lifecycle, omits aggregate tokens, and matches cold resume byte-for-byte", async () => {
    const { runtime, store, history, traceContext, appendedEvents } = createHarness();
    const userMsgId = createMessageId();
    const assistantMsgId = createMessageId();
    const created = Date.now();

    history.addUser("Inspect the uploaded screenshot and read app.ts", { source: "real_user" });
    await store.saveMessage({
      id: userMsgId,
      sessionID: runtime.sessionId,
      role: "user",
      time: { created },
      agent: "orvlet-agent",
    });
    await store.savePart({
      id: createPartId(),
      sessionID: runtime.sessionId,
      messageID: userMsgId,
      type: "text",
      text: "Inspect the uploaded screenshot and read app.ts",
    });

    const events: ModelStreamEvent[] = [
      { type: "start" },
      { type: "reasoning_start", id: "r0", providerMetadata: { anthropic: { signature: "sig-0" } } },
      { type: "reasoning_delta", id: "r0", text: "Need to inspect image first." },
      { type: "reasoning_end", id: "r0", providerMetadata: { anthropic: { signature: "sig-0" } } },
      { type: "text_start", id: "t0" },
      { type: "text_delta", id: "t0", text: "Analyzing image..." },
      { type: "text_end", id: "t0" },
      { type: "tool_input_start", id: "srv_1", toolName: "analyze_image", providerExecuted: true },
      {
        type: "tool_call",
        toolCall: {
          id: "srv_1",
          name: "analyze_image",
          input: { image: "screen.png" },
          providerExecuted: true,
        },
      },
      {
        type: "provider_tool_result",
        toolCallId: "srv_1",
        toolName: "analyze_image",
        output: [{ type: "text", text: "Order Console header" }],
        isError: false,
      },
      // Second server-executed round
      { type: "text_start", id: "t1" },
      { type: "text_delta", id: "t1", text: "Fetching docs..." },
      { type: "text_end", id: "t1" },
      { type: "tool_input_start", id: "srv_2", toolName: "webReader", providerExecuted: true },
      {
        type: "tool_call",
        toolCall: {
          id: "srv_2",
          name: "webReader",
          input: { url: "https://example.invalid/docs" },
          providerExecuted: true,
        },
      },
      {
        type: "provider_tool_result",
        toolCallId: "srv_2",
        toolName: "webReader",
        output: "Docs summary",
        isError: false,
      },
      // Trailing round with local tool call
      { type: "reasoning_start", id: "r2", providerMetadata: { anthropic: { signature: "sig-2" } } },
      { type: "reasoning_delta", id: "r2", text: "Now read local file." },
      { type: "reasoning_end", id: "r2", providerMetadata: { anthropic: { signature: "sig-2" } } },
      { type: "text_start", id: "t2" },
      { type: "text_delta", id: "t2", text: "Checking app.ts next." },
      { type: "text_end", id: "t2" },
      { type: "tool_input_start", id: "local_1", toolName: "Read" },
      { type: "tool_call", toolCall: { id: "local_1", name: "Read", input: { path: "app.ts" } } },
      {
        type: "finish",
        finishReason: "tool-calls",
        usage: { inputTokens: 1200, outputTokens: 300, totalTokens: 1500 },
      },
    ];

    const streamedLocalCalls: string[] = [];
    const model = createFakeModel(async function* () {
      for (const ev of events) yield ev;
    });

    const stepEvents: SessionEvent[] = [];
    const streamResult = await runModelStream.call(runtime, {
      options: {
        assistantMessageId: assistantMsgId,
        events: stepEvents,
        messages: [],
        model,
        onStreamToolCall: (call) => streamedLocalCalls.push(call.id),
        tools: [],
        traceContext,
      },
      modelInvocationContext: {},
      modelRequest: { messages: [] },
      executionModelSelection: { providerId: PROVIDER_ID, modelId: MODEL_ID },
      contextUsageBreakdown: [],
    });

    // Provider-executed calls must NEVER be handed to local streaming tool execution
    assert.deepEqual(streamedLocalCalls, ["local_1"]);
    assert.equal(streamResult.providerToolRounds?.length, 2);
    assert.equal(streamResult.providerToolRounds![0]!.messageId, String(assistantMsgId));
    assert.equal(streamResult.providerToolRounds![0]!.text, "Analyzing image...");
    assert.deepEqual(streamResult.providerToolRounds![0]!.result, {
      output: "Order Console header",
      isError: false,
    });
    assert.equal(streamResult.providerToolRounds![1]!.text, "Fetching docs...");
    assert.deepEqual(streamResult.providerToolRounds![1]!.result, {
      output: "Docs summary",
      isError: false,
    });
    assert.equal(streamResult.text, "Checking app.ts next.");

    // Card lifecycle events emitted in order for both server tools
    assert.deepEqual(
      appendedEvents.map((ev) => ev.type),
      [
        SessionEventType.ToolCallScheduled,
        SessionEventType.ToolCallStarted,
        SessionEventType.ToolCallResult,
        SessionEventType.ToolCallScheduled,
        SessionEventType.ToolCallStarted,
        SessionEventType.ToolCallResult,
      ],
    );

    // Commit live history with only the local tool call on the final round
    const localCalls = (streamResult.toolCalls ?? []).filter((tc) => !tc.providerExecuted);
    assert.deepEqual(
      localCalls.map((tc) => tc.id),
      ["local_1"],
    );
    const state = {
      model,
      modelResponse: streamResult.text,
      turnRequestState: {
        entries: history.toRuntimeEntries(),
        outputTokenContinuationCount: 0,
      },
      turnTraceContext: traceContext,
    } as unknown as RegularTurnLoopState;

    assert.equal(commitAssistantWithProviderToolRounds(runtime, state, streamResult, localCalls), true);
    history.addToolResult("local_1", "Read", "export const ok = true;", true);

    const liveEntries = history.toRuntimeEntries();
    const liveAssistants = liveEntries.filter(
      (entry) => entry.kind !== "attachment" && entry.message.role === "assistant",
    );
    assert.equal(liveAssistants.length, 3);
    for (const assistant of liveAssistants) {
      assert.ok(assistant.kind !== "attachment");
      assert.equal(assistant.compactGroupKey, String(assistantMsgId));
      assert.equal(assistant.tokens, undefined, "multi-round assistant entries must omit aggregate tokens");
    }

    // Compaction round grouping counts all 3 split assistant entries as ONE compaction round
    const grouped = groupByAssistantStartedRounds(
      liveEntries,
      (entry) => (entry.kind === "attachment" ? undefined : entry.message.role),
      (entry) => (entry.kind === "attachment" ? undefined : entry.compactGroupKey),
    );
    assert.equal(grouped.length, 2, "user message + one grouped multi-round assistant message");
    assert.equal(grouped[1]!.length, 6, "3 assistants + 2 server tool results + 1 local tool result");

    // Persist trailing round parts & assistant message and verify cold-resume parity
    await store.saveMessage({
      id: assistantMsgId,
      sessionID: runtime.sessionId,
      role: "assistant",
      parentID: userMsgId,
      time: { created, completed: created + 10 },
      providerId: PROVIDER_ID,
      modelId: MODEL_ID,
      mode: "build",
      agent: "orvlet-agent",
      path: { cwd: "/tmp/orvlet-test", root: "/tmp/orvlet-test" },
      cost: 0,
      tokens: {
        total: 1500,
        input: 1200,
        output: 300,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
      finish: "tool-calls",
    });
    for (const r of streamResult.reasoning ?? []) {
      await store.savePart({
        id: createPartId(),
        sessionID: runtime.sessionId,
        messageID: assistantMsgId,
        type: "reasoning",
        text: r.text,
        blockIndex: r.blockIndex,
        metadata: r.providerOptions,
        time: { start: created, end: created + 5 },
      });
    }
    for (const t of streamResult.textBlocks ?? []) {
      await store.savePart({
        id: createPartId(),
        sessionID: runtime.sessionId,
        messageID: assistantMsgId,
        type: "text",
        text: t.text,
        blockIndex: t.blockIndex,
        time: { start: created, end: created + 5 },
      });
    }
    await store.savePart({
      id: createPartId(),
      sessionID: runtime.sessionId,
      messageID: assistantMsgId,
      type: "tool",
      callID: "local_1",
      blockIndex: localCalls[0]!.blockIndex,
      tool: "Read",
      state: {
        status: "completed",
        input: { path: "app.ts" },
        output: "export const ok = true;",
        title: "Read",
        metadata: {},
        time: { start: created, end: created + 8 },
      },
    });

    const persistedParts = store.getParts(String(assistantMsgId));
    assert.equal(hasOrderedAssistantBlocks(persistedParts), true);
    const providerToolParts = persistedParts.filter(
      (part) => part.type === "tool" && isProviderExecutedToolPartMetadata(part.metadata),
    );
    assert.equal(providerToolParts.length, 2);
    assert.equal(
      providerToolParts[0]!.metadata?.[PROVIDER_EXECUTED_TOOL_PART_METADATA_KEY],
      true,
    );

    const coldHistory = new MessageHistoryImpl();
    await hydrateMessageHistoryFromSession({
      history: coldHistory,
      messages: store.getMessagesWithParts(),
    });

    const liveProjection = buildProviderRequestMessages({ entries: liveEntries });
    const coldProjection = buildProviderRequestMessages({ entries: coldHistory.toRuntimeEntries() });
    assert.deepEqual(coldProjection.messages, liveProjection.messages);

    const coldAssistants = coldHistory
      .toRuntimeEntries()
      .filter((entry) => entry.kind !== "attachment" && entry.message.role === "assistant");
    assert.equal(coldAssistants.length, 3);
    for (const assistant of coldAssistants) {
      assert.ok(assistant.kind !== "attachment");
      assert.equal(assistant.compactGroupKey, String(assistantMsgId));
      assert.equal(assistant.tokens, undefined);
    }
  });

  test("settles unfinished server tool calls on stream error/cancellation and preserves cancelled replay parity", async () => {
    const { runtime, store, traceContext, appendedEvents } = createHarness();
    const userMsgId = createMessageId();
    const assistantMsgId = createMessageId();
    const created = Date.now();
    await store.saveMessage({
      id: userMsgId,
      sessionID: runtime.sessionId,
      role: "user",
      time: { created },
      agent: "orvlet-agent",
    });
    await store.savePart({
      id: createPartId(),
      sessionID: runtime.sessionId,
      messageID: userMsgId,
      type: "text",
      text: "Check image",
    });

    let latestSnapshot: RuntimeModelStreamSnapshot = { reasoning: [], text: "" };
    const model = createFakeModel(async function* () {
      yield { type: "start" };
      yield { type: "text_start", id: "t0" };
      yield { type: "text_delta", id: "t0", text: "Starting analysis" };
      yield { type: "text_end", id: "t0" };
      yield { type: "tool_input_start", id: "srv_abort", toolName: "analyze_image", providerExecuted: true };
      yield {
        type: "tool_call",
        toolCall: {
          id: "srv_abort",
          name: "analyze_image",
          input: { image: "slow.png" },
          providerExecuted: true,
        },
      };
      // Stream aborts before provider_tool_result arrives
      throw new Error("Stream aborted by user");
    });

    await assert.rejects(
      runModelStream.call(runtime, {
        options: {
          assistantMessageId: assistantMsgId,
          events: [],
          messages: [],
          model,
          onStreamSnapshot: (snapshot) => {
            latestSnapshot = snapshot;
          },
          tools: [],
          traceContext,
        },
        modelInvocationContext: {},
        modelRequest: { messages: [] },
        executionModelSelection: { providerId: PROVIDER_ID, modelId: MODEL_ID },
        contextUsageBreakdown: [],
      }),
      /Stream aborted by user/,
    );

    // Unfinished server tool card was settled with terminal ToolCallResult(success: false)
    assert.deepEqual(
      appendedEvents.map((ev) => ev.type),
      [
        SessionEventType.ToolCallScheduled,
        SessionEventType.ToolCallStarted,
        SessionEventType.ToolCallResult,
      ],
    );
    assert.equal(latestSnapshot.providerToolRounds?.length, 1);
    assert.deepEqual(latestSnapshot.providerToolRounds![0]!.result, {
      output: PROVIDER_TOOL_INTERRUPTED_RESULT,
      isError: true,
    });

    const cancelledEntries = buildCancelledSnapshotHistoryEntries(latestSnapshot, {
      providerId: PROVIDER_ID,
      modelId: MODEL_ID,
    });
    assert.equal(cancelledEntries.length, 2);
    assert.ok(cancelledEntries[0]!.kind !== "attachment");
    assert.equal(cancelledEntries[0]!.compactGroupKey, String(assistantMsgId));
    assert.ok(cancelledEntries[1]!.kind !== "attachment");
    assert.equal(cancelledEntries[1]!.message.role, "tool");
    assert.equal(cancelledEntries[1]!.message.content, PROVIDER_TOOL_INTERRUPTED_RESULT);
    assert.equal(cancelledEntries[1]!.message.isError, true);

    // Persist assistant header and check cold resume produces identical provider messages
    await store.saveMessage({
      id: assistantMsgId,
      sessionID: runtime.sessionId,
      role: "assistant",
      parentID: userMsgId,
      time: { created, completed: created + 5 },
      providerId: PROVIDER_ID,
      modelId: MODEL_ID,
      mode: "build",
      agent: "orvlet-agent",
      path: { cwd: "/tmp/orvlet-test", root: "/tmp/orvlet-test" },
      cost: 0,
      tokens: { total: 0, input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    });

    const liveHistory = new MessageHistoryImpl();
    liveHistory.addUser("Check image", { source: "real_user" });
    liveHistory.addEntries(cancelledEntries);

    const coldHistory = new MessageHistoryImpl();
    await hydrateMessageHistoryFromSession({
      history: coldHistory,
      messages: store.getMessagesWithParts(),
    });
    assert.deepEqual(
      buildProviderRequestMessages({ entries: coldHistory.toRuntimeEntries() }).messages,
      buildProviderRequestMessages({ entries: liveHistory.toRuntimeEntries() }).messages,
    );
  });

  test("hydrates legacy unnumbered provider-executed tool parts in arrival order with compactGroupKey and omitted tokens", async () => {
    const sessionId = createSessionId();
    const userMsgId = createMessageId();
    const assistantMsgId = createMessageId();
    const created = Date.now();

    const messages: MessageWithParts[] = [
      {
        info: { id: userMsgId, sessionID: sessionId, role: "user", time: { created }, agent: "orvlet-agent" },
        parts: [{ id: createPartId(), sessionID: sessionId, messageID: userMsgId, type: "text", text: "Summarize page" }],
      },
      {
        info: {
          id: assistantMsgId,
          sessionID: sessionId,
          role: "assistant",
          parentID: userMsgId,
          time: { created, completed: created + 10 },
          providerId: PROVIDER_ID,
          modelId: MODEL_ID,
          mode: "build",
          agent: "orvlet-agent",
          path: { cwd: "/tmp/orvlet-test", root: "/tmp/orvlet-test" },
          cost: 0,
          tokens: { total: 900, input: 700, output: 200, reasoning: 0, cache: { read: 0, write: 0 } },
        },
        parts: [
          { id: createPartId(), sessionID: sessionId, messageID: assistantMsgId, type: "text", text: "Reading page..." },
          {
            id: createPartId(),
            sessionID: sessionId,
            messageID: assistantMsgId,
            type: "tool",
            callID: "srv_legacy",
            tool: "webReader",
            metadata: { providerExecuted: true },
            state: {
              status: "completed",
              input: { url: "https://example.invalid" },
              output: "Legacy page body",
              title: "webReader",
              metadata: {},
              time: { start: created, end: created + 4 },
            },
          },
          { id: createPartId(), sessionID: sessionId, messageID: assistantMsgId, type: "text", text: "Summary: OK" },
        ],
      },
    ];

    assert.equal(hasOrderedAssistantBlocks(messages[1]!.parts), false);
    const history = new MessageHistoryImpl();
    await hydrateMessageHistoryFromSession({ history, messages });
    const entries: readonly RuntimeMessageEntry[] = history.toRuntimeEntries();
    assert.equal(entries.length, 4);
    const assistants = entries.filter(
      (entry) => entry.kind !== "attachment" && entry.message.role === "assistant",
    );
    assert.equal(assistants.length, 2);
    for (const entry of assistants) {
      assert.ok(entry.kind !== "attachment");
      assert.equal(entry.compactGroupKey, String(assistantMsgId));
      assert.equal(entry.tokens, undefined);
    }
    assert.equal(providerToolOutputText([{ type: "text", text: "A" }, { type: "text", text: "B" }]), "AB");
    assert.equal(providerToolOutputText(new Error("boom")), "boom");
  });
});
