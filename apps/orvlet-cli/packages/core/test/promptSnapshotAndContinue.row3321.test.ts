import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  BROWSER_TURN_SCREENSHOT_SOURCE,
  createMessageId,
  createModelId,
  createModelProviderId,
  createPartId,
  createRootTraceContext,
  createSessionId,
  createTurnId,
  hasOrderedAssistantBlocks,
  type MessageInfo,
  type MessagePart,
  type MessageWithParts,
  type Model,
  type ModelStreamEvent,
  type SessionEntryInfo,
  type SessionStorePort,
} from "@orvlet/contracts";
import {
  MessageHistoryImpl,
  OUTPUT_TOKEN_CONTINUATION_SOURCE,
  buildAssistantEntries,
  type RuntimeMessageEntry,
} from "../src/agent/message-history.js";
import { hydrateMessageHistoryFromSession } from "../src/agent/session-history-hydrator.js";
import { buildProviderRequestMessages } from "../src/runtime/helpers/provider-request-messages.js";
import {
  SESSION_ENTRY_PROMPT_SNAPSHOT,
  buildForkedPromptSnapshotEntry,
  clearPromptSnapshot,
  computePromptProfileDigest,
  copyPromptSnapshotToFork,
  loadPromptSnapshot,
  parsePromptSnapshot,
  promptSnapshotFor,
  recordPromptSnapshot,
} from "../src/runtime/helpers/prompt-snapshot.js";
import { extractToolCallsFromResult } from "../src/runtime/methods/context.js";
import { runModelStream } from "../src/runtime/methods/model-stream-request.js";
import {
  OUTPUT_TOKEN_CONTINUE_PROMPT,
  appendOutputTokenContinuation,
  commitAssistantToTurnRequest,
  filterTurnLocalRequestEntries,
} from "../src/runtime/methods/turn-output-token-continuation.js";
import { rebuildContextPrefix } from "../src/runtime/methods/context-refresh.js";
import { reloadContextSources } from "../src/runtime/methods/reload-context.js";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import type { RegularTurnLoopState } from "../src/runtime/methods/turn-loop-state.js";

const PROVIDER_ID = createModelProviderId("anthropic");
const MODEL_ID = createModelId("claude-sonnet-4-5");
const OTHER_MODEL_ID = createModelId("claude-opus-4-5");

function createFakeModel(overrides: Partial<Model> = {}): Model {
  return {
    providerId: PROVIDER_ID,
    modelId: MODEL_ID,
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
    } as Model["properties"],
    optionSpecs: {
      maxOutputTokens: { max: 16_000, default: 4_096, map: "{}" },
      reasoningLevel: { values: ["off", "high"], default: "high", map: "{}" },
    } as Model["optionSpecs"],
    options: { maxOutputTokens: 4_096, reasoningLevel: "high" },
    bind() {
      return this;
    },
    async generateText() {
      throw new Error("unused");
    },
    async *streamText() {
      // unused by default
    },
    ...overrides,
  };
}

function createInMemorySessionStore() {
  const messages = new Map<string, MessageInfo>();
  const partsByMessage = new Map<string, MessagePart[]>();
  const entries = new Map<string, SessionEntryInfo[]>();
  let failReads = false;
  let failWrites = false;

  const store = {
    async saveMessage(info: MessageInfo) {
      messages.set(String(info.id), structuredClone(info));
    },
    async savePart(part: MessagePart) {
      const list = partsByMessage.get(String(part.messageID)) ?? [];
      const existingIndex = list.findIndex((item) => item.id === part.id);
      const copy = structuredClone(part);
      if (existingIndex >= 0) list[existingIndex] = copy;
      else list.push(copy);
      partsByMessage.set(String(part.messageID), list);
    },
    async saveSessionEntry(entry: SessionEntryInfo) {
      if (failWrites) throw new Error("disk full");
      const key = `${entry.sessionID}\u0000${entry.type}`;
      const list = entries.get(key) ?? [];
      const idx = list.findIndex((item) => item.id === entry.id);
      const copy = structuredClone(entry);
      if (idx >= 0) list[idx] = copy;
      else list.push(copy);
      entries.set(key, list);
    },
    async sessionEntries(input: { sessionID: string; type?: string }) {
      if (failReads) throw new Error("corrupt sqlite");
      if (input.type) {
        return structuredClone(entries.get(`${input.sessionID}\u0000${input.type}`) ?? []);
      }
      const all: SessionEntryInfo[] = [];
      for (const [key, list] of entries) {
        if (key.startsWith(`${input.sessionID}\u0000`)) all.push(...structuredClone(list));
      }
      return all;
    },
    getMessagesWithParts(): MessageWithParts[] {
      return [...messages.values()].map((info) => ({
        info: structuredClone(info),
        parts: structuredClone(partsByMessage.get(String(info.id)) ?? []),
      }));
    },
    setFailReads(value: boolean) {
      failReads = value;
    },
    setFailWrites(value: boolean) {
      failWrites = value;
    },
  };
  return store;
}

function createHarnessRuntime(options: {
  sessionStore?: ReturnType<typeof createInMemorySessionStore>;
  taskType?: AgentRuntimeInternal["config"]["taskType"];
  config?: Partial<AgentRuntimeInternal["config"]>;
  systemMessages?: Array<{ role: "system"; content: string }>;
  metaUserAttachments?: Array<{ source: "context_prefix"; content: string }>;
} = {}) {
  const sessionId = createSessionId();
  const traceContext = createRootTraceContext(sessionId);
  const store = options.sessionStore ?? createInMemorySessionStore();
  const history = new MessageHistoryImpl();
  const warnings: Array<{ message: string; context?: Record<string, unknown> }> = [];
  let currentSystemMessages = options.systemMessages ?? [{ role: "system" as const, content: "SYS_V1" }];
  const currentMetaAttachments = options.metaUserAttachments ?? [
    { source: "context_prefix" as const, content: "META_CTX" },
  ];
  const sessionSelection = { providerId: String(PROVIDER_ID), modelId: String(MODEL_ID) };

  const runtime = {
    sessionId,
    appVersion: "1.0.0",
    workingDirectory: "/tmp/orvlet-test",
    workspaceRoot: "/tmp/orvlet-test",
    rootTraceContext: traceContext,
    sessionStore: store as unknown as SessionStorePort,
    messageHistory: history,
    contextInitialized: true,
    latestConversationMessageId: undefined,
    promptSnapshot: undefined,
    config: {
      agentName: "orvlet-agent",
      taskType: options.taskType,
      ...options.config,
    },
    logger: {
      debug() {},
      info() {},
      warn(message: string, context?: Record<string, unknown>) {
        warnings.push({ message, context });
      },
      error() {},
    },
    registry: {
      getMetadata() {
        return undefined;
      },
    },
    getTools() {
      return [{ name: "Read" }];
    },
    getSessionModelSelection() {
      return sessionSelection;
    },
    createEvent(type: unknown, payload: unknown) {
      return { type, payload };
    },
    async appendEvent() {},
    async emitModelStreamingEvent() {},
    async persistMessage(info: MessageInfo) {
      await store.saveMessage(info);
    },
    async persistPart(part: MessagePart) {
      await store.savePart(part);
    },
    createConfigOnlyContextSnapshot(dir: string) {
      return { workingDirectory: dir, envInfo: { cwd: dir }, diagnostics: [] };
    },
    createContextBuilderFromSnapshot() {
      return {
        build() {
          return {
            systemMessages: currentSystemMessages.map((m) => ({ ...m })),
            metaUserAttachments: currentMetaAttachments.map((a) => ({ ...a })),
            sections: [],
            totalChars: 0,
            totalTokens: 0,
          };
        },
      };
    },
    async loadProjectMemoryRoot() {
      return undefined;
    },
    contextBuilder: {
      build() {
        return {
          systemMessages: currentSystemMessages.map((m) => ({ ...m })),
          metaUserAttachments: currentMetaAttachments.map((a) => ({ ...a })),
          sections: [],
          totalChars: 0,
          totalTokens: 0,
        };
      },
    },
  } as unknown as AgentRuntimeInternal;

  return {
    runtime,
    store,
    history,
    traceContext,
    warnings,
    setSystemMessages(next: Array<{ role: "system"; content: string }>) {
      currentSystemMessages = next;
    },
  };
}

describe("Row #3321: Live vs cold-resume byte-identical blockIndex & signedReasoningReset replay", () => {
  test("interleaved reasoning, text (including reused text id after tool call), tool calls, and signedReasoningReset hydrate byte-identically", async () => {
    const { runtime, store, history, traceContext } = createHarnessRuntime();
    const userMsgId = createMessageId();
    const assistantMsgId = createMessageId();
    const created = Date.now();

    // Seed initial user message in both live history and persisted store
    history.addUser("Inspect and edit file.ts", { source: "real_user" });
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
      text: "Inspect and edit file.ts",
      time: { start: created, end: created },
    });

    // Stream interleaved blocks with OpenAI-compatible text-id reuse ("txt-0") after a tool call
    const streamEvents: ModelStreamEvent[] = [
      { type: "start" },
      { type: "reasoning_start", id: "r0", providerMetadata: { anthropic: { signature: "sig-0" } } },
      { type: "reasoning_delta", id: "r0", text: "first thought" },
      { type: "reasoning_end", id: "r0", providerMetadata: { anthropic: { signature: "sig-0" } } },
      { type: "text_start", id: "txt-0" },
      { type: "text_delta", id: "txt-0", text: "Reading file..." },
      { type: "tool_input_start", id: "call_1", toolName: "Read" },
      { type: "tool_call", toolCall: { id: "call_1", name: "Read", input: { path: "a.ts" } } },
      // OpenAI-compatible reuses "txt-0" without a new text_start -> must allocate new blockIndex 3
      { type: "text_delta", id: "txt-0", text: "Editing now..." },
      { type: "reasoning_start", id: "r1", providerMetadata: { anthropic: { signature: "sig-1" } } },
      { type: "reasoning_delta", id: "r1", text: "second thought" },
      { type: "reasoning_end", id: "r1", providerMetadata: { anthropic: { signature: "sig-1" } } },
      { type: "tool_input_start", id: "call_2", toolName: "Edit" },
      { type: "tool_call", toolCall: { id: "call_2", name: "Edit", input: { path: "a.ts" } } },
      {
        type: "finish",
        finishReason: "tool-calls",
        usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
        signedReasoningReset: true,
      },
    ];

    const model = createFakeModel({
      async *streamText() {
        for (const event of streamEvents) yield event;
      },
    });

    const streamResult = await runModelStream.call(runtime, {
      options: {
        assistantMessageId: assistantMsgId,
        events: [],
        messages: [],
        model,
        tools: [],
        traceContext,
      },
      modelInvocationContext: {},
      modelRequest: { messages: [] },
      executionModelSelection: { providerId: PROVIDER_ID, modelId: MODEL_ID },
      contextUsageBreakdown: [],
    });

    assert.equal(streamResult.signedReasoningReset, true);
    assert.deepEqual(
      streamResult.reasoning?.map((b) => [b.text, b.blockIndex]),
      [
        ["first thought", 0],
        ["second thought", 4],
      ],
    );
    assert.deepEqual(
      streamResult.textBlocks?.map((b) => [b.text, b.blockIndex]),
      [
        ["Reading file...", 1],
        ["Editing now...", 3],
      ],
    );
    assert.deepEqual(
      streamResult.toolCalls?.map((tc) => [tc.id, tc.blockIndex]),
      [
        ["call_1", 2],
        ["call_2", 5],
      ],
    );

    // Commit live turn history
    const state = {
      model,
      modelResponse: streamResult.text,
      turnRequestState: {
        entries: history.toRuntimeEntries(),
        outputTokenContinuationCount: 0,
      },
      turnTraceContext: traceContext,
    } as unknown as RegularTurnLoopState;

    const calls = extractToolCallsFromResult.call(runtime, streamResult);
    assert.deepEqual(calls.map((call) => call.blockIndex), [2, 5]);
    assert.equal(commitAssistantToTurnRequest(runtime, state, streamResult, calls), true);
    history.addToolResult("call_1", "Read", "file contents", true);
    history.addToolResult("call_2", "Edit", "edit applied", true);

    // Persist assistant message & parts (including a display-only browser_turn_end screenshot part)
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
        total: 150,
        input: 100,
        output: 50,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
      finish: "tool-calls",
      metadata: { signedReasoningReset: true },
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
    // Persist tool parts out of order (call_2 first, call_1 second) to verify blockIndex sorting
    await store.savePart({
      id: createPartId(),
      sessionID: runtime.sessionId,
      messageID: assistantMsgId,
      type: "tool",
      callID: "call_2",
      blockIndex: 5,
      declarationIndex: 1,
      tool: "Edit",
      state: {
        status: "completed",
        input: { path: "a.ts" },
        output: "edit applied",
        title: "Edit",
        metadata: {},
        time: { start: created, end: created + 8 },
      },
    });
    await store.savePart({
      id: createPartId(),
      sessionID: runtime.sessionId,
      messageID: assistantMsgId,
      type: "tool",
      callID: "call_1",
      blockIndex: 2,
      declarationIndex: 0,
      tool: "Read",
      state: {
        status: "completed",
        input: { path: "a.ts" },
        output: "file contents",
        title: "Read",
        metadata: {},
        time: { start: created, end: created + 6 },
      },
    });
    // Display-only browser turn-end screenshot without blockIndex must NOT break ordered mode
    await store.savePart({
      id: createPartId(),
      sessionID: runtime.sessionId,
      messageID: assistantMsgId,
      type: "tool",
      callID: "browser_ss_1",
      tool: "BrowserScreenshot",
      state: {
        status: "completed",
        input: { source: BROWSER_TURN_SCREENSHOT_SOURCE },
        output: "screenshot",
        title: "Screenshot",
        metadata: {},
        time: { start: created, end: created + 9 },
      },
    });

    const persistedMessages = store.getMessagesWithParts();
    assert.equal(hasOrderedAssistantBlocks(persistedMessages[1]!.parts), true);

    // Cold-resume into a fresh MessageHistoryImpl
    const coldHistory = new MessageHistoryImpl();
    await hydrateMessageHistoryFromSession({
      history: coldHistory,
      messages: persistedMessages,
    });

    const liveProjection = buildProviderRequestMessages({
      entries: history.toRuntimeEntries(),
      dropReasoningOnlyOrBlankAssistants: true,
    });
    const coldProjection = buildProviderRequestMessages({
      entries: coldHistory.toRuntimeEntries(),
      dropReasoningOnlyOrBlankAssistants: true,
    });

    assert.deepEqual(
      coldProjection.messages,
      liveProjection.messages,
      "live turn and cold resume must produce byte-identical provider request messages",
    );
    assert.equal(coldProjection.messages[1]!.signedReasoningReset, true);
  });

  test("historical persisted assistant message without blockIndex falls back cleanly to legacy ordering", async () => {
    const sessionId = createSessionId();
    const userMsgId = createMessageId();
    const assistantMsgId = createMessageId();
    const created = Date.now();
    const messages: MessageWithParts[] = [
      {
        info: { id: userMsgId, sessionID: sessionId, role: "user", time: { created }, agent: "orvlet-agent" },
        parts: [{ id: createPartId(), sessionID: sessionId, messageID: userMsgId, type: "text", text: "hi" }],
      },
      {
        info: {
          id: assistantMsgId,
          sessionID: sessionId,
          role: "assistant",
          parentID: userMsgId,
          time: { created },
          providerId: PROVIDER_ID,
          modelId: MODEL_ID,
          mode: "build",
          agent: "orvlet-agent",
          path: { cwd: "/tmp", root: "/tmp" },
          cost: 0,
          tokens: { total: 10, input: 5, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
          metadata: { signedReasoningReset: true },
        },
        parts: [
          {
            id: createPartId(),
            sessionID: sessionId,
            messageID: assistantMsgId,
            type: "reasoning",
            text: "legacy thought",
            metadata: { anthropic: { signature: "sig-legacy" } },
            time: { start: created },
          },
          {
            id: createPartId(),
            sessionID: sessionId,
            messageID: assistantMsgId,
            type: "text",
            text: "legacy reply",
          },
        ],
      },
    ];

    assert.equal(hasOrderedAssistantBlocks(messages[1]!.parts), false);
    const history = new MessageHistoryImpl();
    await hydrateMessageHistoryFromSession({ history, messages });
    const entries = history.toRuntimeEntries();
    const assistant = entries[1]!;
    assert.ok(assistant.kind !== "attachment");
    assert.equal(assistant.message.signedReasoningReset, true);
    assert.deepEqual(assistant.message.content, [
      { type: "reasoning", text: "legacy thought", providerOptions: { anthropic: { signature: "sig-legacy" } } },
      { type: "text", text: "legacy reply" },
    ]);
  });
});

describe("Row #3321: Core pre-MCS dropReasoningOnlyOrBlankAssistants", () => {
  test("drops reasoning-only and blank assistants before MCS placement so no system message directly precedes user", () => {
    const entries: RuntimeMessageEntry[] = [
      { message: { role: "system", content: "base system" } },
      { message: { role: "user", content: "first prompt" }, metadata: { source: "real_user" } },
      { kind: "attachment", content: "mode changed", metadata: { source: "runtime_mode" } },
      {
        message: {
          role: "assistant",
          content: [{ type: "reasoning", text: "interrupted thought", providerOptions: { anthropic: { signature: "sig" } } }],
        },
      },
      { message: { role: "user", content: "second prompt" }, metadata: { source: "real_user" } },
      {
        message: {
          role: "assistant",
          content: [{ type: "text", text: "   " }],
        },
      },
      {
        message: {
          role: "assistant",
          content: [{ type: "text", text: "(no content)" }],
        },
      },
      {
        // Empty string usage anchor MUST survive
        message: { role: "assistant", content: "" },
      },
      { message: { role: "user", content: "third prompt" }, metadata: { source: "real_user" } },
    ];

    const anthropicProjected = buildProviderRequestMessages({
      entries,
      useMidConversationSystem: true,
      dropReasoningOnlyOrBlankAssistants: true,
    });
    for (let i = 1; i < anthropicProjected.messages.length; i += 1) {
      const prev = anthropicProjected.messages[i - 1]!;
      const curr = anthropicProjected.messages[i]!;
      if (prev.role === "system" && i > 1) {
        assert.notEqual(
          curr.role,
          "user",
          "mid-conversation system message must never directly precede a user message",
        );
      }
    }
    // Empty string usage anchor survived while blank/reasoning-only arrays were dropped
    const assistants = anthropicProjected.messages.filter((m) => m.role === "assistant");
    assert.equal(assistants.length, 1);
    assert.equal(assistants[0]!.content, "");

    // OpenAI-compatible (dropReasoningOnlyOrBlankAssistants false/omitted) keeps those assistants
    const openAiProjected = buildProviderRequestMessages({
      entries,
      useMidConversationSystem: false,
    });
    assert.equal(openAiProjected.messages.filter((m) => m.role === "assistant").length, 4);
  });

  test("retains signedReasoningReset boundary across pre-MCS pruning both with and without a subsequent surviving assistant", async () => {
    const sig1 = { type: "reasoning" as const, text: "stale thought", providerOptions: { anthropic: { signature: "sig-old" } } };
    const sig2 = { type: "reasoning" as const, text: "repaired thought", providerOptions: { anthropic: { signature: "sig-repaired" } } };
    const sig3 = { type: "reasoning" as const, text: "post thought", providerOptions: { anthropic: { signature: "sig-post" } } };

    // 1. Pruned reset assistant followed by consecutive blank assistant, MCS attachment, and surviving assistant
    const entriesWithSubsequentAssistant: RuntimeMessageEntry[] = [
      { message: { role: "system", content: "base system" } },
      { message: { role: "user", content: "turn 1" }, metadata: { source: "real_user" } },
      { message: { role: "assistant", content: [sig1, { type: "text", text: "old reply" }] } },
      { message: { role: "user", content: "turn 2" }, metadata: { source: "real_user" } },
      { message: { role: "assistant", signedReasoningReset: true, content: [sig2] } },
      { message: { role: "assistant", content: [{ type: "text", text: "   " }] } },
      { kind: "attachment", content: "mode changed", metadata: { source: "runtime_mode" } },
      { message: { role: "assistant", content: [sig3, { type: "text", text: "post reply" }] } },
      { message: { role: "user", content: "turn 3" }, metadata: { source: "real_user" } },
    ];
    const projectedWithSubsequent = buildProviderRequestMessages({
      entries: entriesWithSubsequentAssistant,
      useMidConversationSystem: true,
      dropReasoningOnlyOrBlankAssistants: true,
    });
    for (let i = 1; i < projectedWithSubsequent.messages.length; i += 1) {
      if (projectedWithSubsequent.messages[i - 1]!.role === "system" && i > 1) {
        assert.notEqual(projectedWithSubsequent.messages[i]!.role, "user");
      }
    }
    const assistantsWithSubsequent = projectedWithSubsequent.messages.filter((m) => m.role === "assistant");
    assert.equal(assistantsWithSubsequent.length, 2);
    assert.equal(assistantsWithSubsequent[0]!.signedReasoningReset, undefined);
    assert.equal(
      assistantsWithSubsequent[1]!.signedReasoningReset,
      true,
      "first surviving assistant after pruned reset assistant must inherit signedReasoningReset: true",
    );
    // Input entries must never be mutated in place
    assert.equal(
      entriesWithSubsequentAssistant[7]!.kind !== "attachment" &&
        entriesWithSubsequentAssistant[7]!.message.signedReasoningReset,
      undefined,
    );

    // 2. Immediate continuation step: NO surviving assistant follows the pruned reset assistant yet
    const entriesWithContinuationOnly: RuntimeMessageEntry[] = [
      { message: { role: "system", content: "base system" } },
      { message: { role: "user", content: "turn 1" }, metadata: { source: "real_user" } },
      { message: { role: "assistant", content: [sig1, { type: "text", text: "old reply" }] } },
      { message: { role: "user", content: "turn 2" }, metadata: { source: "real_user" } },
      { message: { role: "assistant", signedReasoningReset: true, content: [sig2] } },
      {
        message: { role: "user", content: "Continue directly." },
        metadata: { source: OUTPUT_TOKEN_CONTINUATION_SOURCE },
      },
    ];
    const projectedContinuationOnly = buildProviderRequestMessages({
      entries: entriesWithContinuationOnly,
      useMidConversationSystem: true,
      dropReasoningOnlyOrBlankAssistants: true,
    });
    assert.equal(projectedContinuationOnly.messages.filter((m) => m.role === "assistant").length, 1);
    const lastContinuationMessage = projectedContinuationOnly.messages.at(-1)!;
    assert.equal(lastContinuationMessage.role, "user");
    assert.equal(
      lastContinuationMessage.signedReasoningReset,
      true,
      "trailing continuation user message must retain signedReasoningReset when no surviving assistant follows",
    );

    // 3. MCS attachment between pruned reset assistant and trailing user message (no surviving assistant yet)
    const entriesWithAttachmentThenUser: RuntimeMessageEntry[] = [
      { message: { role: "system", content: "base system" } },
      { message: { role: "user", content: "turn 1" }, metadata: { source: "real_user" } },
      { message: { role: "assistant", content: [sig1, { type: "text", text: "old reply" }] } },
      { message: { role: "user", content: "turn 2" }, metadata: { source: "real_user" } },
      { message: { role: "assistant", signedReasoningReset: true, content: [sig2] } },
      { kind: "attachment", content: "mode changed", metadata: { source: "runtime_mode" } },
      { message: { role: "user", content: "turn 3" }, metadata: { source: "real_user" } },
    ];
    const projectedAttachmentThenUser = buildProviderRequestMessages({
      entries: entriesWithAttachmentThenUser,
      useMidConversationSystem: true,
      dropReasoningOnlyOrBlankAssistants: true,
    });
    for (let i = 1; i < projectedAttachmentThenUser.messages.length; i += 1) {
      if (projectedAttachmentThenUser.messages[i - 1]!.role === "system" && i > 1) {
        assert.notEqual(projectedAttachmentThenUser.messages[i]!.role, "user");
      }
    }
    assert.equal(projectedAttachmentThenUser.messages.at(-1)!.signedReasoningReset, true);

    // 4. Second pruned reset assistant after an earlier surviving assistant advances the boundary past that assistant
    const entriesWithSecondReset: RuntimeMessageEntry[] = [
      { message: { role: "system", content: "base system" } },
      { message: { role: "user", content: "turn 1" }, metadata: { source: "real_user" } },
      { message: { role: "assistant", content: [sig1, { type: "text", text: "reply 1" }] } },
      { message: { role: "user", content: "turn 2" }, metadata: { source: "real_user" } },
      { message: { role: "assistant", signedReasoningReset: true, content: [sig2, { type: "text", text: "reply 2" }] } },
      { message: { role: "user", content: "turn 3" }, metadata: { source: "real_user" } },
      { message: { role: "assistant", content: [sig3, { type: "text", text: "reply 3" }] } },
      { message: { role: "user", content: "turn 4" }, metadata: { source: "real_user" } },
      { message: { role: "assistant", signedReasoningReset: true, content: [sig2] } },
      {
        message: { role: "user", content: "Continue 2." },
        metadata: { source: OUTPUT_TOKEN_CONTINUATION_SOURCE },
      },
    ];
    const projectedSecondReset = buildProviderRequestMessages({
      entries: entriesWithSecondReset,
      useMidConversationSystem: true,
      dropReasoningOnlyOrBlankAssistants: true,
    });
    assert.equal(projectedSecondReset.messages.at(-1)!.role, "user");
    assert.equal(projectedSecondReset.messages.at(-1)!.signedReasoningReset, true);

    // 5. Cold-resume parity when persisted reasoning-only assistant carries metadata.signedReasoningReset: true
    const sessionId = createSessionId();
    const u1Id = createMessageId();
    const a1Id = createMessageId();
    const u2Id = createMessageId();
    const a2Id = createMessageId();
    const contId = createMessageId();
    const now = Date.now();
    const persisted: MessageWithParts[] = [
      {
        info: { id: u1Id, sessionID: sessionId, role: "user", time: { created: now }, agent: "orvlet-agent" },
        parts: [{ id: createPartId(), sessionID: sessionId, messageID: u1Id, type: "text", text: "turn 1" }],
      },
      {
        info: {
          id: a1Id,
          sessionID: sessionId,
          role: "assistant",
          parentID: u1Id,
          time: { created: now + 1 },
          providerId: PROVIDER_ID,
          modelId: MODEL_ID,
          mode: "build",
          agent: "orvlet-agent",
          path: { cwd: "/tmp", root: "/tmp" },
          cost: 0,
          tokens: { total: 10, input: 5, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
        },
        parts: [
          {
            id: createPartId(),
            sessionID: sessionId,
            messageID: a1Id,
            type: "reasoning",
            blockIndex: 0,
            text: "stale thought",
            metadata: { anthropic: { signature: "sig-old" } },
            time: { start: now + 1 },
          },
          { id: createPartId(), sessionID: sessionId, messageID: a1Id, type: "text", blockIndex: 1, text: "old reply" },
        ],
      },
      {
        info: { id: u2Id, sessionID: sessionId, role: "user", time: { created: now + 2 }, agent: "orvlet-agent" },
        parts: [{ id: createPartId(), sessionID: sessionId, messageID: u2Id, type: "text", text: "turn 2" }],
      },
      {
        info: {
          id: a2Id,
          sessionID: sessionId,
          role: "assistant",
          parentID: u2Id,
          time: { created: now + 3 },
          providerId: PROVIDER_ID,
          modelId: MODEL_ID,
          mode: "build",
          agent: "orvlet-agent",
          path: { cwd: "/tmp", root: "/tmp" },
          cost: 0,
          tokens: { total: 10, input: 5, output: 5, reasoning: 5, cache: { read: 0, write: 0 } },
          metadata: { signedReasoningReset: true },
        },
        parts: [
          {
            id: createPartId(),
            sessionID: sessionId,
            messageID: a2Id,
            type: "reasoning",
            blockIndex: 0,
            text: "repaired thought",
            metadata: { anthropic: { signature: "sig-repaired" } },
            time: { start: now + 3 },
          },
        ],
      },
      {
        info: {
          id: contId,
          sessionID: sessionId,
          role: "user",
          time: { created: now + 4 },
          agent: "orvlet-agent",
          synthetic: true,
          visibility: "model-only",
          metadata: { runtimeMessage: { source: OUTPUT_TOKEN_CONTINUATION_SOURCE } },
        },
        parts: [{ id: createPartId(), sessionID: sessionId, messageID: contId, type: "text", text: "Continue directly." }],
      },
    ];
    const coldHistory = new MessageHistoryImpl();
    await hydrateMessageHistoryFromSession({ history: coldHistory, messages: persisted });
    const coldProjected = buildProviderRequestMessages({
      entries: coldHistory.toRuntimeEntries(),
      useMidConversationSystem: true,
      dropReasoningOnlyOrBlankAssistants: true,
    });
    assert.equal(coldProjected.messages.filter((m) => m.role === "assistant").length, 1);
    assert.equal(coldProjected.messages.at(-1)!.signedReasoningReset, true);
  });
});

describe("Row #3321: Persisted output-limit Continue entries", () => {
  test("appendOutputTokenContinuation persists hidden model-only user message, does not move latestConversationMessageId, and cold-resumes byte-identically", async () => {
    const { runtime, store, history, traceContext } = createHarnessRuntime();
    const userMsgId = createMessageId();
    const partialMsgId = createMessageId();
    const created = Date.now();
    runtime.latestConversationMessageId = partialMsgId;

    // Seed initial user + truncated partial assistant in both live history and store
    history.addUser("Write a long essay", { source: "real_user" });
    history.addEntries(
      buildAssistantEntries({
        blocks: [{ kind: "content", block: { type: "text", text: "Part 1...", blockIndex: 0 } }],
        model: { providerId: PROVIDER_ID, modelId: MODEL_ID },
      }),
    );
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
      text: "Write a long essay",
    });
    await store.saveMessage({
      id: partialMsgId,
      sessionID: runtime.sessionId,
      role: "assistant",
      parentID: userMsgId,
      time: { created: created + 1 },
      providerId: PROVIDER_ID,
      modelId: MODEL_ID,
      mode: "build",
      agent: "orvlet-agent",
      path: { cwd: "/tmp", root: "/tmp" },
      cost: 0,
      tokens: { total: 20, input: 10, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
      finish: "length",
    });
    await store.savePart({
      id: createPartId(),
      sessionID: runtime.sessionId,
      messageID: partialMsgId,
      type: "text",
      text: "Part 1...",
      blockIndex: 0,
    });

    const state = {
      model: createFakeModel(),
      turnRequestState: {
        entries: history.toRuntimeEntries(),
        outputTokenContinuationCount: 0,
      },
      turnTraceContext: { ...traceContext, turnId: createTurnId() },
    } as unknown as RegularTurnLoopState;

    await appendOutputTokenContinuation(runtime, state);

    assert.equal(runtime.latestConversationMessageId, partialMsgId, "must not advance latestConversationMessageId");
    assert.equal(state.turnRequestState.outputTokenContinuationCount, 1);

    // Persisted Continue survives filterTurnLocalRequestEntries (unlike legacy queryScope entries)
    const filtered = filterTurnLocalRequestEntries(state.turnRequestState.entries);
    assert.equal(filtered.length, 3);
    assert.equal(filtered[2]!.metadata?.source, OUTPUT_TOKEN_CONTINUATION_SOURCE);

    // Verify stored message is hidden model-only synthetic user
    const persistedMessages = store.getMessagesWithParts();
    const persistedContinue = persistedMessages[2]!;
    assert.equal(persistedContinue.info.role, "user");
    assert.equal(persistedContinue.info.synthetic, true);
    assert.equal(persistedContinue.info.visibility, "model-only");
    assert.equal(persistedContinue.info.semantics?.uiVisibility, "hidden");
    assert.equal(persistedContinue.info.semantics?.providerVisibility, "visible");

    // Cold resume must produce byte-identical provider request messages and NOT count Continue as latest real user
    const coldHistory = new MessageHistoryImpl();
    await hydrateMessageHistoryFromSession({ history: coldHistory, messages: persistedMessages });

    const liveProjection = buildProviderRequestMessages({ entries: history.toRuntimeEntries() });
    const coldProjection = buildProviderRequestMessages({ entries: coldHistory.toRuntimeEntries() });

    assert.deepEqual(coldProjection.messages, liveProjection.messages);
    assert.equal(coldProjection.messages[2]!.role, "user");
    assert.equal(coldProjection.messages[2]!.content, OUTPUT_TOKEN_CONTINUE_PROMPT);
    assert.equal(
      coldProjection.diagnostics.latestRealUserMessageIndex,
      0,
      "Continue prompt must not replace the latest real user index",
    );
  });
});

describe("Row #3321: Persistent runtime/prompt_snapshot with promptProfileDigest invalidation", () => {
  test("preserves frozen system prompt across app upgrades while invalidating on user Prompt Profile edits and /reload", async () => {
    const store = createInMemorySessionStore();
    const harness1 = createHarnessRuntime({
      sessionStore: store,
      systemMessages: [{ role: "system", content: "SYSTEM_RENDER_V1" }],
      config: { systemPromptProfile: "frontier-full", language: "en" },
    });
    const model = createFakeModel();

    // First turn builds and records snapshot
    rebuildContextPrefix(harness1.runtime, { model });
    await recordPromptSnapshot(harness1.runtime, {
      model,
      entries: harness1.history.toRuntimeEntries(),
      traceContext: harness1.traceContext,
    });
    assert.ok(harness1.runtime.promptSnapshot);
    assert.equal(harness1.runtime.promptSnapshot.system[0]!.content, "SYSTEM_RENDER_V1");
    assert.equal(
      harness1.runtime.promptSnapshot.promptProfileDigest,
      computePromptProfileDigest(harness1.runtime, model),
    );

    // Simulate app upgrade (appVersion 2.0.0, built-in system copy changed to V2) with UNCHANGED user prompt profile
    const harnessUpgraded = createHarnessRuntime({
      sessionStore: store,
      systemMessages: [{ role: "system", content: "SYSTEM_RENDER_V2_APP_UPGRADE" }],
      config: { systemPromptProfile: "frontier-full", language: "en" },
    });
    harnessUpgraded.runtime.sessionId = harness1.runtime.sessionId;
    harnessUpgraded.runtime.appVersion = "2.0.0";

    await loadPromptSnapshot(harnessUpgraded.runtime, harnessUpgraded.traceContext);
    assert.ok(promptSnapshotFor(harnessUpgraded.runtime, model));
    rebuildContextPrefix(harnessUpgraded.runtime, { model });

    const upgradedEntries = harnessUpgraded.history.toRuntimeEntries();
    assert.equal(
      upgradedEntries[0]!.kind !== "attachment" ? upgradedEntries[0]!.message.content : "",
      "SYSTEM_RENDER_V1",
      "app upgrade with unchanged user Prompt Profile must reuse frozen system bytes for cache stability",
    );
    assert.equal(
      upgradedEntries[1]!.kind === "attachment" ? upgradedEntries[1]!.content : "",
      "META_CTX",
      "meta-user attachments must remain intact alongside frozen system messages",
    );

    // User edits their Prompt Profile -> digest changes -> snapshot invalidated
    harnessUpgraded.runtime.config.systemPromptProfile = "compact-mid";
    assert.equal(
      promptSnapshotFor(harnessUpgraded.runtime, model),
      undefined,
      "editing user Prompt Profile must invalidate the cached snapshot",
    );
    rebuildContextPrefix(harnessUpgraded.runtime, { model });
    const editedEntries = harnessUpgraded.history.toRuntimeEntries();
    assert.equal(
      editedEntries[0]!.kind !== "attachment" ? editedEntries[0]!.message.content : "",
      "SYSTEM_RENDER_V2_APP_UPGRADE",
    );
    // Recording overwrites snapshot with the new promptProfileDigest
    await recordPromptSnapshot(harnessUpgraded.runtime, {
      model,
      entries: editedEntries,
      traceContext: harnessUpgraded.traceContext,
    });
    assert.equal(
      harnessUpgraded.runtime.promptSnapshot?.promptProfileDigest,
      computePromptProfileDigest(harnessUpgraded.runtime, model),
    );

    // Explicit `/reload` clears snapshot and writes `{ cleared: true }` tombstone
    await reloadContextSources(harnessUpgraded.runtime, harnessUpgraded.traceContext);
    assert.equal(harnessUpgraded.runtime.promptSnapshot, null);
    const savedRows = await store.sessionEntries({
      sessionID: String(harnessUpgraded.runtime.sessionId),
      type: SESSION_ENTRY_PROMPT_SNAPSHOT,
    });
    assert.deepEqual(savedRows.at(-1)?.data, { cleared: true });

    // Cold resume after `/reload` loads `null` tombstone and rebuilds fresh system prompt
    const harnessAfterReload = createHarnessRuntime({
      sessionStore: store,
      systemMessages: [{ role: "system", content: "SYSTEM_RENDER_V3_RELOADED" }],
      config: { systemPromptProfile: "compact-mid", language: "en" },
    });
    harnessAfterReload.runtime.sessionId = harness1.runtime.sessionId;
    await loadPromptSnapshot(harnessAfterReload.runtime, harnessAfterReload.traceContext);
    assert.equal(harnessAfterReload.runtime.promptSnapshot, null);
    rebuildContextPrefix(harnessAfterReload.runtime, { model });
    const reloadedEntries = harnessAfterReload.history.toRuntimeEntries();
    assert.equal(
      reloadedEntries[0]!.kind !== "attachment" ? reloadedEntries[0]!.message.content : "",
      "SYSTEM_RENDER_V3_RELOADED",
    );
  });

  test("excludes subagents, execution-scoped overrides, and handles model switches, forks, and store errors gracefully", async () => {
    const store = createInMemorySessionStore();
    const modelA = createFakeModel({ modelId: MODEL_ID });
    const modelB = createFakeModel({ modelId: OTHER_MODEL_ID });

    // Subagent and workflow child runtimes never record or read snapshots
    const subagent = createHarnessRuntime({ sessionStore: store, taskType: "subagent_child" });
    await recordPromptSnapshot(subagent.runtime, {
      model: modelA,
      entries: [{ message: { role: "system", content: "SUBAGENT_SYS" } }],
      traceContext: subagent.traceContext,
    });
    assert.equal(subagent.runtime.promptSnapshot, undefined);

    const subagentCtx = createHarnessRuntime({
      sessionStore: store,
      config: { subagentContext: { agentPrompt: "child prompt" } },
    });
    await recordPromptSnapshot(subagentCtx.runtime, {
      model: modelA,
      entries: [{ message: { role: "system", content: "SUBAGENT_CTX_SYS" } }],
      traceContext: subagentCtx.traceContext,
    });
    assert.equal(subagentCtx.runtime.promptSnapshot, undefined);

    // Main runtime: execution-scoped override is skipped; session model records
    const main = createHarnessRuntime({ sessionStore: store });
    await recordPromptSnapshot(main.runtime, {
      model: modelA,
      modelSelectionScope: "execution",
      entries: [{ message: { role: "system", content: "EXEC_ONLY" } }],
      traceContext: main.traceContext,
    });
    assert.equal(main.runtime.promptSnapshot, undefined);

    await recordPromptSnapshot(main.runtime, {
      model: modelA,
      entries: [{ message: { role: "system", content: "MAIN_A" } }],
      traceContext: main.traceContext,
    });
    assert.ok(promptSnapshotFor(main.runtime, modelA));
    assert.equal(promptSnapshotFor(main.runtime, modelB), undefined, "different model does not reuse snapshot");

    // Fork copy helper duplicates active snapshot to child session
    const childSessionId = createSessionId();
    const forkedEntry = buildForkedPromptSnapshotEntry(main.runtime, childSessionId);
    assert.ok(forkedEntry);
    await copyPromptSnapshotToFork(main.runtime, childSessionId, main.traceContext);
    const childEntries = await store.sessionEntries({
      sessionID: String(childSessionId),
      type: SESSION_ENTRY_PROMPT_SNAPSHOT,
    });
    assert.equal(childEntries.length, 1);
    assert.equal(parsePromptSnapshot(childEntries[0]!.data)?.system[0]!.content, "MAIN_A");

    // Store read/write errors warn without throwing
    store.setFailWrites(true);
    const hadSnapshot = await clearPromptSnapshot(main.runtime, main.traceContext);
    assert.equal(hadSnapshot, true);
    assert.ok(main.warnings.some((w) => w.context?.event === "prompt_snapshot.write_failed"));

    store.setFailReads(true);
    await loadPromptSnapshot(main.runtime, main.traceContext);
    assert.equal(main.runtime.promptSnapshot, undefined);
    assert.ok(main.warnings.some((w) => w.context?.event === "prompt_snapshot.read_failed"));

    // Invalid persisted payloads parse safely to undefined
    assert.equal(parsePromptSnapshot(null), undefined);
    assert.equal(parsePromptSnapshot({ model: { providerId: 123 }, system: [] }), undefined);
    assert.equal(parsePromptSnapshot({ cleared: true }), null);
  });
});

test("result extraction merges an index once and preserves the grouped tool arguments", () => {
  const grouped = { id: "first", name: "Read", input: { file_path: "one" } };
  const result = extractToolCallsFromResult.call({} as AgentRuntimeInternal, {
    responses: [{ toolCalls: [grouped, { ...grouped, id: "second", blockIndex: 3 }] }],
    toolCalls: [
      { ...grouped, blockIndex: 0, input: { file_path: "ignored" } },
      { ...grouped, id: "second", blockIndex: 8 },
      { ...grouped, id: "invalid", blockIndex: -1 },
      { ...grouped, id: "legacy" },
    ],
  });
  assert.deepEqual(result.map((call) => call.blockIndex), [0, 3, undefined, undefined]);
  assert.deepEqual(result[0]?.input, grouped.input);
  assert.equal("blockIndex" in result[3]!, false);
});
