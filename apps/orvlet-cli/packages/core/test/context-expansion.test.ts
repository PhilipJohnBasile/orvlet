import assert from "node:assert/strict";
import test from "node:test";
import { getCurrentModelInvocationContext, type Model } from "@orvlet/contracts";
import { withModelInvocationContext } from "../src/runtime/methods/runtime-model.ts";
import { expandContextForStep, requiredServingContext, withServingContext } from "../src/runtime/methods/context-expansion.ts";
import { autoCompactIfNeeded } from "../src/runtime/methods/compact.ts";
import { getAutoCompactThreshold } from "../src/compact/policy.ts";

function model(overrides: Partial<Model> = {}): Model {
  const base = {
    providerId: "fixture", modelId: "model", properties: { contextWindow: 8192, supportsMidConversationSystem: true },
    optionSpecs: { maxOutputTokens: { max: 8192 }, reasoningLevel: { values: ["default"] } },
    options: {}, deferredToolActivation: true,
    bind(options: object) { return model({ ...overrides, options }); },
    async generateText() { return { text: "answer" }; },
    async *streamText() { yield { type: "text-delta", text: "answer" }; },
    ...overrides,
  };
  return Object.freeze(base) as unknown as Model;
}

test("an immutable serving view and bind preserve credentials, task tier and provider invocation wrappers", async () => {
  const observed: string[] = [];
  const original = model({
    admitContext: async () => {
      assert.equal(getCurrentModelInvocationContext()?.requestServiceTierOverride, "flex"); observed.push("admission");
      assert.ok(getCurrentModelInvocationContext()?.refreshRuntimeHeadersBeforeAttempt);
      return { model: "model", outcome: "expanded", previousContextTokens: 8192, contextTokens: 16384, trainedContextTokens: 32768 };
    },
    generateText: async () => {
      assert.equal(getCurrentModelInvocationContext()?.requestServiceTierOverride, "flex"); observed.push("generate");
      return { text: "answer" } as never;
    },
    streamText: async function* () {
      assert.equal(getCurrentModelInvocationContext()?.requestServiceTierOverride, "flex"); observed.push("stream");
      yield { type: "text-delta", text: "answer" } as never;
    },
  });
  const wrapped = withModelInvocationContext(original, () => ({ requestServiceTierOverride: "flex",
    refreshRuntimeHeadersBeforeAttempt: async () => ({ headersApplied: true, requestAuth: { apiKey: "fixture" } }) }));
  const view = withServingContext(wrapped, 16384).bind({ maxOutputTokens: 128 });
  assert.equal(original.properties.contextWindow, 8192);
  assert.equal(view.properties.contextWindow, 16384);
  assert.equal(Object.isFrozen(view), true);
  assert.equal(view.deferredToolActivation, true);
  await view.admitContext!({ requiredContextTokens: 12000 });
  await view.generateText({ messages: [] });
  for await (const _event of view.streamText({ messages: [] })) { /* Consume the real invocation iterator. */ }
  assert.deepEqual(observed, ["admission", "generate", "stream"]);
});

test("growth happens before the real compaction decision and retains all history; refusal is durable once per turn", async () => {
  let refuse = false;
  const selected = model({ admitContext: async () => refuse
    ? { model: "model", outcome: "refused", previousContextTokens: 8192, contextTokens: 8192, trainedContextTokens: 32768, reason: "Memory is unavailable." }
    : { model: "model", outcome: "expanded", previousContextTokens: 8192, contextTokens: 16384, trainedContextTokens: 32768 } });
  const entries = Array.from({ length: 8 }, (_, i) => ({ message: { role: i % 2 ? "assistant" : "user", content: "x".repeat(3000) } }));
  const persisted: unknown[] = [];
  const runtime = {
    config: { compact: {} }, autoCompactConsecutiveFailures: 0, getTools: () => [],
    logger: { debug() {}, warn() {} },
    createEvent: (type: string, payload: unknown) => ({ type, payload }),
    appendEvent: async (event: unknown) => { persisted.push(event); },
    compactActiveConversation: async () => { assert.fail("growth leaves enough room; no summary should run"); },
  } as never;
  const state = { model: selected, currentUserMessageId: "user", turnRequestState: { entries }, turnTraceContext: { traceId: "trace", turnId: "turn" }, events: [] } as never;
  await expandContextForStep(runtime, state);
  assert.equal((state as any).model.properties.contextWindow, 16384);
  assert.equal((state as any).turnRequestState.entries, entries);
  const compact = await autoCompactIfNeeded.call(runtime, (state as any).turnTraceContext, [], undefined, {
    model: (state as any).model, turnRequestState: { entries }, rapidRefill: { shouldBlock: false },
  } as never);
  assert.equal(compact, "skipped");
  assert.match(JSON.stringify(persisted), /expanded automatically/);
  assert.deepEqual((persisted[0] as any).payload.capacityNotice, {
    anchorMessageId: "user", outcome: "expanded", previousContextTokens: 8192, contextTokens: 16384,
  });
  refuse = true;
  await expandContextForStep(runtime, state); await expandContextForStep(runtime, state);
  assert.equal((state as any).model.properties.contextWindow, 8192, "native reload capacity replaces stale larger view");
  assert.equal(persisted.length, 2);
  assert.match(JSON.stringify(persisted[1]), /Memory is unavailable/);
  const needed = requiredServingContext(6000, { maxOutputTokens: 8192 });
  assert.ok(getAutoCompactThreshold({ contextWindow: needed, maxOutputTokens: 8192 }) > 6000);
});

test("cancellation after admission cannot apply a stale capacity or emit a notice", async () => {
  const controller = new AbortController();
  const original = model({ admitContext: async () => {
    controller.abort(); return { model: "model", outcome: "expanded", previousContextTokens: 8192, contextTokens: 16384, trainedContextTokens: 32768 };
  } });
  const state = { model: original, turnRequestState: { entries: [] }, turnAbortSignal: controller.signal } as never;
  await assert.rejects(expandContextForStep({ config: {}, getTools: () => [] } as never, state));
  assert.equal((state as any).model, original);
});

test("the required count fits a non-power-of-two trained window whenever its safe budget fits", () => {
  const policy = { maxOutputTokens: 32000 };
  const budget = getAutoCompactThreshold({ ...policy, contextWindow: 128000 });
  const required = requiredServingContext(budget - 1, policy);
  assert.equal(required, 128000);
  assert.ok(required < 131072);
});

test("a short turn excludes local-only tool metadata and does not request impossible growth", async () => {
  const requested: number[] = [];
  const selected = model({ admitContext: async ({ requiredContextTokens }) => {
    requested.push(requiredContextTokens);
    return { model: "model", outcome: "unchanged", previousContextTokens: 8192,
      contextTokens: 8192, trainedContextTokens: 8192 };
  } });
  const runtime = { config: { compact: {} }, getTools: () => [{ name: "Read",
    description: "Read a file.", inputSchema: { type: "object", properties: { path: { type: "string" } } },
    outputSchema: { description: "x".repeat(40_000) }, permission: { reason: "x".repeat(40_000) } }],
    appendEvent: async () => assert.fail("a short turn needs no capacity warning") } as never;
  await expandContextForStep(runtime, { model: selected, turnRequestState: {
    entries: [{ message: { role: "user", content: "hi" } }] } } as never);
  assert.equal(requested.length, 1, "native capacity is still refreshed");
  assert.ok(requested[0]! < 8192, "local policy metadata is never sent to the model");
});

test("a first request larger than the loaded context is refused with the smallest workable context", async () => {
  const selected = model({ properties: { contextWindow: 4096, supportsMidConversationSystem: true },
    admitContext: async () => ({ model: "model", outcome: "refused", previousContextTokens: 4096, contextTokens: 4096,
      trainedContextTokens: 4096, reason: "Memory is unavailable." }) });
  const runtime = { config: { compact: {} }, getTools: () => [],
    appendEvent: async () => assert.fail("a refused session writes no capacity notice"),
    compactActiveConversation: async () => assert.fail("nothing is compacted on the first message") } as never;
  const entries = [{ message: { role: "user", content: "x".repeat(24_000) } }];
  await assert.rejects(expandContextForStep(runtime, { model: selected, modelStepCount: 0, turnRequestState: { entries } } as never),
    (error: Error) => {
      assert.match(error.message, /loaded context \(4,096 tokens\)/);
      const required = requiredServingContext(Number((error as any).context.tokens), { maxOutputTokens: 8192 });
      assert.match(error.message, new RegExp(`at least ${required.toLocaleString("en-US")} tokens`));
      return true;
    });
});

test("a later request, an expanded window and a short first request keep the existing behavior", async () => {
  const refused = model({ properties: { contextWindow: 4096, supportsMidConversationSystem: true },
    admitContext: async () => ({ model: "model", outcome: "refused", previousContextTokens: 4096, contextTokens: 4096,
      trainedContextTokens: 4096, reason: "Memory is unavailable." }) });
  const runtime = { config: { compact: {} }, getTools: () => [], logger: { debug() {}, warn() {} },
    createEvent: (type: string, payload: unknown) => ({ type, payload }), appendEvent: async () => {} } as never;
  const big = "x".repeat(24_000);
  const later = [{ message: { role: "user", content: big } }, { message: { role: "assistant", content: "ok" } }];
  await expandContextForStep(runtime, { model: refused, modelStepCount: 0, turnRequestState: { entries: later }, events: [] } as never);
  await expandContextForStep(runtime, { model: refused, modelStepCount: 0, events: [],
    turnRequestState: { entries: [{ message: { role: "user", content: "hi" } }] } } as never);
  const grown = model({ properties: { contextWindow: 4096, supportsMidConversationSystem: true },
    admitContext: async () => ({ model: "model", outcome: "expanded", previousContextTokens: 4096, contextTokens: 16384,
      trainedContextTokens: 32768 }) });
  await expandContextForStep(runtime, { model: grown, modelStepCount: 0, events: [],
    turnRequestState: { entries: [{ message: { role: "user", content: big } }] } } as never);
});
