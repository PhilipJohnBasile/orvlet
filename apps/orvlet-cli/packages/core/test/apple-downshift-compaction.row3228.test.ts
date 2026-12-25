// Synthetic model ports around the real compaction owner. Real Engine/Apple source proof is separate.
import assert from "node:assert/strict";
import test from "node:test";
import type { Model, SessionEvent, SessionId } from "@orvlet/contracts";
import { AgentRuntime } from "../src/runtime/agent-runtime.ts";
import type { AgentRuntimeInternal } from "../src/runtime/internal.ts";
import { fitContextAfterModelSwitch, contextFitLimit } from "../src/runtime/methods/model-switch-context-fit.ts";
import { estimateRuntimeEntryTokens } from "../src/runtime/helpers/compact-selection.ts";

const from = { providerId: "engine", modelId: "small-local-artifact", options: { reasoningLevel: "none" } };
const target = { providerId: "apple", modelId: "apple-foundation-model", options: { reasoningLevel: "disabled" } };
function fixture(failure = false) {
  const requests: Array<Parameters<Model["streamText"]>[0]> = [];
  const events: SessionEvent[] = [];
  const large = {
    providerId: from.providerId, modelId: from.modelId, toolCalling: "structured",
    properties: { contextWindow: 40960, inputFormat: { supportsImage: false }, supportsMidConversationSystem: false },
    optionSpecs: { maxOutputTokens: { max: 8192 }, reasoningLevel: { values: ["none"] } }, options: { reasoningLevel: "none" },
    async *streamText(request: Parameters<Model["streamText"]>[0]) {
      requests.push(request);
      if (failure) throw new Error("Synthetic summary transport failure");
      assert.deepEqual(request.tools ?? [], [], "a text summary cannot offer operational tools");
      assert.ok((request.options?.maxOutputTokens ?? Infinity) <= 1280, "summary output fits the Apple receiving budget");
      const source = JSON.stringify(request.messages);
      assert.match(source, /Quoted conversation data/u, "history is quoted rather than replayed as executable instructions");
      const markers = [...new Set(source.match(/KEEP_\d+/gu) ?? [])];
      const text = markers.join(" ") + " CEDAR is the conversation marker; all tools were denied in the Room.";
      yield { type: "text_start", id: "notes" } as const;
      yield { type: "text_delta", id: "notes", text } as const;
      yield { type: "text_end", id: "notes" } as const;
      yield { type: "finish", finishReason: "stop", usage: { inputTokens: 6490, outputTokens: 100 } } as const;
    },
    async generateText() { throw new Error(failure ? "Synthetic summary transport failure" : "No fallback after a committed response"); },
  } as unknown as Model;
  const apple = { ...large, providerId: target.providerId, modelId: target.modelId,
    properties: { ...large.properties, contextWindow: 8192 }, options: { reasoningLevel: "disabled" } } as unknown as Model;
  const runtime = new AgentRuntime("apple-downshift-6490" as SessionId,
    { mcp: { enabled: false }, promptProfile: "full", workingDirectory: "/workspace", mode: "build" } as never,
    { modelFactory: ({ selection }) => selection.providerId === "engine" ? large : apple,
      eventStore: { append: async (event: SessionEvent) => event } as never });
  const internal = runtime as unknown as AgentRuntimeInternal;
  internal.getTools = () => [{ name: "app_draft_feedback_report", inputSchema: { type: "object" } }] as never;
  internal.initializeMcp = async () => { throw new Error("Text-only downshift must not initialize MCP"); };
  const entries = Array.from({ length: 8 }, (_, index) => ({ message: {
    role: index % 2 ? "assistant" as const : "user" as const,
    content: `KEEP_${index} ` + "Historical mixed conversation. ".repeat(40),
  } }));
  const prefix = entries[1]!.message.content;
  let low = 0; let high = 50000;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    entries[1]!.message.content = prefix + "x".repeat(middle);
    if (estimateRuntimeEntryTokens(entries) < 6490) low = middle + 1; else high = middle;
  }
  entries[1]!.message.content = prefix + "x".repeat(low);
  assert.equal(estimateRuntimeEntryTokens(entries), 6490, "retained failure's exact pre-compaction token count");
  internal.messageHistory.addEntries(entries);
  internal.setSessionModelSelection(target);
  internal.pendingContextFitFrom = from;
  return { runtime, internal, apple, entries, requests, events };
}

test("6490-token Engine to Apple downshift uses a text-only bounded summary and retains all source facts", async (t) => {
  const f = fixture(); t.after(() => f.runtime.beginShutdown());
  const originals = structuredClone(f.entries);
  assert.equal(contextFitLimit(f.apple), 5120);
  const result = await fitContextAfterModelSwitch(f.internal, { model: f.apple, events: f.events, traceContext: f.internal.rootTraceContext });
  assert.equal(result.kind, "compacted");
  if (result.kind === "compacted") { assert.equal(result.before, 6490); assert.equal(result.limit, 5120); assert.equal(result.fits, true); }
  assert.ok(f.requests.length > 0);
  const after = JSON.stringify(f.internal.messageHistory.borrowReadOnlyRuntimeEntries());
  for (let i = 0; i < 8; i++) assert.match(after, new RegExp(`KEEP_${i}`, "u"));
  const quotedRequests = f.requests.map(request => request.messages.map(message => message.content).join("\n")).join("\n");
  for (const entry of originals) {
    const completeContent = JSON.stringify(entry.message.content).slice(1, -1);
    assert.ok(quotedRequests.includes(completeContent) || after.includes(completeContent), "every complete source record is summarized or preserved");
  }
  assert.deepEqual(f.entries, originals, "source entries are not mutated or truncated");
  assert.deepEqual(f.internal.getSessionModelSelection(), target);
  assert.equal(f.internal.getMode(), "build");
  assert.equal(f.events.filter(event => event.type === "compact_boundary").length, 1);
});

test("a failed downshift preserves history and its previous-model recovery route", async (t) => {
  const f = fixture(true); t.after(() => f.runtime.beginShutdown());
  const before = structuredClone(f.internal.messageHistory.borrowReadOnlyRuntimeEntries());
  await assert.rejects(fitContextAfterModelSwitch(f.internal, { model: f.apple, events: f.events, traceContext: f.internal.rootTraceContext }), /Synthetic summary transport failure/u);
  assert.deepEqual(f.internal.messageHistory.borrowReadOnlyRuntimeEntries(), before);
  assert.deepEqual(f.internal.pendingContextFitFrom, from, "retry must use the larger model again");
  assert.deepEqual(f.internal.getSessionModelSelection(), target);
  assert.equal(f.events.some(event => event.type === "compact_boundary"), false);
});

test("failed compaction cannot restore an obsolete recovery route after a newer switch", async (t) => {
  const f = fixture(); t.after(() => f.runtime.beginShutdown());
  const newer = { providerId: "engine", modelId: "newer-selection" };
  f.internal.compactActiveConversation = async () => {
    f.internal.setSessionModelSelection(newer);
    throw new Error("Superseded summary");
  };
  await assert.rejects(fitContextAfterModelSwitch(f.internal, { model: f.apple, events: f.events,
    traceContext: f.internal.rootTraceContext }), /Superseded summary/u);
  assert.equal(f.internal.pendingContextFitFrom, undefined);
  assert.deepEqual(f.internal.getSessionModelSelection(), newer);
});

test("cancelled downshift retains history and the previous-model recovery route", async (t) => {
  const f = fixture(); t.after(() => f.runtime.beginShutdown());
  const before = structuredClone(f.internal.messageHistory.borrowReadOnlyRuntimeEntries());
  const abort = new AbortController(); abort.abort(new Error("Cancelled downshift"));
  await assert.rejects(fitContextAfterModelSwitch(f.internal, { model: f.apple, events: f.events,
    abortSignal: abort.signal, traceContext: f.internal.rootTraceContext }));
  assert.deepEqual(f.internal.messageHistory.borrowReadOnlyRuntimeEntries(), before);
  assert.deepEqual(f.internal.pendingContextFitFrom, from);
  assert.equal(f.events.some(event => event.type === "compact_boundary"), false);
});
