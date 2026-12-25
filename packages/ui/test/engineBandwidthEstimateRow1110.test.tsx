// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/engineBandwidthEstimateRow1110.test.tsx
// Effective weight-bandwidth estimate (rows 1110 and 1228): the value is derived from active weights
// and measured decode throughput, with its formula, units and window; idle shows the live estimate as
// unavailable; the share of the published peak and the controlled reference read are labelled as an
// estimate and a workload measurement. Nothing is presented as a CPU, GPU, Neural Engine or bus counter.
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  orvletEngineBandwidthEstimateSchema,
  orvletEngineMonitorSnapshotSchema,
  type OrvletEngineBandwidthEstimate,
} from "@orvlet/shared/orvlet-engine-monitor";
import { orvletEngineBandwidthReferenceSchema, type OrvletEngineBandwidthReference } from "@orvlet/shared/orvlet-engine";
import { EngineBandwidthEstimateCard } from "../src/settings/model-library/EngineBandwidthEstimateCard.js";

const dense = (overrides: Partial<OrvletEngineBandwidthEstimate> = {}): OrvletEngineBandwidthEstimate => ({
  chip: "Apple M4 Pro",
  peakGBps: { low: 273, high: 273 },
  activeWeightBytes: 4_000_000_000,
  basis: "dense",
  tokensPerSecond: 50,
  live: true,
  effectiveGBps: 200,
  ...overrides,
});

const reference: OrvletEngineBandwidthReference = {
  measuredAt: 1_800_000_000,
  method: "metal-read-kernel",
  bufferBytes: 1 << 30,
  runs: 5,
  medianGBps: 500,
  bestGBps: 510.5,
  medianGpuSeconds: 0.002147,
  device: "Apple M5 Max",
};

function markup(estimate: OrvletEngineBandwidthEstimate | null | undefined, extra: Record<string, unknown> = {}) {
  return renderToStaticMarkup(createElement(EngineBandwidthEstimateCard, { estimate, ...extra }));
}

const baseSnapshot = {
  metrics: {
    startedAt: 1,
    uptimeSeconds: 1,
    totals: {
      requests: 0,
      completed: 0,
      rejected: 0,
      failed: 0,
      cancelled: 0,
      generationRequests: 0,
      promptTokens: 0,
      cachedPromptTokens: 0,
      outputTokens: 0,
      promptCacheHits: 0,
      promptCacheReuseRatio: 0,
    },
    live: { generating: false, model: null, tokensPerSecond: null, outputTokens: 0 },
    recent: [],
  },
  system: { physicalBytes: 1 },
  logs: [],
};

test("the validated monitor contract accepts the native estimate and older snapshots without it", () => {
  const estimate = dense();
  assert.deepEqual(orvletEngineBandwidthEstimateSchema.parse(estimate), estimate);
  assert.equal(orvletEngineBandwidthEstimateSchema.safeParse({ ...estimate, effectiveGBps: -1 }).success, false);
  assert.equal(orvletEngineBandwidthEstimateSchema.safeParse({ ...estimate, peakGBps: { low: 400, high: 300 } }).success, false);
  assert.equal(orvletEngineBandwidthEstimateSchema.safeParse({ ...estimate, basis: "unknown" }).success, false);
  assert.equal(orvletEngineBandwidthEstimateSchema.safeParse({ ...estimate, basis: "mixture-of-experts" }).success, false);
  assert.equal(orvletEngineBandwidthEstimateSchema.safeParse({ ...estimate, live: true, tokensPerSecond: null }).success, false);
  assert.equal(orvletEngineBandwidthEstimateSchema.safeParse({ ...estimate, effectiveGBps: Number.POSITIVE_INFINITY }).success, false);

  const current = orvletEngineMonitorSnapshotSchema.parse({ ...baseSnapshot, bandwidth: estimate });
  assert.deepEqual(current.bandwidth, estimate);
  const legacy = orvletEngineMonitorSnapshotSchema.parse(baseSnapshot);
  assert.equal(legacy.bandwidth, undefined);
  assert.equal(markup(legacy.bandwidth), "");
});

test("the new fields are validated: window, share, basis, reference and counter sets", () => {
  const full = dense({
    gpuCores: 20,
    peakBasis: "chip",
    peakShare: { low: 0.733, high: 0.733 },
    window: { kind: "live-request", counts: "output-updates", decodeTokens: 100, decodeSeconds: 2 },
    reference,
    gpuCounterSets: ["timestamp"],
  });
  assert.deepEqual(orvletEngineBandwidthEstimateSchema.parse(full), full);
  const accepts = (overrides: Partial<OrvletEngineBandwidthEstimate> & Record<string, unknown>) =>
    orvletEngineBandwidthEstimateSchema.safeParse({ ...full, ...overrides }).success;
  assert.equal(accepts({ window: { kind: "last-request", counts: "tokens", decodeTokens: 100, decodeSeconds: 2 } }), false,
    "a live estimate never carries the last request's window");
  assert.equal(accepts({ window: { kind: "live-request", counts: "output-updates", decodeTokens: 0, decodeSeconds: 2 } }), false);
  assert.equal(accepts({ window: { kind: "live-request", counts: "output-updates", decodeTokens: 3, decodeSeconds: 0 } }), false);
  assert.equal(accepts({ peakShare: { low: 0.8, high: 0.7 } }), false);
  assert.equal(accepts({ peakGBps: null, peakBasis: null }), false, "a share needs the published peak");
  assert.equal(accepts({ peakGBps: null, peakShare: null }), false, "a basis needs the published peak");
  assert.equal(accepts({ peakBasis: "measured" as never }), false);
  assert.equal(accepts({ reference: { ...reference, method: "dram-counter" } as never }), false);
  assert.equal(accepts({ reference: { ...reference, bestGBps: 400 } }), false);
  assert.equal(orvletEngineBandwidthReferenceSchema.safeParse({ ...reference, medianGBps: 0 }).success, false);
  assert.equal(orvletEngineMonitorSnapshotSchema.safeParse({ ...baseSnapshot, bandwidth: full }).success, true);
});

test("live dense decode shows the estimate with its formula, units and sampling window", () => {
  const html = markup(dense({
    window: { kind: "live-request", counts: "output-updates", decodeTokens: 99, decodeSeconds: 1.98 },
  }));
  assert.match(html, /about 200\.0 GB\/s effective \(estimate\) during decode/u);
  assert.match(html, /Apple M4 Pro published peak: 273 GB\/s/u);
  assert.match(html, /= 4 GB of loaded weights × 50\.0 measured decode tokens\/s \(1 GB = 10⁹ bytes\)/u);
  assert.match(html, /Rate window: the current request, first output to now: 99 output updates \(about one per token\) in 1\.98 s/u);
  assert.match(html, /KV-cache reads, activations and prompt processing are excluded; it is not a memory-bus measurement/u);
  assert.doesNotMatch(html, /DRAM|measured (memory|DRAM) bandwidth|saturation counter/iu);
});

test("idle shows the live estimate as unavailable and labels the last decode with its own window", () => {
  const html = markup(dense({
    live: false,
    tokensPerSecond: 12.5,
    effectiveGBps: 50,
    window: { kind: "last-request", counts: "tokens", decodeTokens: 250, decodeSeconds: 20 },
  }));
  assert.match(html, /Live estimate unavailable: no decode in progress\./u);
  assert.match(html, /Last decode: about 50\.0 GB\/s effective \(estimate\)\./u);
  assert.match(html, /the last finished request, first to last token: 250 tokens in 20 s/u);
  assert.doesNotMatch(html, /during decode/u);
});

test("unsupported estimate bases and unavailable rates never become invented bandwidth numbers", () => {
  const moe = markup(dense({
    basis: "mixture-of-experts",
    activeWeightBytes: null,
    tokensPerSecond: 50,
    effectiveGBps: null,
  }));
  assert.match(moe, /not estimated for mixture-of-experts models/u);
  assert.doesNotMatch(moe, /about [\d.]+ GB\/s effective/u);

  const noModel = markup(dense({ basis: "no-model", activeWeightBytes: null, tokensPerSecond: null, effectiveGBps: null }));
  assert.match(noModel, /No model is loaded; effective weight bandwidth is unavailable/u);

  const noRate = markup(dense({ tokensPerSecond: null, effectiveGBps: null }));
  assert.match(noRate, /unavailable until decode throughput is measured/u);

  const idleNoRate = markup(dense({ live: false, tokensPerSecond: null, effectiveGBps: null }));
  assert.match(idleNoRate, /No current or previous measured decode rate is available/u);
});

test("published ranges, configuration peaks and unknown peaks are rendered without extrapolation", () => {
  const range = markup(dense({ chip: "Apple M3 Max", peakGBps: { low: 300, high: 400 }, peakBasis: "range" }));
  assert.match(range, /Apple M3 Max published peak: 300–400 GB\/s, configuration not identified/u);
  const exact = markup(dense({ chip: "Apple M5 Max", gpuCores: 40, peakGBps: { low: 614, high: 614 }, peakBasis: "configuration" }));
  assert.match(exact, /Apple M5 Max \(40-core GPU\) published peak: 614 GB\/s/u);
  const unknown = markup(dense({ chip: "Apple M9", peakGBps: null }));
  assert.match(unknown, /Apple M9 published peak unknown/u);
});

test("the share of peak is a labelled estimate meter, a range for a range peak, and never clamped", () => {
  const exact = markup(dense({ peakShare: { low: 0.733, high: 0.733 }, peakBasis: "chip" }));
  assert.match(exact, /Estimated share of published peak: 73% \(estimate, not a hardware counter\)/u);
  assert.match(exact, /role="meter"/u);
  assert.match(exact, /aria-valuetext="73%, estimate"/u);
  const range = markup(dense({ chip: "Apple M3 Max", peakGBps: { low: 300, high: 400 }, peakBasis: "range", peakShare: { low: 0.5, high: 0.667 } }));
  assert.match(range, /Estimated share of published peak: 50%–67%/u);
  const over = markup(dense({ peakShare: { low: 1.465, high: 1.465 } }));
  assert.match(over, /147%/u);
  assert.match(over, /above the published peak, so it overcounts/u);
  assert.doesNotMatch(markup(dense()), /engine-monitor-bandwidth-meter/u, "no share, no meter");
});

test("the reference read is a workload measurement compared with the estimate and the peak", () => {
  const html = markup(dense({ chip: "Apple M5 Max", peakGBps: { low: 614, high: 614 }, peakBasis: "configuration",
    gpuCores: 40, peakShare: { low: 0.326, high: 0.326 }, reference }), { onMeasureReference: () => undefined, canMeasure: true });
  assert.match(html, /a controlled Metal kernel read 1 GiB at 500\.0 GB\/s \(median of 5 runs, best 510\.5; bytes ÷ GPU time\)/u);
  assert.match(html, /This measures that workload, not the memory bus\./u);
  assert.match(html, /The live decode estimate is 40% of it\./u);
  assert.match(html, /The reference reached 81% of the published peak\./u);
  assert.match(html, /engine-monitor-bandwidth-reference-mark/u);
  assert.match(html, /Measure reference read/u);
  const waiting = markup(dense(), { onMeasureReference: () => undefined, canMeasure: false });
  assert.match(waiting, /No reference read yet/u);
  assert.match(waiting, /disabled=""/u, "the button waits for an idle running engine");
  const failed = markup(dense(), { onMeasureReference: () => undefined, measureError: "A request is running." });
  assert.match(failed, /role="alert"[^>]*>A request is running\./u);
});

test("the counter sets Metal exposes are stated, so the missing bus counter is explicit", () => {
  const html = markup(dense({ gpuCounterSets: ["timestamp"] }));
  assert.match(html, /No memory-traffic counter is available to apps on this Mac; Metal exposes these GPU counter sets: timestamp\./u);
  assert.match(markup(dense({ gpuCounterSets: [] })), /counter sets: none\./u);
});
