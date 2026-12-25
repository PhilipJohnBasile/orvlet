// Run from packages/ui with: pnpm exec tsx --test test/modelRunPlanRow2760.test.tsx
// specs/model-run-plan.md: model details states, before the Download button, how the model will run on this Mac.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { OrvletEngineModelDetails } from "@orvlet/shared";
import { ModelRunPlan } from "../src/settings/model-library/ModelRunPlan.js";

void testDom;
const GIB = 1024 ** 3;
const license = { id: "apache-2.0", category: "permissive" as const, requiresAcceptance: false, summary: "Permissive." };
const variant = (quantization: string, gb: number) => ({ name: `m-${quantization}.gguf`, quantization, files: [{ path: `m-${quantization}.gguf`, size: gb * GIB }], totalBytes: gb * GIB });
const details = (variants: ReturnType<typeof variant>[]): OrvletEngineModelDetails => ({
  source: "huggingface", id: "example/model-GGUF", revision: "0123456789abcdef0123456789abcdef01234567", format: "gguf", gated: "false", license,
  files: [], totalBytes: 0, variants, capabilities: [], contextTokens: 8192, shape: { layers: 8, kvHeads: 2, headSize: 64 },
}) as OrvletEngineModelDetails;

function mount(d: OrvletEngineModelDetails, memory: number): string {
  const host = document.createElement("div");
  document.body.append(host);
  act(() => createRoot(host).render(createElement(ModelRunPlan, { details: d, totalMemoryBytes: memory, freeDiskBytes: 1000 * GIB, estimateContext: "serving" })));
  return host.textContent ?? "";
}

test("a model that fits is planned fully in memory with the chosen quantization", () => {
  const text = mount(details([variant("Q4_K_M", 20), variant("Q8_0", 40)]), 128 * GIB);
  assert.match(text, /How it will run on this Mac/u);
  assert.match(text, /Runs fully in memory as Q8_0|Runs fully in memory as Q4_K_M/u);
  assert.match(text, /Speed:/u);
});

test("a model larger than memory is not promised: the plan says what is not known", () => {
  const text = mount(details([variant("Q2_K", 300)]), 128 * GIB);
  assert.match(text, /not known until its file headers are read/u);
});

test("selected variant owns the geometry and plan; stale responses cannot replace the current selection", async () => {
  const { ServiceProvider } = await import("../src/hooks/useServices.js");
  const pending: { input: { files: readonly { path: string; size: number }[]; requestId?: string }; resolve: (value: { denseBytes: number; routedExpertBytes: number; largestLayerExpertBytes: number; expertLayers: number; shards: number }) => void }[] = [];
  const cancelled: string[] = [];
  const service = { cancel: async (id: string) => { cancelled.push(id); }, read: (input: (typeof pending)[number]["input"]) => new Promise(resolve => pending.push({ input, resolve })) };
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  const d = details([variant("Q4_K_M", 40), variant("Q8_0", 300)]);
  const render = async (name: string, model = d) => act(async () => root.render(createElement(ServiceProvider, { services: { modelGeometryService: service } as unknown as import("@orvlet/services").IServiceAccessor }, createElement(ModelRunPlan, { details: model, variantName: name, totalMemoryBytes: 128 * GIB, freeDiskBytes: 1000 * GIB, estimateContext: "serving" }))));
  try {
    await render(d.variants[1]!.name);
    assert.equal(pending[0]!.input.files[0]!.path, d.variants[1]!.files[0]!.path);
    await render(d.variants[0]!.name);
    assert.deepEqual(cancelled, [pending[0]!.input.requestId]);
    assert.equal(pending[1]!.input.files[0]!.path, d.variants[0]!.files[0]!.path);
    const dense = { denseBytes: 40 * GIB, routedExpertBytes: 0, largestLayerExpertBytes: 0, expertLayers: 0, shards: 1 };
    await act(async () => pending[1]!.resolve(dense));
    assert.match(host.textContent ?? "", /Runs fully in memory as Q4_K_M/u);
    await act(async () => pending[0]!.resolve({ ...dense, denseBytes: 20 * GIB, routedExpertBytes: 280 * GIB, largestLayerExpertBytes: 4 * GIB, expertLayers: 70 }));
    assert.match(host.textContent ?? "", /Runs fully in memory as Q4_K_M/u);
    assert.equal(host.querySelector('[data-testid="model-run-plan-reading-headers"]'), null);
    await render(d.variants[1]!.name);
    await act(async () => pending[2]!.resolve({ ...dense, denseBytes: 20 * GIB, routedExpertBytes: 280 * GIB, largestLayerExpertBytes: 4 * GIB, expertLayers: 70 }));
    assert.match(host.textContent ?? "", /read from the SSD/u);
    assert.doesNotMatch(host.textContent ?? "", /Runs fully in memory as Q4_K_M/u);
    await render(d.variants[1]!.name, { ...d, source: "modelscope" });
    assert.equal(pending.length, 3);
    assert.doesNotMatch(host.textContent ?? "", /read from the SSD/u);
  } finally { act(() => root.unmount()); host.remove(); }
});


test("the native governor's lower budget overrides physical-memory planning", () => {
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  try {
    act(() => root.render(createElement(ModelRunPlan, { details: details([variant("Q8_0", 40)]), variantName: "m-Q8_0.gguf", totalMemoryBytes: 128 * GIB, budgetBytes: 32 * GIB, freeDiskBytes: 1000 * GIB, estimateContext: "serving" })));
    assert.doesNotMatch(host.textContent ?? "", /Runs fully in memory/u);
  } finally { act(() => root.unmount()); host.remove(); }
});

test("qualified native speed is displayed only for matching artifact and execution conditions", () => {
  const d = { ...details([variant("Q8_0", 2)]), contextTokens: 4096, measuredPlanGeneration: 7 };
  const point = { source: "huggingface" as const, repository: d.id, revision: d.revision, variant: d.variants[0]!.name,
    contextTokens: 512, kvBits: 16 as const, budgetBytes: 8 * GIB, residency: "resident" as const, tokensPerSecond: 25,
    promptTokens: 24, outputTokens: 32, visibleOutputCharacters: 20, cachePolicy: "fresh_kv" as const, requestResidency: "resident" as const, measuredAt: "2026-11-18T00:00:00Z", machine: "Apple M5 Max" };
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  const render = (p: NonNullable<OrvletEngineModelDetails["measuredPlanSpeeds"]>[number] = point, budget = 8 * GIB, context = 512, model = d, generation: number | undefined = 7) => {
    act(() => root.render(createElement(ModelRunPlan, { details: { ...model, measuredPlanSpeeds: [p] },
      variantName: d.variants[0]!.name, engineGeneration: generation, totalMemoryBytes: 128 * GIB, budgetBytes: budget,
      freeDiskBytes: 1000 * GIB, estimateContext: context })));
    return host.textContent ?? "";
  };
  try {
    assert.match(render(), /Measured 25.0 tok\/s.*512 context.*16-bit KV.*8.0 GiB/u);
    assert.match(host.textContent ?? "", /24 prompt \/ 32 output tokens \(20 visible characters\), fresh prompt cache/u);
    assert.match(render({ ...point, visibleOutputCharacters: 0 }), /0 visible characters/u);
    assert.match(host.textContent ?? "", /reasoning included/u);
    for (const bad of [{ repository: "other/model" }, { revision: "b".repeat(40) }, { source: "modelscope" as const },
      { variant: "other.gguf" }, { kvBits: 8 as const }, { contextTokens: 4096 }, { budgetBytes: 9 * GIB }]) {
      assert.doesNotMatch(render({ ...point, ...bad }), /Measured 25.0/u);
    }
    assert.doesNotMatch(render(point, 9 * GIB), /Measured 25.0/u);
    assert.doesNotMatch(render(point, 8 * GIB, 4096), /Measured 25.0/u);
    assert.doesNotMatch(render(point, 8 * GIB, 512, d, 8), /Measured 25.0/u);
    assert.doesNotMatch(render(point, 8 * GIB, 512, { ...d, measuredPlanGeneration: undefined }), /Measured 25.0/u);
  } finally { act(() => root.unmount()); host.remove(); }
});

test("the rendered plan emits the current download intent and invalidates it on selection or budget changes", () => {
  const d = { ...details([variant("Q4_K_M", 1), variant("Q8_0", 2)]), contextTokens: 8192 };
  const events: { key: string; runPlan: { revision: string; variant?: string | null; contextTokens: number; budgetBytes: number; expectedResidency: string } | null }[] = [];
  const capture = (value: (typeof events)[number]) => { events.push(value); };
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  const render = (name: string, budget = 8 * GIB, context = 4096) => act(() => root.render(createElement(ModelRunPlan,
    { details: d, variantName: name, totalMemoryBytes: 128 * GIB, budgetBytes: budget, freeDiskBytes: 1000 * GIB,
      estimateContext: context, onPlanChange: capture })));
  try {
    render(d.variants[0]!.name);
    assert.deepEqual(events.at(-1)?.runPlan, { revision: d.revision, variant: d.variants[0]!.name,
      contextTokens: 4096, budgetBytes: 8 * GIB, expectedResidency: "resident" });
    const oldKey = events.at(-1)?.key;
    render(d.variants[1]!.name, 8 * GIB, 8192);
    assert.notEqual(events.at(-1)?.key, oldKey);
    assert.equal(events.at(-1)?.runPlan?.variant, d.variants[1]!.name);
    assert.equal(events.at(-1)?.runPlan?.contextTokens, 8192);
    render(d.variants[1]!.name, 3 * GIB);
    assert.equal(events.at(-1)?.runPlan, null);
  } finally { act(() => root.unmount()); host.remove(); }
});


test("Details forecast names the governor, complete runtime allowance and missing KV without inventing a fit", () => {
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  const d = details([variant("Q4_K_M", 1)]);
  const render = (model = d) => act(() => root.render(createElement(ModelRunPlan, { details: model,
    variantName: d.variants[0]!.name, totalMemoryBytes: 128 * GIB, budgetBytes: 8 * GIB,
    freeDiskBytes: 1000 * GIB, estimateContext: 4096, downloadBytes: 2 * GIB })));
  try {
    render(); const plan = host.querySelector('[data-testid="model-library-run-plan"]')!;
    const kv = 8 * 2 * 64 * 4 * 4096;
    assert.equal(plan.getAttribute("data-kv-bytes"), String(kv));
    assert.equal(plan.getAttribute("data-required-bytes"), String(GIB + kv + 3 * GIB));
    assert.equal(plan.getAttribute("data-budget-bytes"), String(8 * GIB));
    assert.equal(plan.getAttribute("data-runtime-allowance-bytes"), String(3 * GIB));
    assert.match(host.textContent ?? "", /runtime allowance 3.0 GiB/u);
    assert.match(host.textContent ?? "", /not measured resident memory/u);
    assert.match(host.textContent ?? "", /Download: 2.0 GiB of selected files plus 10 GiB disk headroom/u);
    render({ ...d, shape: undefined });
    assert.equal(plan.getAttribute("data-residency"), "unknown");
    assert.equal(plan.getAttribute("data-kv-bytes"), null);
    assert.equal(plan.getAttribute("data-required-bytes"), null);
    assert.match(host.textContent ?? "", /KV memory.*unknown/u);
    assert.doesNotMatch(host.textContent ?? "", /Runs fully in memory/u);
  } finally { act(() => root.unmount()); host.remove(); }
});


test("GGUF header cache geometry preserves streaming plans without Hub shape and refuses explicit complex layouts", async () => {
  const { ServiceProvider } = await import("../src/hooks/useServices.js");
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  const d = { ...details([variant("IQ1_S", 300)]), shape: undefined };
  const geometry = { denseBytes: 20 * GIB, routedExpertBytes: 280 * GIB, largestLayerExpertBytes: 4 * GIB, expertLayers: 70, shards: 2,
    kvCache: { architecture: "llama", bytesPerToken: 114688, contextTokens: 40960 } };
  const render = async (kvCache: typeof geometry.kvCache | null, model: OrvletEngineModelDetails = d) => act(async () => root.render(createElement(ServiceProvider,
    { services: { modelGeometryService: { read: async () => ({ ...geometry, kvCache }), cancel: async () => {} } } as unknown as import("@orvlet/services").IServiceAccessor },
    createElement(ModelRunPlan, { details: model, variantName: d.variants[0]!.name, totalMemoryBytes: 128 * GIB,
      budgetBytes: 32 * GIB, freeDiskBytes: 1000 * GIB, estimateContext: 4096 }))));
  try {
    await render(geometry.kvCache);
    const plan = host.querySelector('[data-testid="model-library-run-plan"]')!;
    assert.equal(plan.getAttribute("data-kv-bytes"), String(114688 * 4096));
    assert.equal(plan.getAttribute("data-residency"), "streaming-routed-experts");
    assert.match(host.textContent ?? "", /read from the SSD/u);
    await render(null, details(d.variants));
    assert.equal(plan.getAttribute("data-residency"), "unknown");
    assert.equal(plan.getAttribute("data-kv-bytes"), null);
    assert.match(host.textContent ?? "", /KV memory.*unknown/u);
  } finally { act(() => root.unmount()); host.remove(); }
});
