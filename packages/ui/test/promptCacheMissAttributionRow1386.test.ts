// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/promptCacheMissAttributionRow1386.test.ts
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import test from "node:test";
import type { SessionDebugRound } from "@orvlet/shared";
import { PromptCacheTimelineSection } from "../src/developer-tools/RequestTimingSections.js";
import { TaskCostCacheMisses } from "../src/task-cost/TaskCostCacheMisses.js";
import { cacheTimeline } from "../src/developer-tools/requestTiming.js";

function round(
  requestId: string,
  inputTokens: number,
  cachedInputTokens: number,
  cacheMissCause?: SessionDebugRound["cacheMissCause"],
): SessionDebugRound {
  return {
    eventKey: requestId,
    requestId,
    requestIndex: Number(requestId.replace(/\D/gu, "")) || 1,
    recordedAt: 10_000,
    usage: { inputTokens, cachedInputTokens, cachedWriteInputTokens: 0 },
    hitRate: inputTokens === 0 ? null : cachedInputTokens / inputTokens,
    generationDurationMs: null,
    tokensPerSecond: null,
    ...(cacheMissCause ? { cacheMissCause } : {}),
  };
}

test("timeline rows retain and render the likely cause for a cache miss", () => {
  const rounds = [
    round("request-1", 1_000, 0),
    round("request-2", 1_000, 0, "model_changed"),
  ];
  const timeline = cacheTimeline(rounds);
  assert.equal(timeline.rows[1]?.missCause, "model_changed");
  const markup = renderToStaticMarkup(createElement(PromptCacheTimelineSection, { rounds }));
  assert.match(markup, /Likely cause: model or provider changed/);
});

test("cost rows show the same persisted cause, physical request and originating child", () => {
  const markup = renderToStaticMarkup(createElement(TaskCostCacheMisses, { truncated: true, misses: [{
    requestId: "physical-final", sessionId: "child-session", depth: 1, agentType: "general-purpose",
    providerId: "provider", modelId: "model", recordedAt: 10000, cause: "system_or_tools_changed",
  }] }));
  assert.match(markup, /Likely cause: system instructions or tools changed/);
  assert.match(markup, /physical-final/);
  assert.match(markup, /general-purpose.*child-session/);
  assert.match(markup, /latest 200 recorded cache misses/);
});
