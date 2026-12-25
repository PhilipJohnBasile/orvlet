import assert from "node:assert/strict";
import test from "node:test";
import type { Model } from "@orvlet/contracts";
import type { AgentRuntimeInternal } from "../src/runtime/internal.ts";
import type { RegularTurnLoopState } from "../src/runtime/methods/turn-loop-state.ts";
import { admitHybridRoutedTurn } from "../src/runtime/hybrid-routing.ts";
import { HYBRID_MODEL_ID } from "@orvlet/shared/hybrid-routing";

function fixture() {
  const chosen = { providerId: "engine", modelId: HYBRID_MODEL_ID };
  const runtime = {
    config: {}, getSessionModelSelection: () => chosen,
    modelCatalogPort: { listModels: () => [
      { providerId: "engine", modelId: "installed/checkpoint", hybridBackend: "local", reasoningLevels: ["none"], current: false },
      { providerId: "cloud", modelId: "hosted-model", hybridBackend: "hosted", reasoningLevels: ["low"], current: false },
    ] },
  } as unknown as AgentRuntimeInternal;
  const state = { model: chosen, input: "Hello", turnAbortSignal: new AbortController().signal } as unknown as RegularTurnLoopState;
  return { runtime, state, chosen };
}
for (const regime of ["simple", "complex", "loaded"] as const) {
  test(`turn dispatch ${regime} preserves virtual selection and records answering identity`, async () => {
    const { runtime, state, chosen } = fixture();
    let calls = 0;
    let switched: Model | undefined;
    const handled = await admitHybridRoutedTurn(runtime, state, {
      load: async () => ({ cpuLoadPerCore: regime === "loaded" ? 1 : 0 }),
      classify: async (local) => { calls++; assert.equal(local.providerId, "engine"); return regime; },
      build: (selection) => selection as unknown as Model,
      switch: async (model) => { switched = model; },
    });
    assert.equal(handled, true);
    assert.equal(calls, regime === "loaded" ? 0 : 1);
    assert.equal(switched?.providerId, regime === "simple" ? "engine" : "cloud");
    assert.equal(runtime.autoRoutingDecision?.model.modelId, regime === "simple" ? "installed/checkpoint" : "hosted-model");
    assert.equal(runtime.autoRoutingDecision?.hybrid?.classification, regime === "loaded" ? "skipped" : regime);
    assert.deepEqual(runtime.getSessionModelSelection(), chosen);
    assert.equal(state.routingBaseModel, switched);
  });
}
test("missing hosted target and missing Host sample fail without classification or dispatch", async () => {
  const { runtime, state } = fixture();
  await assert.rejects(admitHybridRoutedTurn(runtime, state), /machine load/);
  runtime.modelCatalogPort = { listModels: () => [] };
  await assert.rejects(admitHybridRoutedTurn(runtime, state), /needs an installed/);
});
test("invalid classifier and abort do not dispatch", async () => {
  const { runtime, state } = fixture();
  await assert.rejects(admitHybridRoutedTurn(runtime, state, {
    load: async () => ({ cpuLoadPerCore: 0 }), classify: async () => "invalid",
    switch: async () => assert.fail("must not switch"),
  }), /simple or complex/);
  assert.equal(runtime.autoRoutingDecision, undefined);
});

// Exercise the production typed-decision call and physical Model factory, not a classifier stub.
import { fixture as runtimeFixture } from "./fixtures/turn-brief-runtime.ts";
import { getCurrentModelInvocationContext } from "@orvlet/contracts";
for (const regime of ["simple", "complex", "loaded"] as const) {
  test(`real classifier/factory path carries routing context into ${regime} answer`, async () => {
    const base = runtimeFixture(async () => ({ text: JSON.stringify({ answer: regime }), finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }));
    const { runtime: configured, state } = fixture();
    const runtime = base.runtime;
    runtime.getSessionModelSelection = configured.getSessionModelSelection;
    runtime.modelCatalogPort = configured.modelCatalogPort;
    runtime.getPlanEnabled = () => false;
    runtime.createModelStatusSink = () => ({ publish: async () => {} });
    state.turnTraceContext = runtime.rootTraceContext;
    const invoked: Array<{ providerId: string; classification: boolean; routing: unknown }> = [];
    runtime.modelFactory = ({ selection: selected }) => {
      const model = {
        providerId: selected.providerId, modelId: selected.modelId, options: selected.options ?? {},
        properties: { inputFormat: { supportsImage: false }, supportsJsonSchemaOutput: true },
        optionSpecs: { reasoningLevel: { values: ["none", "low"] }, maxOutputTokens: { max: 4096 } },
        bind() { return this; },
        async generateText(request: { messages: unknown[]; tools?: unknown[] }) {
          const classification = JSON.stringify(request.messages).includes("Classify the query complexity");
          invoked.push({ providerId: selected.providerId, classification, routing: getCurrentModelInvocationContext()?.modelRouting });
          if (classification) assert.deepEqual(request.tools, []);
          return { text: classification ? JSON.stringify({ answer: regime }) : "Answered.", finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
        },
      };
      return model as unknown as Model;
    };
    await admitHybridRoutedTurn(runtime, state, {
      load: async () => ({ cpuLoadPerCore: regime === "loaded" ? 1 : 0 }),
      switch: async (model) => { state.model = model; },
    });
    const answer = await state.model.generateText({ messages: [{ role: "user", content: "Answer now" }] });
    assert.equal(answer.text, "Answered.");
    assert.equal(invoked.filter((call) => call.classification).length, regime === "loaded" ? 0 : 1);
    assert.equal(invoked.at(-1)?.providerId, regime === "simple" ? "engine" : "cloud");
    assert.deepEqual(invoked.at(-1)?.routing, runtime.autoRoutingDecision);
  });
}
test("cancellation during Host sampling prevents classifier construction and switching", async () => {
  const { runtime, state } = fixture();
  const controller = new AbortController();
  state.turnAbortSignal = controller.signal;
  await assert.rejects(admitHybridRoutedTurn(runtime, state, {
    load: async () => { controller.abort(); return { cpuLoadPerCore: 0 }; },
    classify: async () => assert.fail("Canceled turn must not classify"),
    build: () => assert.fail("Canceled turn must not construct answering model"),
  }), /abort/i);
  assert.equal(runtime.autoRoutingDecision, undefined);
});
