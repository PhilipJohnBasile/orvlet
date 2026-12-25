// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/appUsageActivitySection.test.ts
// Settings → Usage "Tool activity" and "Top tasks" (specs/model-cost-and-budgets.md): rendered from
// the snapshot's tool rows and top tasks; hidden for hosts that report neither.
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { AppUsageSnapshot } from "@orvlet/shared";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { AppUsageActivitySection } from "../src/settings/usage-stats/AppUsageActivitySection.js";

function snapshot(overrides: Partial<AppUsageSnapshot> = {}): AppUsageSnapshot {
  return {
    range: "7d",
    generatedAt: 1,
    timeZone: "UTC",
    source: "agent-db",
    summary: {
      totalTokens: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheCreationTokens: 0,
      cacheReadTokens: 0, cacheHitRate: 0, totalSessions: 0, totalTurns: 0, toolCallCount: 5,
      toolErrorRate: 0, modelErrorRate: 0, avgTimeToFirstTokenMs: null, avgTurnDurationMs: null,
      activeDays: 0, currentStreakDays: 0, longestSessionMs: 0, longestStreakDays: 0, peakDayTokens: 0,
      favoriteModel: null,
    },
    heatmap: { startDate: null, endDate: null, maxTokens: 0, weeks: [] },
    dailyModelUsage: [],
    models: [],
    tools: [],
    ...overrides,
  };
}

function render(value: AppUsageSnapshot): string {
  return renderToStaticMarkup(createElement(OrvletIntlProvider, null, createElement(AppUsageActivitySection, { snapshot: value })));
}

test("tool activity lists calls, errors and average duration", () => {
  const html = render(snapshot({
    tools: [
      { toolName: "Read", callCount: 4, errorCount: 0, errorRate: 0, avgDurationMs: 12 },
      { toolName: "Bash", callCount: 1, errorCount: 1, errorRate: 1, avgDurationMs: 2500 },
    ],
  }));
  assert.match(html, /Tool activity/);
  assert.match(html, /data-usage-tool="Read"/);
  assert.match(html, /no errors/);
  assert.match(html, /12 ms/);
  assert.match(html, /1 \(100%\)/);
  assert.match(html, /2\.5 s/);
  assert.doesNotMatch(html, /Top tasks/);
});

test("top tasks show title, folder, tokens, requests and cost", () => {
  const html = render(snapshot({
    topTasks: [
      { sessionId: "s1", title: "Refactor parser", directory: "/Users/someone/app", totalTokens: 12_345, requestCount: 3, costUsd: 0.01, unpricedTokens: 5, lastActiveAt: 1 },
      { sessionId: "s2", title: " ", directory: "/Users/someone/site", totalTokens: 10, requestCount: 1, costUsd: null, unpricedTokens: 10, lastActiveAt: 1 },
    ],
  }));
  assert.match(html, /Top tasks/);
  assert.match(html, /Refactor parser/);
  assert.match(html, />app</);
  assert.match(html, /3 requests/);
  assert.match(html, /1 request</);
  assert.match(html, /Untitled task/);
  assert.match(html, /≥ \$0\.01/);
  assert.match(html, /—/);
});

test("nothing is shown without tool rows or top tasks", () => {
  assert.equal(render(snapshot()), "");
});

test("the cross-session token history chart has one point per day and one line per model", async () => {
  const { buildAppUsageDailyModelChartViewModel } = await import(
    "../src/settings/usage-stats/AppUsageDailyModelTrendChart.js"
  );
  const intl = { formatMessage: ({ id }: { id: string }) => id } as never;
  const view = buildAppUsageDailyModelChartViewModel({
    intl,
    locale: "en-US",
    snapshot: snapshot({
      models: [
        { modelId: "alpha", totalTokens: 110, inputTokens: 110, outputTokens: 0, requestCount: 2, share: 0.73 },
        { modelId: "beta", totalTokens: 40, inputTokens: 40, outputTokens: 0, requestCount: 1, share: 0.27 },
      ],
      dailyModelUsage: [
        { date: "2026-09-18", models: [{ modelId: "alpha", totalTokens: 100 }, { modelId: "beta", totalTokens: 40 }] },
        { date: "2026-09-19", models: [] },
        { date: "2026-09-20", models: [{ modelId: "alpha", totalTokens: 10 }] },
      ],
    }),
  });
  assert.deepEqual(view.modelKeys.map((model) => model.modelId), ["alpha", "beta"]);
  assert.deepEqual(
    view.chartData.map((row) => [row.total, row.model0, row.model1]),
    [
      [140, 100, 40],
      [0, 0, 0],
      [10, 10, 0],
    ],
  );
  assert.equal(view.maxTokens, 100);
});
