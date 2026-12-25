import assert from "node:assert/strict";
import test from "node:test";
import type { Model, SessionEvent, SessionId } from "@orvlet/contracts";
import { createSubagentCircuitGuard, type SubagentCircuitGuard } from "../src/subagent/circuit-guard.ts";
import { AgentRuntime } from "../src/runtime/agent-runtime.ts";
import type { AgentRuntimeInternal } from "../src/runtime/internal.ts";
import { estimateMessageTokens } from "../src/compact/manual.ts";
import { autoCompactIfNeeded } from "../src/runtime/methods/compact.ts";

function fixture(abort?: AbortController, failAt?: number, repeats = 900, unicode = false, forgetFinal = false, guard?: SubagentCircuitGuard) {
  const observed: string[] = [];
  const storedEvents: SessionEvent[] = [];
  const model = { providerId: "fixture", modelId: "bounded-apple-example",
    properties: { contextWindow: 4096, inputFormat: { supportsImage: false }, supportsMidConversationSystem: false },
    optionSpecs: { maxOutputTokens: { max: 4096 } }, options: {},
    async *streamText(request: Parameters<Model["streamText"]>[0]) {
      const budget = request.options?.maxOutputTokens ?? 4096;
      assert.ok(estimateMessageTokens(request.messages) + budget < 4096, "provider rejected oversized context");
      assert.deepEqual(request.tools ?? [], [], "section summaries cannot run tools");
      observed.push(JSON.stringify(request.messages));
      if (observed.length === failAt) throw new Error("Synthetic section failure");
      if (observed.length === 1) abort?.abort();
      const markers = [...observed.at(-1)!.matchAll(/KEEP_\d{2}/gu)].map((match) => match[0]);
      const text = forgetFinal && observed.at(-1)!.includes("CRITICAL: Respond with TEXT ONLY")
        ? "The project discussion continued." : [...new Set(markers)].join(" ") || "Conversation notes.";
      yield { type: "text_start", id: "summary" } as const;
      yield { type: "text_delta", id: "summary", text } as const;
      yield { type: "text_end", id: "summary" } as const;
      yield { type: "finish", finishReason: "stop", usage: { inputTokens: 64, outputTokens: 32 } } as const;
    },
    async generateText() { throw new Error("No replacement request is authorized after a completed section"); },
  } as unknown as Model;
  const runtime = new AgentRuntime("extended-context-session" as SessionId,
    { mcp: { enabled: false }, onCompactModelCompletion: guard?.observeCompactCompletion, promptProfile: "full", workingDirectory: "/workspace" } as never,
    { eventSink: { onSessionEvent: async (event) => { guard?.observe(event); } }, eventStore: { append: async (event: SessionEvent) => { storedEvents.push(event); return event; } } as never });
  const internal = runtime as unknown as AgentRuntimeInternal;
  const entries = Array.from({ length: 14 }, (_, i) => ({ message: {
    role: i % 2 ? "assistant" : "user", content: `KEEP_${String(i).padStart(2, "0")} ${
      (unicode && i === 4 ? "😀 東京 café. " : "Synthetic history. ").repeat(repeats)}`,
  } }));
  internal.messageHistory.addEntries(entries as never);
  return { runtime, internal, model, entries, observed, storedEvents };
}

test("a conversation larger than an Apple-sized window is summarized in bounded requests without losing source sections", async (t) => {
  const f = fixture(); t.after(() => f.runtime.beginShutdown());
  const originals = structuredClone(f.entries);
  const events: SessionEvent[] = [];
  const result = await f.internal.compactActiveConversation(undefined, f.internal.rootTraceContext, events, { model: f.model });
  assert.equal(result.outcome, "compacted");
  assert.ok(f.observed.length > 2, "the model processes ordered sections and a reduction");
  for (let i = 0; i < 14; i++) assert.match(JSON.stringify(result.entries), new RegExp(`KEEP_${String(i).padStart(2, "0")}`, "u"));
  assert.deepEqual(f.entries, originals);
  assert.equal(events.filter((event) => event.type === "model_request").length, f.observed.length);
  assert.equal(events.filter((event) => event.type === "compact_boundary").length, 1);
});

test("concise section facts survive a final narrative that omits them", async (t) => {
  const f = fixture(undefined, undefined, 900, false, true); t.after(() => f.runtime.beginShutdown());
  const result = await f.internal.compactActiveConversation(undefined, f.internal.rootTraceContext, [], { model: f.model });
  assert.equal(result.outcome, "compacted");
  assert.match(JSON.stringify(result.entries), /The project discussion continued/u);
  for (let i = 0; i < 14; i++) assert.match(JSON.stringify(result.entries), new RegExp(`KEEP_${String(i).padStart(2, "0")}`, "u"));
});

test("cancelling a bounded summary preserves the original active history", async (t) => {
  const abort = new AbortController(); const f = fixture(abort); t.after(() => f.runtime.beginShutdown());
  const before = structuredClone(f.internal.messageHistory.borrowReadOnlyRuntimeEntries());
  const events: SessionEvent[] = [];
  await assert.rejects(f.internal.compactActiveConversation(undefined, f.internal.rootTraceContext, events,
    { model: f.model, abortSignal: abort.signal }));
  assert.deepEqual(f.internal.messageHistory.borrowReadOnlyRuntimeEntries(), before);
  assert.equal(events.some((event) => event.type === "compact_boundary"), false);
  assert.equal(f.observed.length, 1);
});

test("a failed later section cannot commit a partial summary", async (t) => {
  const f = fixture(undefined, 2); t.after(() => f.runtime.beginShutdown());
  const before = structuredClone(f.internal.messageHistory.borrowReadOnlyRuntimeEntries());
  const events: SessionEvent[] = [];
  await assert.rejects(f.internal.compactActiveConversation(undefined, f.internal.rootTraceContext, events, { model: f.model }));
  assert.equal(f.observed.length, 2);
  assert.deepEqual(f.internal.messageHistory.borrowReadOnlyRuntimeEntries(), before);
  assert.equal(events.some((event) => event.type === "compact_boundary"), false);
});

test("ordered source sections retain Unicode and can reconstruct the original text", async (t) => {
  const f = fixture(undefined, undefined, 900, true); t.after(() => f.runtime.beginShutdown());
  await f.internal.compactActiveConversation(undefined, f.internal.rootTraceContext, [], { model: f.model });
  const sections = f.observed.flatMap((request) => {
    const text: string = JSON.parse(request)[0].content;
    const match = /\n\nQuoted conversation data, pass 1, section \d+:\n([\s\S]*)$/u.exec(text);
    return match ? [match[1]!] : [];
  });
  const reconstructed = JSON.parse(sections.join(""));
  assert.deepEqual(reconstructed.map((message: { content: string }) => message.content), f.entries.map((entry) => entry.message.content));
  for (const section of sections) {
    assert.equal(/[\uD800-\uDBFF]$/u.test(section), false);
    assert.equal(/^[\uDC00-\uDFFF]/u.test(section), false);
  }
});

test("bounded summaries include tool records without persisting turn-only continuation instructions", async (t) => {
  const f = fixture(); t.after(() => f.runtime.beginShutdown());
  const toolEntries = [
    { message: { role: "assistant" as const, content: "", toolCalls: [
      { id: "read-1", name: "Read", input: { path: "/workspace/KEEP_90.txt" } },
    ] } },
    { message: { role: "tool" as const, toolCallId: "read-1", name: "Read", content: "KEEP_91 tool result" } },
    { message: { role: "user" as const, content: "EPHEMERAL_CONTINUATION" }, queryScope: "output_token_continuation" as const },
  ];
  f.internal.messageHistory.addEntries(toolEntries as never);
  const events: SessionEvent[] = [];
  const result = await f.internal.compactActiveConversation(undefined, f.internal.rootTraceContext, events, { model: f.model });
  assert.equal(result.outcome, "compacted");
  assert.match(JSON.stringify(result.entries), /KEEP_90/u);
  assert.match(JSON.stringify(result.entries), /KEEP_91/u);
  assert.doesNotMatch(JSON.stringify(events), /EPHEMERAL_CONTINUATION/u);
  assert.doesNotMatch(f.observed.join(""), /EPHEMERAL_CONTINUATION/u);
  assert.equal(result.tokenCount, estimateMessageTokens(result.entries.map((entry) => entry.message).filter(Boolean) as never));
});

test("automatic compaction continues a long conversation and retains the latest complete round", async (t) => {
  const f = fixture(undefined, undefined, 90); t.after(() => f.runtime.beginShutdown());
  // Automatic compaction runs after admission of the next user message. Runtime rounds
  // start at an assistant response and include that subsequent user input.
  const followup = { message: { role: "user" as const, content: "Continue from the existing decisions. KEEP_14" } };
  f.internal.messageHistory.addEntries([followup]);
  const state = { entries: f.internal.messageHistory.borrowReadOnlyRuntimeEntries() };
  const events: SessionEvent[] = [];
  const result = await autoCompactIfNeeded.call(f.internal, f.internal.rootTraceContext, events, undefined, {
    model: f.model, turnRequestState: state, rapidRefill: { shouldBlock: false },
  } as never);
  assert.equal(result, "compacted");
  for (const latest of [f.entries.at(-1)!, followup]) assert.ok(state.entries.some((entry) => JSON.stringify(entry).includes(latest.message.content)));
  for (let i = 0; i < 15; i++) assert.match(JSON.stringify(state.entries), new RegExp(`KEEP_${String(i).padStart(2, "0")}`, "u"));
  assert.ok(estimateMessageTokens(state.entries.map((entry) => entry.message).filter(Boolean) as never) < 2560);
});

test("each bounded summary charges the child before the next provider call", async (t) => {
  const stop = new AbortController();
  const guard = createSubagentCircuitGuard({ limits: { maxTokens: 96 }, onTrip: () => stop.abort() });
  const f = fixture(undefined, undefined, 900, false, false, guard);
  t.after(() => f.runtime.beginShutdown());
  const before = structuredClone(f.internal.messageHistory.borrowReadOnlyRuntimeEntries());
  const events: SessionEvent[] = [];
  await assert.rejects(f.internal.compactActiveConversation(undefined, f.internal.rootTraceContext, events,
    { model: f.model, abortSignal: stop.signal }));
  assert.equal(guard.tripped?.turns, 1);
  assert.equal(guard.tripped?.tokens, 96);
  assert.equal(f.observed.length, 1);
  assert.equal(events.filter(e => e.type === "model_request").length, 2);
  assert.equal(events.some(e => e.type === "compact_boundary"), false);
  assert.deepEqual(f.internal.messageHistory.borrowReadOnlyRuntimeEntries(), before);
});

test("a committed bounded summary charges each section once, including the final reduction", async (t) => {
  const guard = createSubagentCircuitGuard({ limits: { maxTokens: 100_000, maxTurns: 500 }, onTrip: () => {} });
  const f = fixture(undefined, undefined, 900, false, false, guard);
  t.after(() => f.runtime.beginShutdown());
  const events: SessionEvent[] = [];
  const result = await f.internal.compactActiveConversation(undefined, f.internal.rootTraceContext, events, { model: f.model });
  assert.equal(result.outcome, "compacted");
  assert.ok(f.observed.length > 2);
  assert.equal(events.filter(e => e.type === "model_complete").length, 1);
  guard.observe(events.find(e => e.type === "model_request")!);
  guard.observe({ ...events.find(e => e.type === "model_complete")!, payload: { usage: { outputTokens: 100_001 } } });
  assert.equal(guard.tripped?.tokens, f.observed.length * 96 + 100_001);
  assert.equal(guard.tripped?.turns, f.observed.length + 1);
});
