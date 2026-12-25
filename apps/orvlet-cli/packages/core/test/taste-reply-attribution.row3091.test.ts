import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { tasteAttributionForRequest, externalTasteAttribution, persistTasteRequestStart } from "../src/runtime/methods/taste-reply-attribution.ts";
import { runModelTextRequest } from "../src/runtime/methods/model.ts";
import { createModelStreamingEventQueue } from "../src/runtime/methods/model-streaming-event-queue.ts";
import { createTasteWorkspaceInstructionContributor } from "../../../../../packages/services/src/personalization/tasteInstructions.ts";
import { composeWorkspaceInstructions } from "../../../../../packages/services/src/workspace-instructions/workspaceInstructions.ts";

const text = "These style preferences were learned locally.\n- Use single quotes.";
const snapshot = { contributionText: text, preferences: [{ id: "js:quotes", text: "Use single quotes." }] };
const workspaceInstructions = `## Learned style preferences\n${text}`;
const messages = [{ role: "user", content: `# Workspace instructions\n${workspaceInstructions}` }] as never;

test("actual assembled request freezes preference IDs, labels and hash, not later profile state", () => {
  const receipt = tasteAttributionForRequest({ tasteInstructionSnapshot: snapshot, workspaceInstructions }, messages)!;
  assert.equal(receipt.instructionHash, createHash("sha256").update(text).digest("hex"));
  const edited = { contributionText: "- Use double quotes.", preferences: [{ id: "js:quotes", text: "Use double quotes." }] };
  const next = tasteAttributionForRequest({ tasteInstructionSnapshot: edited, workspaceInstructions: `## Learned style preferences\n${edited.contributionText}` }, [{ role: "user", content: `# Workspace instructions\n## Learned style preferences\n${edited.contributionText}` }])!;
  assert.equal(receipt.preferences[0]?.text, "Use single quotes.");
  assert.equal(next.preferences[0]?.text, "Use double quotes.");
  next.preferences[0]!.text = "Changed after capture";
  assert.equal(edited.preferences[0]?.text, "Use double quotes.", "the record does not mutate materialization");
});

test("missing, partial, malformed and child contributions never claim preferences fired", () => {
  assert.equal(tasteAttributionForRequest({}, messages), undefined);
  assert.equal(tasteAttributionForRequest({ tasteInstructionSnapshot: snapshot, workspaceInstructions }, [{ role: "user", content: text.slice(0, 20) }]), undefined);
  assert.equal(tasteAttributionForRequest({ tasteInstructionSnapshot: snapshot, workspaceInstructions, subagentContext: {} as never }, messages), undefined);
  assert.equal(tasteAttributionForRequest({ tasteInstructionSnapshot: { ...snapshot, preferences: [{ id: "x", text: "x".repeat(301) }] } }, messages), undefined);
  assert.deepEqual(tasteAttributionForRequest({ tasteInstructionSnapshot: { contributionText: "", preferences: [] } }, [])?.preferences, []);
  assert.deepEqual(externalTasteAttribution().preferences, []);
  assert.equal(externalTasteAttribution().source, "external-agent");
});

test("the canonical step-start part receives a request receipt and streaming carries that same fact", async () => {
  const parts: unknown[] = [];
  const events: unknown[] = [];
  const runtime = { config: { tasteInstructionSnapshot: snapshot, workspaceInstructions }, sessionId: "task-a", persistPart: async (part: unknown) => parts.push(structuredClone(part)) };
  const receipt = await persistTasteRequestStart(runtime as never, "message-a" as never, {} as never, messages);
  assert.deepEqual((parts[0] as { tasteAttribution: unknown }).tasteAttribution, receipt);
  assert.equal((parts[0] as { messageID: string }).messageID, "message-a");
  const queue = createModelStreamingEventQueue({ events: [], traceContext: {} as never, tasteAttribution: receipt,
    runtime: { emitModelStreamingEvent: async (payload: unknown) => events.push(payload) } as never });
  queue.enqueue({ kind: "text_start", delta: "", done: false, assistantMessageId: "message-a" as never });
  queue.enqueue({ kind: "text_delta", delta: "Reply", done: false, assistantMessageId: "message-a" as never });
  await queue.drain();
  assert.deepEqual(events.map((event) => (event as { tasteAttribution: unknown }).tasteAttribution), [receipt, undefined]);
});

test("Host composition callback freezes the exact contributor snapshot, including paused none", async () => {
  for (const paused of [false, true]) {
    let captured;
    const contributor = createTasteWorkspaceInstructionContributor({
      get: async () => ({ tasteProfile: { paused, userPreferences: [{ id: "user-test", text: "Keep functions small." }] } }),
      update: async () => undefined,
    }, undefined, (value) => { captured = value; });
    const workspaceInstructions = await composeWorkspaceInstructions([contributor], { sessionId: "task", workspacePath: "/workspace", workspaceIdentity: "remote-owner" });
    const receipt = tasteAttributionForRequest({ tasteInstructionSnapshot: captured, workspaceInstructions }, workspaceInstructions ? [{ role: "user", content: `# Workspace instructions\n${workspaceInstructions}` }] : []);
    assert.equal(receipt?.preferences.length, paused ? 0 : 1);
  }
});

for (const [stream, cancel] of [[false, false], [true, false], [false, true]]) test(`${stream ? "streaming" : "non-streaming"}${cancel ? " cancelled" : ""} public model request boundary persists the exact admitted contribution`, async () => {
  const parts: unknown[] = []; const streamed: unknown[] = []; const calls: unknown[] = [];
  const controller = new AbortController();
  const runtime = {
    config: { tasteInstructionSnapshot: snapshot, workspaceInstructions }, agentTelemetry: { actorKind: "main" },
    sessionId: "task", workingDirectory: "/fixture", workspaceRoot: "/fixture", sessionStore: {},
    createModelStatusSink: () => undefined, buildContextUsageSnapshot: () => ({}),
    buildContextUsageBreakdownFromSnapshot: () => [], logContextUsageSnapshot: () => {},
    emitModelStreamingEvent: async (payload: unknown) => streamed.push(payload),
    persistPart: async (part: unknown) => parts.push(structuredClone(part)), shouldStreamModelText: () => stream,
  };
  const result = { text: "Done", finishReason: "stop", usage: { outputTokens: 1 } };
  const model = { providerId: "fixture", modelId: "fixture", properties: { inputFormat: { supportsImage: false }, contextWindow: 10000 },
    generateText: async (request: unknown) => { calls.push(request); if (cancel) controller.abort(); return result; },
    streamText: async function* (request: unknown) { calls.push(request); yield { type: "text_delta", text: "Done" }; yield { type: "finish", finishReason: "stop", usage: result.usage }; },
  };
  await runModelTextRequest.call(runtime as never, { model, messages, abortSignal: controller.signal, tools: [], traceContext: { traceId: "trace", spanId: "span", turnId: "turn", sessionId: "task" }, events: [], assistantMessageId: "assistant" } as never);
  assert.equal(calls.length, 1);
  const recorded = (parts[0] as { tasteAttribution: unknown }).tasteAttribution;
  assert.deepEqual(recorded, tasteAttributionForRequest(runtime.config, (calls[0] as { messages: never }).messages));
  assert.equal(streamed.some((payload) => (payload as { tasteAttribution?: unknown }).tasteAttribution), !cancel);
});
