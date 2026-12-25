// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/quantizationTradeoffMatrix.v153Row1336.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { OrvletEngineModel } from "@orvlet/shared/orvlet-engine";
import {
  QuantizationTradeoffMatrix,
  quantizationTradeoffCandidates,
  validQuantizationTradeoffRows,
  type QuantizationTradeoffMeasurement,
  type QuantizationTradeoffReceipt,
  type QuantizationTradeoffSelection,
} from "../src/settings/local-models/QuantizationTradeoffMatrix.v153Row1336.js";

const model = (
  id: string,
  quantization: string,
  overrides: Partial<OrvletEngineModel> = {},
): OrvletEngineModel => ({
  id,
  name: id,
  source: "orvlet",
  format: "mlx",
  path: `/models/${id}`,
  sizeBytes: 4_000_000_000,
  quantization,
  kind: "chat",
  readiness: "ready",
  contextTokens: 8192,
  ...overrides,
});

const models: readonly OrvletEngineModel[] = [
  model("q4-model", "Q4_K_M"),
  model("q8-model", "Q8_0"),
  model("bf16-model", "BF16"),
  model("image-q4", "Q4_K_M", { kind: "image" }),
  model("gguf-q4", "Q4_K_M", { format: "gguf" }),
];

const selection: QuantizationTradeoffSelection = {
  Q4_K_M: "q4-model",
  Q8_0: "q8-model",
  BF16: "bf16-model",
};

const row = (
  modelId: string,
  quantization: QuantizationTradeoffMeasurement["quantization"],
  values: Partial<QuantizationTradeoffMeasurement>,
): QuantizationTradeoffMeasurement => ({
  modelId,
  quantization,
  format: "gguf",
  weightsBytes: 4_000_000_000,
  artifactSHA256: "a".repeat(64),
  loadedWeightsBytes: 4_000_000_000,
  contextTokens: 32768,
  runtimeMemoryBytes: 6_000_000_000,
  runtimeMemorySource: "process-footprint",
  perplexity: 7.25,
  meanNegativeLogLikelihood: Math.log(7.25),
  scoredTokens: 255,
  corpusRevision: "orvlet-plain-prose-v1",
  medianGenerationTokensPerSecond: 81.5,
  medianPromptTokensPerSecond: 900,
  medianTimeToFirstTokenMs: 120,
  generationTokensPerSecond: [81.5],
  measuredAt: "2026-10-10T00:00:00Z",
  ...values,
});

function rows(ids = selection): readonly QuantizationTradeoffMeasurement[] {
  return [
    row(ids.Q4_K_M, "Q4_K_M", { runtimeMemorySource: "metal-allocated", runtimeMemoryBaselineBytes: 52_428_800 }),
    row(ids.Q8_0, "Q8_0", {
      weightsBytes: 8_000_000_000,
      runtimeMemoryBytes: 10_000_000_000,
      medianGenerationTokensPerSecond: null,
      perplexity: 6.1,
      artifactSHA256: null,
    }),
    row(ids.BF16, "BF16", {
      weightsBytes: 16_000_000_000,
      runtimeMemoryBytes: 19_000_000_000,
      medianGenerationTokensPerSecond: 26.7,
      perplexity: 5.8,
    }),
  ];
}

function receipt(ids = selection, measured = rows(ids)): QuantizationTradeoffReceipt {
  return {
    object: "orvlet.quantization-matrix",
    version: "0.9.0",
    runtimeRevision: "llama.cpp-test",
    createdAt: "2026-10-10T00:00:00Z",
    machine: { chip: "Apple M5 Max", memoryBytes: 128 * 1024 ** 3, osVersion: "27.0" },
    corpusRevision: "orvlet-plain-prose-v1",
    scoredTokens: 255,
    settings: { promptTokens: 512, maxTokens: 128, runs: 3, temperature: 0, followUp: false },
    rows: [...measured],
  };
}

async function choose(container: HTMLElement, level: string, modelId: string) {
  const trigger = container.querySelector<HTMLButtonElement>(`[aria-label="${level} artifact"]`);
  assert.ok(trigger);
  await act(async () => {
    trigger.focus();
    trigger.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  });
  const option = [...testDom.window.document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) =>
    (el.textContent ?? "").includes(modelId),
  );
  assert.ok(option, `missing option for ${modelId}`);
  await act(async () => {
    option.click();
  });
}

test("candidate lists admit unique installed chat artifacts tagged for each comparison column", () => {
  assert.deepEqual(
    quantizationTradeoffCandidates(models, "Q4_K_M").map((entry) => entry.id),
    ["gguf-q4", "q4-model"],
  );
  assert.deepEqual(
    quantizationTradeoffCandidates(models, "Q8_0").map((entry) => entry.id),
    ["q8-model"],
  );
  assert.deepEqual(
    quantizationTradeoffCandidates(models, "BF16").map((entry) => entry.id),
    ["bf16-model"],
  );
  assert.deepEqual(
    quantizationTradeoffCandidates(
      [...models, model("q4-model", "Q4_K_M", { path: "/other/q4-model" })],
      "Q4_K_M",
    ).map((entry) => entry.id),
    ["gguf-q4"],
    "an ambiguous engine model ID is excluded from the selector",
  );
});

test("matrix waits for three explicit choices, runs once, and displays measured values with units", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const calls: QuantizationTradeoffSelection[] = [];
  try {
    await act(async () =>
      root.render(
        <QuantizationTradeoffMatrix
          models={models}
          engineRunning
          onCompare={async (selected) => {
            calls.push(selected);
            return receipt(selected);
          }}
        />,
      ),
    );
    const compare = container.querySelector<HTMLButtonElement>(
      "[data-testid='quantization-tradeoff-compare']",
    );
    assert.ok(compare);
    assert.equal(compare.disabled, true);
    assert.equal(calls.length, 0, "mounting and reading models performs no comparison");

    await choose(container, "Q4_K_M", "q4-model");
    await choose(container, "Q8_0", "q8-model");
    await choose(container, "BF16", "bf16-model");
    assert.equal(compare.disabled, false);
    await act(async () => compare.click());

    assert.deepEqual(calls, [selection]);
    assert.match(
      container.querySelector("[data-testid='quantization-tradeoff-results']")?.textContent ?? "",
      /Weights 3\.7 GB/u,
    );
    assert.match(container.textContent ?? "", /Metal allocated: 5\.6 GB \(50 MB before load\)/u);
    assert.match(container.textContent ?? "", /Loaded with a 32,768-token context/u);
    assert.match(container.textContent ?? "", /Engine process footprint: 9\.3 GB/u);
    assert.match(container.textContent ?? "", /81\.5 tok\/s/u);
    assert.match(container.textContent ?? "", /7\.250/u);
    assert.match(container.textContent ?? "", /orvlet-plain-prose-v1 · 255 scored tokens/u);
    assert.match(container.textContent ?? "", /Not measured: no run timed two or more tokens/u);
    assert.match(container.textContent ?? "", /SHA-256 aaaaaaaaaaaa…/u);
    assert.match(container.textContent ?? "", /SHA-256 not computed \(folder artifact\)/u);
    assert.match(
      container.querySelector("[data-testid='quantization-tradeoff-revisions']")?.textContent ?? "",
      /Engine 0\.9\.0 · runtime llama\.cpp-test · sample orvlet-plain-prose-v1 · 3 runs of 512 prompt and 128 output tokens/u,
    );
  } finally {
    await act(async () => root.unmount());
  }
});

test("stopped Engine never receives a comparison request", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  let calls = 0;
  try {
    await act(async () =>
      root.render(
        <QuantizationTradeoffMatrix
          models={models}
          engineRunning={false}
          onCompare={async () => {
            calls += 1;
            return receipt();
          }}
        />,
      ),
    );
    assert.match(container.textContent ?? "", /This action does not start it/u);
    assert.equal(
      container.querySelector<HTMLButtonElement>("[data-testid='quantization-tradeoff-compare']")
        ?.disabled,
      true,
    );
    assert.equal(calls, 0);
  } finally {
    await act(async () => root.unmount());
  }
});

test("a parent Engine operation disables the matrix so measurements cannot interleave", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  let calls = 0;
  try {
    await act(async () =>
      root.render(
        <QuantizationTradeoffMatrix
          models={models}
          engineRunning
          disabled
          onCompare={async () => {
            calls += 1;
            return receipt();
          }}
        />,
      ),
    );
    assert.equal(
      container.querySelector<HTMLButtonElement>("[data-testid='quantization-tradeoff-compare']")
        ?.disabled,
      true,
    );
    assert.equal(
      container.querySelector<HTMLButtonElement>("[aria-label='Q4_K_M artifact']")?.disabled,
      true,
    );
    assert.equal(calls, 0);
  } finally {
    await act(async () => root.unmount());
  }
});

test("incomplete, misassigned or mixed-sample measurements cannot become a matrix", () => {
  assert.equal(validQuantizationTradeoffRows(rows(), selection, models), true);
  assert.equal(validQuantizationTradeoffRows(rows().slice(0, 2), selection, models), false);
  assert.equal(
    validQuantizationTradeoffRows(
      rows().map((row, index) => (index === 1 ? { ...row, quantization: "Q4_K_M" } : row)),
      selection,
      models,
    ),
    false,
  );
  assert.equal(
    validQuantizationTradeoffRows(
      rows().map((row, index) =>
        index === 1 ? { ...row, corpusRevision: "other-sample" } : row,
      ),
      selection,
      models,
    ),
    false,
  );
  assert.equal(
    validQuantizationTradeoffRows(
      rows().map((row, index) =>
        index === 0 ? { ...row, runtimeMemoryBytes: Number.NaN } : row,
      ),
      selection,
      models,
    ),
    false,
  );
});

test("failed comparisons show the error and never render partial measurements", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <QuantizationTradeoffMatrix
          models={models}
          engineRunning
          onCompare={async () => receipt(selection, rows().slice(0, 2))}
        />,
      ),
    );
    await choose(container, "Q4_K_M", "q4-model");
    await choose(container, "Q8_0", "q8-model");
    await choose(container, "BF16", "bf16-model");
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>("[data-testid='quantization-tradeoff-compare']")!
        .click(),
    );
    assert.match(
      container.querySelector("[role='alert']")?.textContent ?? "",
      /incomplete quantization comparison/u,
    );
    assert.equal(container.querySelector("[data-testid='quantization-tradeoff-results']"), null);
  } finally {
    await act(async () => root.unmount());
  }
});

test("changing a candidate clears the prior successful comparison", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const candidates = [...models, model("q4-model-next", "Q4_K_M")];
  try {
    await act(async () =>
      root.render(
        <QuantizationTradeoffMatrix
          models={candidates}
          engineRunning
          onCompare={async (selected) => receipt(selected)}
        />,
      ),
    );
    await choose(container, "Q4_K_M", "q4-model");
    await choose(container, "Q8_0", "q8-model");
    await choose(container, "BF16", "bf16-model");
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>("[data-testid='quantization-tradeoff-compare']")!
        .click(),
    );
    assert.ok(container.querySelector("[data-testid='quantization-tradeoff-results']"));

    await choose(container, "Q4_K_M", "q4-model-next");
    assert.equal(container.querySelector("[data-testid='quantization-tradeoff-results']"), null);
  } finally {
    await act(async () => root.unmount());
  }
});
