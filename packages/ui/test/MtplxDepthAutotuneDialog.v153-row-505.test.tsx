import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  MtplxDepthAutotuneActions,
  MtplxDepthAutotuneDetails,
  mtpDepthCandidateName,
  type MtpDepthAutotuneResult,
} from "../src/settings/local-models/MtplxDepthAutotuneDialog.js";

const result: MtpDepthAutotuneResult = {
  version: "test",
  createdAt: "2026-09-30T00:00:00Z",
  model: "mlx/qwen3.5-8b",
  engineGeneration: 2,
  machine: { chip: "Apple M4", memoryBytes: 16_000_000_000, osVersion: "26.0" },
  candidates: [
    {
      depth: null,
      samples: [
        { outputTokens: 64, generationTokensPerSecond: 31, durationMs: 2_064 },
        { outputTokens: 64, generationTokensPerSecond: 33, durationMs: 1_940 },
      ],
      medianGenerationTokensPerSecond: 32,
    },
    {
      depth: 1,
      samples: [
        { outputTokens: 64, generationTokensPerSecond: 34, durationMs: 1_882 },
        { outputTokens: 64, generationTokensPerSecond: 36, durationMs: 1_777 },
      ],
      medianGenerationTokensPerSecond: 35,
    },
  ],
  bestDepth: null,
};

test("MTP depth results label the plain baseline and every measured rate", () => {
  assert.equal(mtpDepthCandidateName(null), "Plain decoding");
  assert.equal(mtpDepthCandidateName(1), "MTP depth 1");

  const html = renderToStaticMarkup(
    createElement(MtplxDepthAutotuneDetails, { result }),
  );
  assert.match(html, /Recommended: Plain decoding/u);
  assert.match(html, /Plain decoding · Recommended/u);
  assert.match(html, /64 tokens · 31\.0 tokens\/s · 2\.06 s; 64 tokens · 33\.0 tokens\/s · 1\.94 s/u);
  const actions = renderToStaticMarkup(
    createElement(MtplxDepthAutotuneActions, {
      result,
      applying: false,
      canApply: true,
      onOpenChange: () => {},
      onApply: () => {},
    }),
  );
  assert.match(actions, /Apply plain decoding on next load/u);
});

test("MTP result application is disabled when the measured target became stale", () => {
  const html = renderToStaticMarkup(
    createElement(MtplxDepthAutotuneActions, {
      result: { ...result, bestDepth: 1 },
      applying: false,
      canApply: false,
      onOpenChange: () => {},
      onApply: () => {},
    }),
  );
  assert.match(html, /disabled=""[^>]*data-testid="mtp-depth-apply"/u);
  assert.match(html, /Apply depth 1 on next load/u);
});

test("MTP depth results withhold a winner measured under thermal pressure (row 1115)", () => {
  const reading = { powerMode: "balanced", dutyCycle: 1, thermalState: 2, lowPowerMode: false, powerSource: "ac" };
  const withheld: MtpDepthAutotuneResult = {
    ...result,
    conditions: { start: reading, end: reading, worstThermalState: 2, minimumDutyCycle: 1, lowPowerModeObserved: false,
      powerSources: ["ac"], powerModes: ["balanced"], recommendationWithheld: ["thermal-serious"] },
  };
  const html = renderToStaticMarkup(createElement(MtplxDepthAutotuneDetails, { result: withheld }));
  assert.match(html, /Fastest measured: Plain decoding/u);
  assert.match(html, /Not recommended: the Mac reached serious thermal pressure/u);
  assert.match(html, /Thermal state: serious at worst\. Power: power adapter, balanced mode\./u);
  assert.doesNotMatch(html, /Recommended:/u);
  const actions = renderToStaticMarkup(createElement(MtplxDepthAutotuneActions, {
    result: withheld, applying: false, canApply: true, onOpenChange: () => {}, onApply: () => {} }));
  assert.match(actions, /Tune again to apply/u);
  assert.match(actions, /disabled=""/u);
});
