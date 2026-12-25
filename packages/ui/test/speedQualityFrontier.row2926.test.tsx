// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/speedQualityFrontier.row2926.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import {
  REQUIRED_COMPETITOR_ENGINES,
  speedQualityFrontier,
  type FrontierSnapshot,
} from "@orvlet/shared/speed-quality-frontier";
import { SpeedQualityFrontier } from "../src/settings/local-models/SpeedQualityFrontier.js";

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
    document: doc,
    cleanup() {
      act(() => root.unmount());
      container.remove();
    },
  };
}

const SCORED_SNAPSHOT: FrontierSnapshot = {
  row: 2926,
  generatedAt: "2026-11-20T00:00:00.000Z",
  machine: "Apple M5 Max",
  suiteItems: 20,
  metric: "decode tok/s vs 20-item quality suite",
  requiredCompetitors: REQUIRED_COMPETITOR_ENGINES,
  families: [
    {
      family: "demo-on-frontier",
      displayName: "Demo On-Frontier",
      checkpoint: "demo-8b-4bit",
      measuredAt: "2026-11-20T00:00:00.000Z",
      machine: "Apple M5 Max",
      points: [
        { engine: "orvlet-mlx", decodeTps: 120.4, prefillTps: 3400, quality: 0.95, qualityMetric: "20-item local quality suite" },
        { engine: "mlx-lm", decodeTps: 98.2, prefillTps: 3100, quality: 0.95, qualityMetric: "20-item local quality suite" },
        { engine: "omlx", decodeTps: 112.0, prefillTps: 2900, quality: 0.9, qualityMetric: "20-item local quality suite" },
      ],
      notMeasured: [{ engine: "kapitsa", reason: "not installed" }],
      frontier: ["omlx", "mlx-lm"],
      status: "on-frontier",
      onOrBeyond: true,
      qualityMeasuredCount: 3,
      gap: null,
      plan: null,
      rerunCommand: "node scripts/frontier-bench-row2926.mjs --family demo-on-frontier",
    },
    {
      family: "demo-trailing",
      displayName: "Demo Trailing",
      checkpoint: "demo-27b-4bit",
      measuredAt: "2026-11-20T00:00:00.000Z",
      machine: "Apple M5 Max",
      points: [
        { engine: "mtplx", decodeTps: 52.0, prefillTps: 900, quality: 0.9, qualityMetric: "20-item local quality suite" },
        { engine: "orvlet-mtp", decodeTps: 45.0, prefillTps: 810, quality: 0.85, qualityMetric: "20-item local quality suite" },
      ],
      notMeasured: [{ engine: "splash", reason: "not run" }],
      frontier: ["mtplx"],
      status: "trailing",
      onOrBeyond: false,
      qualityMeasuredCount: 2,
      gap: {
        against: "mtplx",
        orvletVariant: "orvlet-mtp",
        decodeTps: 7.0,
        quality: 0.05,
        basis: "speed-and-quality",
        summary: "Orvlet MTP trails MTPLX by 7 tok/s and 5 percentage points.",
      },
      plan: "Optimize MTP draft depth and re-check greedy logits.",
      rerunCommand: "node scripts/frontier-bench-row2926.mjs --family demo-trailing",
    },
  ],
};

test("SpeedQualityFrontier renders committed snapshot with family tabs, honest unmeasured band, and gap tracker", () => {
  const { container, cleanup } = mount(<SpeedQualityFrontier snapshot={speedQualityFrontier} />);
  try {
    assert.ok(container.querySelector('[data-testid="speed-quality-frontier"]'));
    assert.ok(container.querySelector('[data-testid="speed-quality-summary"]')?.textContent?.includes("0 / "));
    assert.ok(container.querySelector('[data-testid="speed-quality-unmeasured-band"]'));
    assert.ok(container.querySelector('[data-testid="speed-quality-gap-card"]'));

    // Switching tabs updates active family panel and chart points.
    const qwen38Tab = container.querySelector('[data-testid="frontier-tab-qwen3.8-27b"]') as HTMLButtonElement | null;
    assert.ok(qwen38Tab, "expected Qwen3.8 27B family tab");
    act(() => {
      qwen38Tab.click();
    });
    const activePanel = container.querySelector('[data-testid="speed-quality-family"]');
    assert.equal(activePanel?.getAttribute("data-family"), "qwen3.8-27b");
    assert.ok(activePanel?.textContent?.includes("MTPLX"));

    // Clicking a point updates the live readout.
    const mtplxPoint = container.querySelector('[data-testid="speed-quality-point"][data-engine="mtplx"]');
    assert.ok(mtplxPoint, "expected MTPLX point on Qwen3.8 27B chart");
    act(() => {
      mtplxPoint.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    const readout = container.querySelector('[data-testid="speed-quality-readout"]');
    assert.ok(readout?.textContent?.includes("MTPLX"));
    assert.ok(readout?.textContent?.includes("47.0 tok/s"));
    assert.ok(readout?.textContent?.includes("Unmeasured"));

    // Expanding the per-family gap tracker lists all non-frontier families.
    const toggle = container.querySelector('[data-testid="speed-quality-gap-tracker-toggle"]') as HTMLButtonElement | null;
    assert.ok(toggle);
    act(() => {
      toggle.click();
    });
    const tracker = container.querySelector('[data-testid="speed-quality-gap-tracker"]');
    assert.ok(tracker?.textContent?.includes("MiniMax M2.1"));
  } finally {
    cleanup();
  }
});

test("SpeedQualityFrontier supports keyboard tab navigation and renders 2D Pareto frontier step line when scored", () => {
  const { container, cleanup } = mount(<SpeedQualityFrontier snapshot={SCORED_SNAPSHOT} />);
  try {
    assert.ok(container.querySelector('[data-testid="speed-quality-pareto-line"]'), "expected 2D Pareto step line");
    assert.equal(container.querySelector('[data-testid="speed-quality-unmeasured-band"]'), null);
    assert.ok(container.textContent?.includes("On frontier"));

    const firstTab = container.querySelector('[data-testid="frontier-tab-demo-on-frontier"]') as HTMLButtonElement;
    act(() => {
      firstTab.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    const panel = container.querySelector('[data-testid="speed-quality-family"]');
    assert.equal(panel?.getAttribute("data-family"), "demo-trailing");
    assert.ok(panel?.textContent?.includes("Orvlet MTP trails MTPLX by 7 tok/s"));

    // ArrowRight on focused SVG point selects the next engine in the readout.
    const firstPoint = container.querySelector('[data-testid="speed-quality-point"][data-engine="mtplx"]');
    assert.ok(firstPoint);
    act(() => {
      firstPoint.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    const readout = container.querySelector('[data-testid="speed-quality-readout"]');
    assert.ok(readout?.textContent?.includes("Orvlet MTP"));
    assert.ok(readout?.textContent?.includes("85%"));
  } finally {
    cleanup();
  }
});

test("SpeedQualityFrontier renders calm empty state when snapshot has zero families", () => {
  const { container, cleanup } = mount(
    <SpeedQualityFrontier
      snapshot={{ ...SCORED_SNAPSHOT, families: [] }}
    />,
  );
  try {
    assert.ok(container.querySelector('[data-testid="speed-quality-frontier-empty"]'));
  } finally {
    cleanup();
  }
});

test("SpeedQualityFrontier components obey DESIGN.md typography and token constraints", () => {
  for (const rel of [
    "packages/ui/src/settings/local-models/SpeedQualityFrontier.tsx",
    "packages/ui/src/settings/local-models/SpeedQualityFrontierChart.tsx",
    "packages/ui/src/settings/local-models/SpeedQualityFrontierDetails.tsx",
  ]) {
    const src = readFileSync(resolve(rel), "utf8");
    assert.equal(/\bfontSize\s*=/.test(src), false, `${rel} must not use inline fontSize attributes`);
    assert.equal(/\btext-(?:xs|sm|base)\b/.test(src), false, `${rel} must use text-ui-* tokens, not raw Tailwind text-xs/sm/base`);
    assert.equal(/#[0-9a-fA-F]{3,8}/.test(src), false, `${rel} must use semantic CSS tokens, not hardcoded hex colors`);
  }
});
