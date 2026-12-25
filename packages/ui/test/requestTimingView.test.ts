// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/requestTimingView.test.ts
// Developer tools: latency waterfall and delta-gap heatmap (specs/request-timing.md) and the prompt
// cache timeline (specs/prompt-cache-visualizer.md) over session/debug rounds.
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { SessionDebugRound } from "@orvlet/shared";
import {
  HEATMAP_MAX_COLUMNS,
  bucketGaps,
  cacheTimeline,
  gapHeatmap,
  gapIntensity,
  latencyRow,
  latencyRows,
  promptCacheWarmAvailability,
} from "../src/developer-tools/requestTiming.js";
import {
  PromptCacheTimelineSection,
  RequestLatencySection,
} from "../src/developer-tools/RequestTimingSections.js";
import type { PromptCacheWarmState } from "../src/hooks/usePromptCacheWarm.js";

function round(index: number, overrides: Partial<SessionDebugRound> = {}): SessionDebugRound {
  return {
    eventKey: `e${index}`,
    requestId: `r${index}`,
    requestIndex: index,
    recordedAt: index,
    usage: { inputTokens: 1000, outputTokens: 50, cachedInputTokens: 0 },
    hitRate: 0,
    generationDurationMs: 400,
    tokensPerSecond: 125,
    ...overrides,
  };
}

test("the waterfall splits a request into queue, connect, prefill and generation", () => {
  const row = latencyRow(
    round(1, {
      timing: {
        admissionWaitMs: 50,
        firstEventMs: 80,
        firstContentMs: 400,
        durationMs: 1000,
        cadence: { deltaCount: 3, firstDeltaMs: 300, intervalsMs: [10, 20], truncated: false, meanMs: 15, p50Ms: 10, p95Ms: 20, maxMs: 20, stddevMs: 5 },
      },
    }),
  )!;
  assert.deepEqual(row.segments, { queueMs: 50, connectMs: 30, prefillMs: 220, generateMs: 700 });
  assert.equal(row.firstTokenMs, 300, "the raw first delta, not the later visible content");
  assert.equal(row.heldMs, 100);
  assert.equal(row.gaps?.p95Ms, 20);
  // Without timing (older hosts) there is no row.
  assert.equal(latencyRow(round(2)), null);
  // Out-of-order or missing values never make a negative segment.
  const odd = latencyRow(round(3, { timing: { firstEventMs: 900, firstContentMs: 100, durationMs: 500 } }))!;
  assert.deepEqual(odd.segments, { queueMs: 0, connectMs: 500, prefillMs: 0, generateMs: 0 });
});

test("rows are the latest requests first on a shared scale", () => {
  const rounds = Array.from({ length: 25 }, (_, index) =>
    round(index + 1, { timing: { durationMs: (index + 1) * 10, firstEventMs: 1, firstContentMs: 2 } }),
  );
  const { rows, scaleMs } = latencyRows(rounds);
  assert.equal(rows.length, 20);
  assert.equal(rows[0]?.requestIndex, 25);
  assert.equal(scaleMs, 250);
});

test("heatmap buckets keep the largest gap and scale to the largest p95", () => {
  const gaps = Array.from({ length: 200 }, (_, index) => (index === 150 ? 500 : 10));
  const cells = bucketGaps(gaps);
  assert.ok(cells.length <= HEATMAP_MAX_COLUMNS);
  assert.equal(cells[0]?.fromGap, 1);
  assert.equal(cells.at(-1)?.toGap, 200);
  const spike = cells.find((cell) => cell.fromGap <= 151 && cell.toGap >= 151)!;
  assert.equal(spike.maxMs, 500, "a spike is not averaged away");
  assert.deepEqual(bucketGaps([5, 7], 64), [
    { fromGap: 1, toGap: 1, maxMs: 5 },
    { fromGap: 2, toGap: 2, maxMs: 7 },
  ]);
  const heatmap = gapHeatmap([
    round(1, { timing: { durationMs: 1, cadence: { deltaCount: 3, firstDeltaMs: 1, intervalsMs: [10, 40], truncated: false, meanMs: 25, p50Ms: 10, p95Ms: 40, maxMs: 40, stddevMs: 15 } } }),
    round(2, { timing: { durationMs: 1, cadence: { deltaCount: 3, firstDeltaMs: 1, truncated: false, meanMs: 25, p50Ms: 10, p95Ms: 90, maxMs: 90, stddevMs: 15 } } }),
  ]);
  assert.equal(heatmap.rows.length, 1, "a round without kept gaps has no heatmap row");
  assert.equal(heatmap.scaleMs, 40);
  assert.equal(gapIntensity(20, 40), 0.5);
  assert.equal(gapIntensity(400, 40), 1);
  assert.equal(gapIntensity(5, 0), 0);
});

test("the cache timeline splits each prompt and marks a prefix that was not reused", () => {
  const { rows, scaleTokens, reportsCache } = cacheTimeline([
    round(1, { turnId: "t1", usage: { inputTokens: 1000, cachedInputTokens: 0, cachedWriteInputTokens: 900 }, hitRate: 0 }),
    round(2, { turnId: "t1", usage: { inputTokens: 1200, cachedInputTokens: 950, cachedWriteInputTokens: 200 }, hitRate: 0.79 }),
    round(3, { turnId: "t2", usage: { inputTokens: 1500, cachedInputTokens: 100, cachedWriteInputTokens: 5000 }, hitRate: 0.07 }),
  ]);
  assert.equal(reportsCache, true);
  assert.equal(scaleTokens, 1500);
  assert.deepEqual(
    rows.map((row) => [row.cachedTokens, row.writtenTokens, row.uncachedTokens, row.prefixBroken]),
    [
      [0, 900, 100, false],
      [950, 200, 50, false],
      [100, 1400, 0, true],
    ],
  );
  // A provider that never reports cache use is never marked.
  const plain = cacheTimeline([round(1), round(2)]);
  assert.equal(plain.reportsCache, false);
  assert.ok(plain.rows.every((row) => !row.prefixBroken && row.uncachedTokens === 1000));
});

test("the sections render measured values and empty states", () => {
  const rounds = [
    round(1, {
      turnId: "t1",
      usage: { inputTokens: 1000, cachedInputTokens: 800 },
      hitRate: 0.8,
      timing: {
        admissionWaitMs: 0,
        firstEventMs: 20,
        firstContentMs: 120,
        durationMs: 900,
        cadence: { deltaCount: 3, firstDeltaMs: 100, intervalsMs: [10, 300], truncated: true, meanMs: 155, p50Ms: 10, p95Ms: 300, maxMs: 300, stddevMs: 145 },
      },
    }),
  ];
  const latency = renderToStaticMarkup(createElement(RequestLatencySection, { rounds }));
  assert.match(latency, /first token 100 ms · total 900 ms · 125\.0 tok\/s/);
  assert.match(latency, /3 deltas · gap p50 10 ms · p95 300 ms · max 300 ms · jitter 145 ms/);
  assert.match(latency, /shown 20 ms after arrival/);
  assert.match(latency, /Gap 2: 300 ms/);
  assert.match(latency, /first 512/);
  const cache = renderToStaticMarkup(createElement(PromptCacheTimelineSection, { rounds }));
  assert.match(cache, /1,000 · 80%/);
  assert.match(cache, /800 cached, 0 written, 200 not cached/);
  assert.match(renderToStaticMarkup(createElement(RequestLatencySection, { rounds: [] })), /No timed model request yet/);
  assert.match(renderToStaticMarkup(createElement(PromptCacheTimelineSection, { rounds: [round(1)] })), /reported no cached prompt tokens/);
});

test("the cache timeline separates provider-reported counts, reported zeros and unknown counts (row 1500)", () => {
  const unknown = round(2, { usage: { inputTokens: 1000 }, hitRate: null, providerRequestId: "chatcmpl-9" });
  const timeline = cacheTimeline([round(1), unknown]);
  assert.deepEqual(
    timeline.rows.map((row) => [row.cacheReport, row.cachedTokens, row.uncachedTokens, row.unknownTokens]),
    [
      ["reported", 0, 1000, 0],
      ["unknown", 0, 0, 1000],
    ],
  );
  assert.equal(timeline.noReports, false);
  const markup = renderToStaticMarkup(createElement(PromptCacheTimelineSection, { rounds: [unknown] }));
  assert.match(markup, /did not report cache use for these requests; the amounts are unknown/);
  assert.doesNotMatch(markup, /reported no cached prompt tokens/);
  assert.match(markup, /Cache use not reported by the provider \(unknown\)\. Response chatcmpl-9\./);
  assert.match(markup, /1,000 prompt tokens, cache use not reported/);
  const reported = renderToStaticMarkup(
    createElement(PromptCacheTimelineSection, {
      rounds: [
        round(1, {
          usage: { inputTokens: 1000, cachedInputTokens: 0 },
          cacheControls: {
            surface: "orvlet-engine",
            partition: { state: "sent", carrier: "prompt_cache_key", fingerprint: "0123456789ab" },
            breakpoints: { state: "not_applicable", count: 0, ttls: [] },
            retention: { state: "not_requested" },
            warming: "available",
            appendOnlyUpdates: "not_wired",
          },
        }),
        round(2, { usage: { inputTokens: 1100, cachedInputTokens: 0 }, cacheMissCause: "other" }),
      ],
    }),
  );
  assert.match(reported, /Provider reported 0 of 1,000 prompt tokens read from cache\. Sent: partition key \(0123456789ab\)\./);
  assert.match(reported, /reported no cached prompt tokens/);
  assert.match(reported, /Likely cause: other or unknown prefix change\. Orvlet(&#x27;|')s estimate, not reported by the provider\./);
});

test("the Warm button is offered only for the engine surface and reports the real outcome", () => {
  const controls = (surface: "orvlet-engine" | "openai" | "other", warming: "available" | "not_wired" | "unavailable") => ({
    surface,
    partition: { state: "sent" as const, carrier: "prompt_cache_key" as const, fingerprint: "0123456789ab" },
    breakpoints: { state: "not_applicable" as const, count: 0, ttls: [] },
    retention: { state: "not_requested" as const },
    warming,
    appendOnlyUpdates: "not_wired" as const,
  });
  const render = (rounds: SessionDebugRound[], state: PromptCacheWarmState) => {
    let clicks = 0;
    const html = renderToStaticMarkup(
      createElement(PromptCacheTimelineSection, { rounds, warm: { state, onWarm: () => { clicks += 1; } } }),
    );
    return { html, clicks };
  };
  const engine = [round(1, { cacheControls: controls("orvlet-engine", "available") })];
  // The latest request's controls decide: a later OpenAI request makes warming not wired.
  assert.equal(promptCacheWarmAvailability(engine), "available");
  assert.equal(promptCacheWarmAvailability([...engine, round(2, { cacheControls: controls("openai", "not_wired") })]), "not_wired");
  assert.equal(promptCacheWarmAvailability([...engine, round(2)]), "available", "a round without controls is skipped");
  assert.equal(promptCacheWarmAvailability([round(1)]), null);

  const idle = render(engine, { status: "idle" }).html;
  assert.match(idle, /data-testid="developer-tools-cache-warm-button"/u);
  assert.match(idle, />Warm cache</u);
  assert.match(idle, /Nothing is generated and no tools run\./u);
  const warming = render(engine, { status: "warming" }).html;
  assert.match(warming, /<button[^>]*disabled=""[^>]*>Warming…<\/button>/u, "one warm at a time");
  const warmed = render(engine, {
    status: "done",
    result: {
      sessionId: "s",
      outcome: "warmed",
      receipt: { model: "m", partition: "pc-0123456789abcdef", promptTokens: 7132, cachedTokens: 0, keptTokens: 7132, outputTokens: 0 },
    },
  }).html;
  assert.match(warmed, /data-cache-warm-outcome="warmed"/u);
  assert.match(warmed, /Warmed this task&#x27;s engine cache \(partition pc-0123456789abcdef\): 7132 prompt tokens, 0 already cached, 7132 kept\. Nothing was generated\./u);
  const failed = render(engine, {
    status: "done",
    result: { sessionId: "s", outcome: "failed", message: "The engine refused cache warming (HTTP 409).", statusCode: 409 },
  }).html;
  assert.match(failed, /data-cache-warm-outcome="failed"/u);
  assert.doesNotMatch(failed, /Warmed this task/u, "a failure is never shown as success");
  assert.match(failed, /HTTP 409/u);
  assert.match(render(engine, { status: "failed", message: "Agent runtime is not running." }).html, /Cache warming failed: Agent runtime is not running\./u);

  const openai = render([round(1, { cacheControls: controls("openai", "not_wired") })], { status: "idle" }).html;
  assert.doesNotMatch(openai, /developer-tools-cache-warm-button/u);
  assert.match(openai, /Cache warming for this provider is not wired in Orvlet; nothing can be sent\./u);
  const other = render([round(1, { cacheControls: controls("other", "unavailable") })], { status: "idle" }).html;
  assert.doesNotMatch(other, /developer-tools-cache-warm-button/u);
  assert.match(other, /This provider has no cache warming in Orvlet; nothing can be sent\./u);
  // Without the action (a client that cannot warm) nothing is offered.
  assert.doesNotMatch(renderToStaticMarkup(createElement(PromptCacheTimelineSection, { rounds: engine })), /developer-tools-cache-warm/u);
});

test("a request sent under another account than the previous one is marked as such", () => {
  const controls = (credentialRef?: string) => ({
    surface: "openai" as const,
    partition: { state: "sent" as const, carrier: "prompt_cache_key" as const, fingerprint: "0123456789ab" },
    breakpoints: { state: "not_applicable" as const, count: 0, ttls: [] },
    retention: { state: "not_requested" as const },
    warming: "not_wired" as const,
    appendOnlyUpdates: "not_wired" as const,
    account: { providerId: "openai", ...(credentialRef ? { credentialRef } : {}) },
  });
  const rounds = [
    round(1, { cacheControls: controls("provider:a") }),
    round(2, { cacheControls: controls("provider:a") }),
    round(3, { cacheControls: controls("provider:b") }),
    round(4),
    round(5, { cacheControls: controls("provider:b") }),
  ];
  assert.deepEqual(cacheTimeline(rounds).rows.map((row) => row.accountChanged), [false, false, true, false, false]);
  const html = renderToStaticMarkup(createElement(PromptCacheTimelineSection, { rounds }));
  assert.equal(html.match(/data-cache-account-changed="true"/gu)?.length, 1);
  assert.match(html, /Sent under a different provider account than the previous request\./u);
  assert.match(html, /Account: provider openai, credential provider:b\./u);
});
