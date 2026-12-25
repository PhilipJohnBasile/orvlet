// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/extensions-custom-compaction.test.ts
// Custom compaction is exercised through the real active-compaction method: the admitted provider
// sees only the selected snapshot, and successful output uses normal timeline/history persistence.
import assert from "node:assert/strict";
import test from "node:test";
import type { Model, SessionEvent, SessionId } from "@orvlet/contracts";
import type { RuntimeExtensionPort, ExtensionCompactionInput } from "../src/extensions/types.ts";
import { AgentRuntime } from "../src/runtime/agent-runtime.ts";
import type { AgentRuntimeInternal } from "../src/runtime/internal.ts";

const selectedEntries = [
  { message: { role: "user", content: "Earlier request." } },
  { message: { role: "assistant", content: "Earlier response." } },
  { message: { role: "user", content: "Current request." } },
  { message: { role: "assistant", content: "Current response." } },
];

function makeSummaryModel(onCall: () => void): Model {
  return {
    providerId: "fixture",
    modelId: "compact-summary",
    properties: {
      contextWindow: 16_384,
      inputFormat: { supportsImage: false },
      supportsMidConversationSystem: false,
    },
    optionSpecs: { maxOutputTokens: { max: 2_048 } },
    streamText: async function* () {
      onCall();
      yield { type: "text_start", id: "summary" };
      yield { type: "text_delta", id: "summary", text: "Model generated summary." };
      yield { type: "text_end", id: "summary" };
      yield { type: "finish", finishReason: "stop", usage: { inputTokens: 4, outputTokens: 5 } };
    },
    generateText: async () => ({ text: "Model generated summary.", finishReason: "stop", usage: { inputTokens: 4, outputTokens: 5 } }),
  } as unknown as Model;
}

function makeRuntime(extensionPort: RuntimeExtensionPort, taskType = "main") {
  const storedEvents: SessionEvent[] = [];
  const runtime = new AgentRuntime(
    "extension-compaction-session" as SessionId,
    {
      mcp: { enabled: false },
      promptProfile: "full",
      taskType,
      workingDirectory: "/workspace",
    } as never,
    {
      eventStore: {
        append: async (event: SessionEvent) => {
          storedEvents.push(event);
          return event;
        },
      } as never,
      extensionPort,
    },
  );
  const internal = runtime as unknown as AgentRuntimeInternal;
  internal.messageHistory.addEntries(selectedEntries as never);
  return { internal, runtime, storedEvents };
}

function extensionPort(
  invoke: (input: ExtensionCompactionInput) => Promise<{ ok: true; summary: string } | { ok: false; cancelled?: boolean }>,
): RuntimeExtensionPort {
  return {
    tools: () => [],
    eventHandlers: () => [],
    contextProviders: () => [],
    compactionProviders: () => [{ extensionId: "user:fixture", name: "fixture", invoke }],
  };
}

test("a valid extension summary persists through active compaction without a summary-model request", async (t) => {
  let modelCalls = 0;
  let capturedInput: ExtensionCompactionInput | undefined;
  const { internal, runtime } = makeRuntime(extensionPort(async (input) => {
    capturedInput = input;
    return { ok: true, summary: "Extension generated summary." };
  }));
  t.after(() => runtime.beginShutdown());

  const events: SessionEvent[] = [];
  const result = await internal.compactActiveConversation(
    undefined,
    internal.rootTraceContext,
    events,
    { model: makeSummaryModel(() => { modelCalls += 1; }) },
  );

  assert.equal(result.outcome, "compacted");
  assert.equal(modelCalls, 0);
  assert.ok(capturedInput);
  assert.equal(capturedInput.workspacePath, "/workspace");
  assert.equal(capturedInput.sessionId, "extension-compaction-session");
  assert.equal(capturedInput.trigger, "manual");
  assert.deepEqual(capturedInput.entries, selectedEntries);
  assert.ok(Object.isFrozen(capturedInput.entries));
  assert.ok(Object.isFrozen(capturedInput.entries[0]));
  assert.notStrictEqual(capturedInput.entries, internal.messageHistory.borrowReadOnlyRuntimeEntries());
  assert.equal(internal.messageHistory.borrowReadOnlyRuntimeEntries().length, 1);
  assert.match(JSON.stringify(internal.messageHistory.borrowReadOnlyRuntimeEntries()), /Extension generated summary/u);
  assert.equal(events.some((event) => event.type === "model_request" || event.type === "model_complete"), false);
  const boundary = events.find((event) => event.type === "compact_boundary");
  assert.equal((boundary?.payload as { summarySource?: string } | undefined)?.summarySource, "extension");
  assert.equal(events.some((event) => event.type === "compact_completed"), true);
});

test("extension failure falls back to the normal summary model", async (t) => {
  let providerCalls = 0;
  let modelCalls = 0;
  const { internal, runtime } = makeRuntime(extensionPort(async () => {
    providerCalls += 1;
    return { ok: false };
  }));
  t.after(() => runtime.beginShutdown());

  const events: SessionEvent[] = [];
  await internal.compactActiveConversation(
    undefined,
    internal.rootTraceContext,
    events,
    { model: makeSummaryModel(() => { modelCalls += 1; }) },
  );

  assert.equal(providerCalls, 1);
  assert.equal(modelCalls, 1);
  assert.match(JSON.stringify(internal.messageHistory.borrowReadOnlyRuntimeEntries()), /Model generated summary/u);
  const boundary = events.find((event) => event.type === "compact_boundary");
  assert.equal((boundary?.payload as { summarySource?: string } | undefined)?.summarySource, "model");
  assert.equal(events.some((event) => event.type === "model_request"), true);
});

test("absence of a compaction provider preserves ordinary model summarization", async (t) => {
  let modelCalls = 0;
  const { internal, runtime } = makeRuntime({
    tools: () => [],
    eventHandlers: () => [],
    contextProviders: () => [],
    compactionProviders: () => [],
  });
  t.after(() => runtime.beginShutdown());

  const events: SessionEvent[] = [];
  await internal.compactActiveConversation(
    undefined,
    internal.rootTraceContext,
    events,
    { model: makeSummaryModel(() => { modelCalls += 1; }) },
  );

  assert.equal(modelCalls, 1);
  assert.match(JSON.stringify(internal.messageHistory.borrowReadOnlyRuntimeEntries()), /Model generated summary/u);
  assert.equal(events.some((event) => event.type === "model_request"), true);
});

test("subagent runtimes cannot invoke a registered compaction provider", async (t) => {
  let providerCalls = 0;
  let modelCalls = 0;
  const { internal, runtime } = makeRuntime(extensionPort(async () => {
    providerCalls += 1;
    return { ok: true, summary: "Should not be used by a subagent." };
  }), "subagent_child");
  t.after(() => runtime.beginShutdown());

  const events: SessionEvent[] = [];
  await internal.compactActiveConversation(
    undefined,
    internal.rootTraceContext,
    events,
    { model: makeSummaryModel(() => { modelCalls += 1; }) },
  );

  assert.equal(providerCalls, 0);
  assert.equal(modelCalls, 1);
});

test("Stop aborts the extension handler and does not start the summary model", async (t) => {
  let modelCalls = 0;
  let signalStarted!: (signal: AbortSignal) => void;
  const started = new Promise<AbortSignal>((resolve) => { signalStarted = resolve; });
  const { internal, runtime } = makeRuntime(extensionPort((input) => {
    signalStarted(input.signal);
    return new Promise((resolve) => {
      input.signal.addEventListener("abort", () => resolve({ ok: false, cancelled: true }), { once: true });
    });
  }));
  t.after(() => runtime.beginShutdown());

  const controller = new AbortController();
  const events: SessionEvent[] = [];
  const operation = internal.compactActiveConversation(
    undefined,
    internal.rootTraceContext,
    events,
    { abortSignal: controller.signal, model: makeSummaryModel(() => { modelCalls += 1; }) },
  );
  const providerSignal = await started;
  controller.abort();

  await assert.rejects(operation);
  assert.equal(providerSignal.aborted, true);
  assert.equal(modelCalls, 0);
  assert.equal(events.some((event) => event.type === "model_request" || event.type === "compact_completed"), false);
});
