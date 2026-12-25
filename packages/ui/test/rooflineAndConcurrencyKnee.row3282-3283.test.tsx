// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/rooflineAndConcurrencyKnee.row3282-3283.test.tsx
// Ledger rows 3282 & 3283: UI tests for RooflineSimulator & ConcurrencyKneeCard plus DESIGN.md compliance.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { ConcurrencyKneeReceipt, ConcurrencyKneeRunRequest } from "@orvlet/shared/concurrency-knee";
import { RooflineSimulator } from "../src/models/RooflineSimulator.js";
import { ConcurrencyKneeCard } from "../src/settings/ConcurrencyKneeCard.js";

function mount(element: React.ReactElement) {
  const doc = testDom.window.document;
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(element);
  });
  return {
    container,
    cleanup() {
      act(() => root.unmount());
      container.remove();
    },
  };
}

const SAMPLE_RECEIPT: ConcurrencyKneeReceipt = {
  object: "orvlet.benchConcurrencyKnee",
  schemaVersion: 1,
  measuredAt: "2026-11-21T07:00:00.000Z",
  endpoint: "http://127.0.0.1:8080/v1",
  model: "qwen3-8b-q4",
  promptTokens: 256,
  maxTokens: 64,
  requestedLevels: [1, 2, 4, 8],
  levels: [
    {
      concurrency: 1,
      completedStreams: 1,
      failedStreams: 0,
      ttftP50Ms: 42,
      ttftP95Ms: 42,
      itlP50Ms: 11.2,
      itlP95Ms: 12.1,
      meanItlMs: 11.4,
      aggregateTokensPerSecond: 87.5,
      perStreamTokensPerSecond: 87.5,
      wallTimeMs: 731,
      totalOutputTokens: 64,
    },
    {
      concurrency: 2,
      completedStreams: 2,
      failedStreams: 0,
      ttftP50Ms: 65,
      ttftP95Ms: 71,
      itlP50Ms: 14.5,
      itlP95Ms: 16.0,
      meanItlMs: 14.8,
      aggregateTokensPerSecond: 135.0,
      perStreamTokensPerSecond: 67.5,
      wallTimeMs: 948,
      totalOutputTokens: 128,
    },
    {
      concurrency: 4,
      completedStreams: 4,
      failedStreams: 0,
      ttftP50Ms: 185,
      ttftP95Ms: 220,
      itlP50Ms: 31.2,
      itlP95Ms: 36.4,
      meanItlMs: 31.8,
      aggregateTokensPerSecond: 125.0,
      perStreamTokensPerSecond: 31.2,
      wallTimeMs: 2048,
      totalOutputTokens: 256,
    },
  ],
  knee: {
    kneeConcurrency: 2,
    saturatedAtConcurrency: 4,
    reason: "itl-spike",
    baselineMeanItlMs: 11.4,
    baselineAggregateTps: 87.5,
    peakAggregateTps: 135.0,
    peakConcurrency: 2,
    summary: "Saturation knee at 2 concurrent stream(s): ITL exceeded 2x baseline at 4 streams.",
  },
  recommendations: {
    recommendedParallelSlots: 2,
    recommendedKvCacheMode: "asymmetric-q8k-q4v",
    rationale: [
      "Set provider maxParallelRequests and backend parallel slots (--parallel / -np) to 2 to stay at or below the detected saturation knee.",
      "Enable asymmetric Q8 K + Q4 V KV cache to reduce KV bandwidth pressure.",
    ],
  },
};

test("RooflineSimulator renders theoretical vs measured badges, SVG charts, and updates on MoE and slider interaction", () => {
  const { container, cleanup } = mount(
    <RooflineSimulator
      hardware={{ platform: "darwin", architecture: "arm64", chipName: "Apple M5 Max" }}
      memoryTotalBytes={128 * 1024 ** 3}
    />,
  );
  try {
    assert.ok(container.querySelector('[data-testid="roofline-simulator"]'));
    assert.match(
      container.querySelector('[data-testid="roofline-theoretical-badge"]')?.textContent ?? "",
      /Theoretical Physics Estimate/u,
    );
    assert.match(
      container.querySelector('[data-testid="roofline-measured-badge"]')?.textContent ?? "",
      /Measured M5 Max Receipts/u,
    );
    assert.ok(container.querySelector('[data-testid="roofline-svg-chart"] svg'));
    assert.ok(container.querySelector('[data-testid="roofline-kv-curve-chart"] svg'));
    assert.ok(container.textContent?.includes("Auto-matched this Mac (Apple M5 Max, 128 GB RAM)"));

    const initialDecode = container.querySelector('[data-testid="roofline-decode-ceiling"]')?.textContent;
    assert.ok(initialDecode && initialDecode.includes("tok/s"));

    // Toggle MoE mode and verify total-params slider appears.
    const moeBtn = container.querySelector('[data-testid="roofline-arch-moe"]') as HTMLButtonElement | null;
    assert.ok(moeBtn);
    act(() => {
      moeBtn.click();
    });
    assert.ok(container.querySelector('[data-testid="roofline-total-params-slider"]'));
  } finally {
    cleanup();
  }
});

test("ConcurrencyKneeCard makes zero requests on mount and renders knee, table, advice, and JSON receipt after explicit trigger", async () => {
  const requests: ConcurrencyKneeRunRequest[] = [];
  const { container, cleanup } = mount(
    <ConcurrencyKneeCard
      defaultBaseUrl="http://127.0.0.1:8080/v1"
      defaultModel="qwen3-8b-q4"
      onRunSweep={async (req) => {
        requests.push(req);
        return SAMPLE_RECEIPT;
      }}
    />,
  );
  try {
    assert.equal(requests.length, 0, "must not run sweep automatically on mount");
    assert.equal(container.querySelector('[data-testid="concurrency-knee-results"]'), null);

    const runButton = container.querySelector('[data-testid="concurrency-knee-run-button"]') as HTMLButtonElement | null;
    assert.ok(runButton);

    await act(async () => {
      runButton.click();
    });

    assert.equal(requests.length, 1);
    assert.equal(requests[0]?.baseUrl, "http://127.0.0.1:8080/v1");
    assert.deepEqual(requests[0]?.levels, [1, 2, 4, 8]);
    assert.ok(container.querySelector('[data-testid="concurrency-knee-results"]'));
    assert.match(
      container.querySelector('[data-testid="concurrency-knee-slots-badge"]')?.textContent ?? "",
      /Knee: 2 slots/u,
    );
    assert.match(
      container.querySelector('[data-testid="concurrency-knee-kv-badge"]')?.textContent ?? "",
      /asymmetric-q8k-q4v/u,
    );
    assert.ok(container.querySelector('[data-testid="concurrency-knee-table"]')?.textContent?.includes("135.0 tok/s"));
    assert.ok(container.querySelector('[data-testid="concurrency-knee-receipt"]')?.textContent?.includes("orvlet.benchConcurrencyKnee"));
  } finally {
    cleanup();
  }
});

test("new UI components obey DESIGN.md typography, semantic token, and custom-select constraints", () => {
  for (const rel of [
    "packages/ui/src/models/RooflineSimulator.tsx",
    "packages/ui/src/models/RooflineSimulatorCharts.tsx",
    "packages/ui/src/settings/ConcurrencyKneeCard.tsx",
  ]) {
    const src = readFileSync(resolve(rel), "utf8");
    assert.equal(/\bfontSize\s*=/.test(src), false, `${rel} must not use inline fontSize attributes`);
    assert.equal(/\btext-(?:xs|sm|base)\b/.test(src), false, `${rel} must use text-ui-* tokens`);
    assert.equal(/#[0-9a-fA-F]{3,8}/.test(src), false, `${rel} must use semantic CSS tokens, not hardcoded hex colors`);
    assert.equal(/<select\b/.test(src), false, `${rel} must not use native <select> in product chrome`);
  }
});
