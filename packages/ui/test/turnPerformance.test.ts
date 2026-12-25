// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/*.test.ts
// Regression tests for specs/provider-neutral-models.md "Turn performance": the footer shows local
// model speed and leaves out what was not measured or reported.
import assert from "node:assert/strict";
import test from "node:test";
import { formatTurnPerformance } from "../src/v4/turnPerformance.js";

test("a full measurement shows first token, speed, prompt and cached tokens", () => {
  assert.deepEqual(
    formatTurnPerformance({
      modelRequestCount: 1,
      timeToFirstTokenMs: 2_400,
      outputTokens: 383,
      promptTokens: 1_234,
      cachedPromptTokens: 1_100,
      decodeTokens: 382,
      decodeMs: 10_000,
    }),
    {
      summary: "38.2 tok/s",
      detail: "First token 2.4 s · 38.2 tok/s · 1,234 prompt tokens (1,100 cached)",
    },
  );
});

test("several requests are counted and a zero cache count is not shown", () => {
  assert.deepEqual(
    formatTurnPerformance({
      modelRequestCount: 3,
      timeToFirstTokenMs: 95_000,
      promptTokens: 12,
      cachedPromptTokens: 0,
      decodeTokens: 1_500,
      decodeMs: 10_000,
    }),
    {
      summary: "150 tok/s",
      detail: "First token 1 min 35 s · 150 tok/s · 12 prompt tokens · 3 requests",
    },
  );
});

test("without a speed the footer falls back to the time to first token", () => {
  assert.deepEqual(
    formatTurnPerformance({ modelRequestCount: 1, timeToFirstTokenMs: 12_345, promptTokens: 1 }),
    { summary: "First token 12 s", detail: "First token 12 s · 1 prompt token" },
  );
});

test("nothing measured shows nothing", () => {
  assert.equal(formatTurnPerformance(undefined), null);
  assert.equal(formatTurnPerformance({ modelRequestCount: 1, promptTokens: 40 }), null);
  assert.equal(
    formatTurnPerformance({ modelRequestCount: 1, decodeTokens: 10, decodeMs: 0 }),
    null,
  );
  // Sub-50ms single-packet bursts never emit absurd rates; sub-second TTFT formats in ms.
  assert.deepEqual(
    formatTurnPerformance({
      modelRequestCount: 1,
      timeToFirstTokenMs: 29,
      decodeTokens: 110,
      decodeMs: 3,
    }),
    { summary: "First token 29 ms", detail: "First token 29 ms" },
  );
});

test("server timings join the tooltip, not the footer summary", () => {
  assert.deepEqual(
    formatTurnPerformance({
      modelRequestCount: 1,
      timeToFirstTokenMs: 2_400,
      decodeTokens: 382,
      decodeMs: 10_000,
      serverPromptTokens: 1_234,
      serverPromptMs: 1_000,
      serverDecodeTokens: 451,
      serverDecodeMs: 10_000,
    }),
    { summary: "38.2 tok/s", detail: "First token 2.4 s · 38.2 tok/s · Server: prompt 1,234 tok/s · 45.1 tok/s" },
  );
  assert.equal(
    formatTurnPerformance({ modelRequestCount: 1, decodeTokens: 10, decodeMs: 1_000, serverPromptTokens: 5, serverPromptMs: 0 })?.detail,
    "10.0 tok/s",
    "a figure with no time is left out",
  );
});

test("a context shift is a visible notice in the footer, with the counts in the tooltip", () => {
  const formatted = formatTurnPerformance({
    modelRequestCount: 1,
    decodeTokens: 100,
    decodeMs: 2_000,
    serverContextShifts: 1,
    serverDiscardedTokens: 255,
    serverTruncatedTokens: 510,
  });
  assert.equal(formatted?.summary, "50.0 tok/s · context trimmed");
  assert.match(formatted?.detail ?? "", /Context trimmed: 1 shift \(255 tokens dropped\), 510 prompt tokens cut/u);
  assert.equal(formatTurnPerformance({ modelRequestCount: 1, decodeTokens: 100, decodeMs: 2_000 })?.summary, "50.0 tok/s");
});
