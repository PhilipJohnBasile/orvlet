import assert from "node:assert/strict";
import test from "node:test";
import { tasteProfileSettingsSchema } from "../packages/shared/src/taste-profile.ts";
import { orvletSessionRuntimePreferencesResultSchema } from "../packages/shared/src/orvlet-protocol/index.ts";
import { createTasteWorkspaceInstructionContributor } from "../packages/services/src/personalization/tasteInstructions.ts";
import { composeWorkspaceInstructions } from "../packages/services/src/workspace-instructions/workspaceInstructions.ts";
import { createModelStreamingEventQueue } from "../apps/orvlet-cli/packages/core/src/runtime/methods/model-streaming-event-queue.ts";
import { externalAgentStreamingPayload } from "../apps/orvlet-cli/packages/core/src/runtime/methods/external-agent-state-rows.ts";

for (const learned of [1, 64]) test(`normal profile composition admits 64 user plus ${learned} learned preferences`, async () => {
  const profile = tasteProfileSettingsSchema.parse({
    userPreferences: Array.from({ length: 64 }, (_, index) => ({ id: `user-${index}`, text: `Keep preference ${index}.` })),
    counters: Object.fromEntries(Array.from({ length: learned }, (_, index) => [`lang${index}:quotes`, { single: { for: 4, against: 0 } }])),
  });
  let snapshot: unknown;
  const contributor = createTasteWorkspaceInstructionContributor({
    get: async () => ({ tasteProfile: profile }), update: async () => undefined,
  }, undefined, (value) => { snapshot = value; });
  const workspaceInstructions = await composeWorkspaceInstructions([contributor], { sessionId: "task", workspacePath: "/fixture" });
  const result = orvletSessionRuntimePreferencesResultSchema.parse({ nativeSearchEnhancementsEnabled: false, workspaceInstructions, tasteInstructionSnapshot: snapshot });
  assert.equal(result.tasteInstructionSnapshot?.preferences.length, 64 + learned);
  assert.equal(result.workspaceInstructions, workspaceInstructions);
});

test("unrepresentable optional attribution cannot reject otherwise valid runtime preferences", () => {
  for (const tasteInstructionSnapshot of [
    { contributionText: "x".repeat(24_001), preferences: [] },
    { contributionText: "", preferences: Array.from({ length: 129 }, (_, index) => ({ id: `user-${index}`, text: "Keep it." })) },
    { contributionText: "", preferences: [{ id: "user-test", text: 5 }] },
  ]) {
    const result = orvletSessionRuntimePreferencesResultSchema.parse({ nativeSearchEnhancementsEnabled: false, workspaceInstructions: "Existing valid workspace instructions.", tasteInstructionSnapshot });
    assert.equal(result.workspaceInstructions, "Existing valid workspace instructions.");
    assert.equal(result.tasteInstructionSnapshot, undefined, "unavailable metadata must not be fabricated");
  }
});

test("stream receipts are carried once per segment, including an implicit first delta", async () => {
  const receipt = { version: 1 as const, source: "workspace-instructions" as const, instructionHash: "a".repeat(64), preferences: Array.from({ length: 64 }, (_, index) => ({ id: `user-${index}`, text: "x".repeat(300) })) };
  const emitted: Array<{ kind: string; tasteAttribution?: unknown }> = [];
  const queue = createModelStreamingEventQueue({
    events: [], traceContext: {} as never, tasteAttribution: receipt,
    runtime: { emitModelStreamingEvent: async (payload: unknown) => { emitted.push(payload as typeof emitted[number]); } } as never,
  });
  const send = (kind: string, delta = "") => queue.enqueue({ kind, delta, done: false, assistantMessageId: "reply" } as never);
  for (let index = 0; index < 100; index += 1) send("text_delta", "a");
  send("text_end");
  send("text_start");
  for (let index = 0; index < 100; index += 1) send("text_delta", "b");
  send("text_end");
  await queue.drain();
  const carrying = emitted.filter((event) => event.tasteAttribution);
  assert.deepEqual(carrying.map((event) => event.kind), ["text_delta", "text_start"]);
  assert.deepEqual(carrying.map((event) => event.tasteAttribution), [receipt, receipt]);
  assert.equal(emitted.filter((event) => event.kind === "text_delta").length, 200, "all text survives metadata deduplication");
});

test("external timeline payloads attach their empty receipt at text start only", () => {
  const start = externalAgentStreamingPayload("reply" as never, "text_start", "");
  assert.deepEqual(start.tasteAttribution?.preferences, []);
  assert.equal(start.tasteAttribution?.source, "external-agent");
  for (const kind of ["text_delta", "text_end", "reasoning_start", "reasoning_delta"]) {
    assert.equal(externalAgentStreamingPayload("reply" as never, kind, "text").tasteAttribution, undefined);
  }
});
