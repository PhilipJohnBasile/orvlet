// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/tokenConfidenceStrip-v153-row-1196.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { LoopMonitorMetrics } from "@orvlet/shared/loop-monitor";
import { TokenConfidenceStrip } from "../src/v4/TokenConfidenceStrip.js";

test("renders available token metrics as an accessible confidence strip and omits missing signals", async () => {
  const document = testDom.window.document;
  const container = document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () => root.render(<TokenConfidenceStrip metrics={undefined} />));
  assert.equal(container.querySelector("[data-testid='token-confidence-strip']"), null);

  const metrics: LoopMonitorMetrics = { tokens: 64, confidence: 0.75, entropy: 0.25, perplexity: 1.33 };
  await act(async () => root.render(<TokenConfidenceStrip metrics={metrics} />));
  const strip = container.querySelector<HTMLElement>("[data-testid='token-confidence-strip']")!;
  assert.match(strip.textContent ?? "", /Confidence 75%/);
  assert.match(strip.textContent ?? "", /Entropy 0\.25/);
  assert.match(strip.textContent ?? "", /Perplexity 1\.33/);
  assert.equal(strip.querySelector("[role='meter']")?.getAttribute("aria-valuenow"), "0.75");
  await act(async () => root.unmount());
});
