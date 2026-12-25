// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/veryLargeModelsRow2986.test.tsx
// Ledger row 2986: honest fit verdicts and the largest fitting variant for the very large open models
// (specs/large-models-model-library-rows-2300-2301.md, "Row 2986").
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import {
  familyOfText,
  ORVLET_ENGINE_OVERHEAD_BYTES,
  planVeryLargeModel,
  TENCENT_HY_LICENSE,
  UNLISTED_LARGE_MODELS,
  VERY_LARGE_OPEN_MODELS,
  veryLargeOpenModel,
} from "@orvlet/shared";

const GIB = 1024 ** 3;
const SYSTEM_RESERVE = 8 * GIB;
const RESERVE = SYSTEM_RESERVE + ORVLET_ENGINE_OVERHEAD_BYTES;

test("every entry has positive sizes and variants sorted smallest first", () => {
  assert.deepEqual(
    VERY_LARGE_OPEN_MODELS.map((m) => m.id),
    [
      "inkling",
      "inkling-small",
      "inkling-2-small",
      "inkling-2-mini",
      "tml-d24-varloop-research",
      "trinity-large-thinking",
      "dots-llm1-inst",
      "ernie-4-5-300b-a47b",
      "ernie-4-5-21b-a3b",
      "ernie-4-5-0-3b",
      "k-exaone-236b-a23b",
      "k-exaone-2-0-750b-a37b",
      "hy4-flash",
      "hy4",
      "kimi-k3-1-pro",
      "maxwell-v1-flash",
      "sensenova-loop-9b",
      "olala-v1-0-mini-7a1b",
      "aion-1-0-instruct-2-3b",
    ],
  );
  for (const m of VERY_LARGE_OPEN_MODELS) {
    assert.ok(m.variants.length > 0, m.id);
    assert.ok(m.totalParameters > 0 && m.activeParameters > 0 && m.activeParameters <= m.totalParameters, m.id);
    let prev = 0;
    for (const v of m.variants) {
      assert.ok(v.totalBytes > 0 && v.repository.includes("/"), `${m.id} ${v.quantization}`);
      assert.ok(v.totalBytes >= prev, `${m.id} variants sorted`);
      prev = v.totalBytes;
    }
  }
  assert.equal(UNLISTED_LARGE_MODELS[0]?.name, "ERNIE 5.1");
  assert.equal(VERY_LARGE_OPEN_MODELS.some((m) => /5\.1/u.test(m.name)), false, "no invented ERNIE 5.1");
});

test("on a 128 GiB Mac the chosen variant is the largest that fits the 8 GiB reserve and 2 GiB margin", () => {
  const expected: Record<string, string> = {
    "inkling-small": "UD-IQ3_S",
    "inkling-2-mini": "BF16",
    "tml-d24-varloop-research": "FP8/BF16",
    "trinity-large-thinking": "IQ2_S",
    "dots-llm1-inst": "UD-Q5_K_XL",
    "ernie-4-5-300b-a47b": "UD-IQ3_XXS",
    "ernie-4-5-21b-a3b": "BF16",
    "ernie-4-5-0-3b": "F16",
    "k-exaone-236b-a23b": "i1-Q3_K_M",
    "hy4-flash": "WSP-IQ3_XXS",
    "maxwell-v1-flash": "FP8/BF16",
    "sensenova-loop-9b": "BF16",
    "olala-v1-0-mini-7a1b": "BF16",
    "aion-1-0-instruct-2-3b": "BF16",
  };
  for (const m of VERY_LARGE_OPEN_MODELS) {
    const r = planVeryLargeModel(m, { totalMemoryBytes: 128 * GIB, freeDiskBytes: 1000 * GIB });
    const fitting = m.variants.filter((v) => v.totalBytes + ORVLET_ENGINE_OVERHEAD_BYTES <= 128 * GIB - SYSTEM_RESERVE);
    assert.equal(r.largestFitting?.quantization, fitting.at(-1)?.quantization, m.id);
    assert.equal(r.largestFitting?.quantization, expected[m.id], m.id);
    if (r.largestFitting) {
      assert.equal(r.plan.residency, "resident", m.id);
      assert.ok(r.largestFitting.totalBytes + RESERVE <= 128 * GIB);
    }
  }
});

test("too-large models are cannot-run and name the smallest variant and its size", () => {
  for (const id of ["inkling", "inkling-2-small", "k-exaone-2-0-750b-a37b", "hy4", "kimi-k3-1-pro"]) {
    const m = veryLargeOpenModel(id)!;
    const r = planVeryLargeModel(m, { totalMemoryBytes: 128 * GIB, freeDiskBytes: 2000 * GIB });
    assert.equal(r.largestFitting, undefined);
    assert.equal(r.plan.residency, "cannot-run");
    assert.equal(r.plan.streamsExpertsFromSsd, false, "streaming is never promised");
    assert.equal(r.smallest, m.variants[0]);
    assert.equal(r.plan.variant?.quantization, m.variants[0]!.quantization);
    assert.match(r.plan.lines[0]!, /does not fit/u);
  }
});

test("a smaller memory case picks a smaller variant, and the 21B ERNIE needs more than 32 GiB", () => {
  const dots = veryLargeOpenModel("dots-llm1-inst")!;
  const r64 = planVeryLargeModel(dots, { totalMemoryBytes: 64 * GIB, freeDiskBytes: 1000 * GIB });
  assert.equal(r64.largestFitting?.quantization, "UD-IQ1_S"); // 44.9 GiB + 2 <= 56
  const r32 = planVeryLargeModel(dots, { totalMemoryBytes: 32 * GIB, freeDiskBytes: 1000 * GIB });
  assert.equal(r32.largestFitting, undefined);
  assert.equal(r32.plan.residency, "cannot-run");
  const ernie21 = planVeryLargeModel(veryLargeOpenModel("ernie-4-5-21b-a3b")!, { totalMemoryBytes: 64 * GIB, freeDiskBytes: 1000 * GIB });
  assert.equal(ernie21.plan.residency, "resident");
  assert.equal(planVeryLargeModel(veryLargeOpenModel("ernie-4-5-21b-a3b")!, { totalMemoryBytes: 32 * GIB, freeDiskBytes: 1000 * GIB }).plan.residency, "cannot-run");
  assert.equal(planVeryLargeModel(dots, {}).plan.residency, "unknown");
});

test("a full disk turns a fitting variant into a download refusal computed from the Mac's real disk", () => {
  const r = planVeryLargeModel(veryLargeOpenModel("dots-llm1-inst")!, { totalMemoryBytes: 128 * GIB, freeDiskBytes: 112 * GIB });
  assert.equal(r.largestFitting?.quantization, "UD-Q5_K_XL");
  assert.equal(r.plan.residency, "resident");
  const tight = planVeryLargeModel(veryLargeOpenModel("dots-llm1-inst")!, { totalMemoryBytes: 128 * GIB, freeDiskBytes: 104 * GIB });
  assert.equal(tight.plan.residency, "cannot-run", "101 GB + 10 GB headroom exceeds 104 GB free");
});

async function renderAll(memory: number | undefined, disk: number) {
  let fetches = 0;
  const prior = globalThis.fetch;
  globalThis.fetch = (() => {
    fetches += 1;
    throw new Error("Unexpected network request");
  }) as typeof fetch;
  const { VeryLargeModelEntry } = await import("../src/settings/model-library/VeryLargeModelEntry.js");
  const root = createRoot(testDom.window.document.getElementById("root")!);
  await act(async () => {
    root.render(
      createElement("div", null, VERY_LARGE_OPEN_MODELS.map((entry) => createElement(VeryLargeModelEntry, { key: entry.id, entry, memoryTotalBytes: memory, freeDiskBytes: disk }))),
    );
  });
  return { container: testDom.window.document.getElementById("root")!, fetches: () => fetches, cleanup: async () => { await act(async () => root.unmount()); globalThis.fetch = prior; } };
}

test("Browse cards show a verdict per model, the named variant for those that fit, no buttons and no request", async () => {
  const view = await renderAll(128 * GIB, 1000 * GIB);
  try {
    const cards = [...view.container.querySelectorAll<HTMLElement>('[data-testid="very-large-model-entry"]')];
    assert.equal(cards.length, VERY_LARGE_OPEN_MODELS.length);
    const byId = Object.fromEntries(cards.map((c) => [c.dataset.model!, c]));
    assert.equal(byId["dots-llm1-inst"]!.dataset.verdict, "resident");
    assert.match(byId["dots-llm1-inst"]!.textContent ?? "", /Largest variant that fits: UD-Q5_K_XL GGUF/u);
    assert.equal(byId["inkling"]!.dataset.verdict, "cannot-run");
    assert.match(byId["inkling"]!.textContent ?? "", /smallest listed is UD-IQ1_S GGUF, 251\.6 GB/u);
    assert.match(byId["k-exaone-2-0-750b-a37b"]!.textContent ?? "", /smallest listed is NVFP4/u);
    assert.match(byId["trinity-large-thinking"]!.textContent ?? "", /Largest variant that fits: IQ2_S/u);
    assert.equal(view.container.querySelectorAll("button").length, 0);
    assert.equal(view.fetches(), 0);
  } finally {
    await view.cleanup();
  }
});

test("without memory every card says the fit is unknown", async () => {
  const view = await renderAll(undefined, 1000 * GIB);
  try {
    for (const c of view.container.querySelectorAll<HTMLElement>('[data-testid="very-large-model-entry"]')) assert.equal(c.dataset.verdict, "unknown");
  } finally {
    await view.cleanup();
  }
});

test("Tencent Hy4-Flash lists honest Tencent Hy License, 224B/12B LatentMoE+Engram metadata, and fits 64/128 GiB Macs", () => {
  const hy4 = veryLargeOpenModel("hy4-flash");
  assert.ok(hy4, "hy4-flash entry exists");
  assert.equal(hy4.repository, "tencent/Hy4-flash");
  assert.equal(hy4.totalParameters, 224_000_000_000);
  assert.equal(hy4.activeParameters, 12_000_000_000);
  assert.equal(hy4.mixtureOfExperts, true);
  assert.deepEqual(hy4.license, TENCENT_HY_LICENSE);
  assert.equal(hy4.license.category, "restrictive");
  assert.equal(hy4.license.requiresAcceptance, true);
  assert.equal(hy4.license.id, "tencent-hy-license");
  assert.equal(hy4.license.link, "https://huggingface.co/tencent/Hy4-flash");
  assert.ok(hy4.variants.some((variant) => variant.repository === "tencent/Hy4-flash-FP8" && variant.quantization === "FP8"));
  assert.ok(hy4.variants.some((variant) => variant.format === "GGUF" && variant.totalBytes >= 49_000_000_000 && variant.totalBytes <= 70_000_000_000));
  const r64 = planVeryLargeModel(hy4, { totalMemoryBytes: 64 * GIB, freeDiskBytes: 1000 * GIB });
  assert.equal(r64.largestFitting?.quantization, "IQ2_XXS (SSD Engram)");
  const r128 = planVeryLargeModel(hy4, { totalMemoryBytes: 128 * GIB, freeDiskBytes: 1000 * GIB });
  assert.equal(r128.largestFitting?.quantization, "WSP-IQ3_XXS");
  assert.equal(familyOfText("tencent/Hy4-flash"), "Tencent Hunyuan");
  assert.equal(familyOfText("hy4_flash"), "Tencent Hunyuan");
});

test("Thinking Machines Inkling family and Nov 2026 releases report honest fit verdicts and family rules", () => {
  const mini = veryLargeOpenModel("inkling-2-mini")!;
  assert.equal(planVeryLargeModel(mini, { totalMemoryBytes: 32 * GIB, freeDiskBytes: 200 * GIB }).largestFitting?.quantization, "FP8/BF16");
  assert.equal(planVeryLargeModel(mini, { totalMemoryBytes: 24 * GIB, freeDiskBytes: 200 * GIB }).largestFitting?.quantization, "UD-IQ3_XXS");
  const inklingSmall = veryLargeOpenModel("inkling-small")!;
  assert.equal(planVeryLargeModel(inklingSmall, { totalMemoryBytes: 128 * GIB, freeDiskBytes: 500 * GIB }).largestFitting?.quantization, "UD-IQ3_S");
  assert.equal(planVeryLargeModel(inklingSmall, { totalMemoryBytes: 64 * GIB, freeDiskBytes: 500 * GIB }).plan.residency, "cannot-run");
  assert.equal(familyOfText("thinkingmachines/Inkling-2-Mini"), "Thinking Machines Inkling");
  assert.equal(familyOfText("inkling2_loop"), "Thinking Machines Inkling");
  assert.equal(familyOfText("thinkingmachines/TML-d24-varloop-research"), "Thinking Machines Inkling");
  assert.equal(familyOfText("sensenova/SenseNova-Loop-9B-Preview"), "SenseNova");
  assert.equal(familyOfText("OVHaiLLM/Olala-v1.0-mini-7A1B"), "OVHai Olala");
  assert.equal(familyOfText("maxwell-model/Maxwell-V1-Flash"), "Maxwell");
  assert.equal(familyOfText("microsoft/Aion-1.0-Instruct-2.3B"), "Microsoft Aion");
  assert.equal(familyOfText("tencent/Hy4"), "Tencent Hunyuan");
  assert.equal(familyOfText("moonshotai/Kimi-K3.1-Pro"), "Moonshot Kimi");
});
