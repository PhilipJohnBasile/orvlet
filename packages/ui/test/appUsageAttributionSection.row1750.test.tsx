// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/appUsageAttributionSection.row1750.test.tsx
// Settings > Usage "Usage by source" (specs/model-cost-and-budgets.md "Usage attribution").
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { AppUsageSnapshot } from "@orvlet/shared";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { AppUsageAttributionSection } from "../src/settings/usage-stats/AppUsageAttributionSection.js";

function snapshot(attribution: AppUsageSnapshot["attribution"]): AppUsageSnapshot {
  return {
    range: "7d", generatedAt: 1, timeZone: "UTC", source: "agent-db",
    summary: {
      totalTokens: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0,
      cacheHitRate: 0, totalSessions: 0, totalTurns: 0, toolCallCount: 0, toolErrorRate: 0, modelErrorRate: 0,
      avgTimeToFirstTokenMs: null, avgTurnDurationMs: null, activeDays: 0, currentStreakDays: 0, longestSessionMs: 0,
      longestStreakDays: 0, peakDayTokens: 0, favoriteModel: null,
    },
    heatmap: { startDate: null, endDate: null, maxTokens: 0, weeks: [] },
    dailyModelUsage: [], models: [], tools: [],
    ...(attribution ? { attribution } : {}),
  };
}
const render = (value: AppUsageSnapshot) =>
  renderToStaticMarkup(createElement(OrvletIntlProvider, null, createElement(AppUsageAttributionSection, { snapshot: value })));
const row = (name: string, runs: number, tokens: number, at: number | null) => ({ name, runs, tokens, tokensPerRun: Math.round(tokens / runs), lastRunAt: at });

test("each kind lists runs, tokens, tokens per run and last run; flagged drivers are shown", () => {
  const html = render(snapshot({
    skills: [row("plugin-x:review", 2, 4000, Date.UTC(2026, 9, 20, 8, 30))],
    subagents: [row("explorer", 2, 1000, null)],
    plugins: [row("plugin-x", 1, 1000, 1)],
    mcpServers: [row("github", 1, 3000, 1)],
    loops: [row("auto_nightly", 2, 500, 1)],
    costDrivers: [
      { kind: "max-effort", flagged: true, count: 3, tokens: 9000, detail: [] },
      { kind: "always-on-context", flagged: false, count: 1, tokens: 100, detail: [] },
      { kind: "large-tool-results", flagged: true, count: 1, tokens: 0, detail: ["WebFetch"] },
    ],
  }));
  for (const key of ["skills", "subagents", "plugins", "mcpServers", "loops"]) {
    assert.ok(html.includes(`data-usage-attribution-table="${key}"`), key);
  }
  assert.ok(html.includes("plugin-x:review"));
  assert.ok(html.includes("2 runs"));
  assert.ok(html.includes("2026-10-20 08:30"));
  assert.ok(html.includes('data-usage-cost-driver="max-effort"'));
  assert.ok(html.includes('data-usage-cost-driver="large-tool-results"'));
  assert.ok(!html.includes('data-usage-cost-driver="always-on-context"'));
  assert.ok(html.includes("WebFetch"));
});

test("hosts that send no attribution show nothing, empty kinds are omitted", () => {
  assert.equal(render(snapshot(undefined)), "");
  const html = render(snapshot({ skills: [], subagents: [], plugins: [], mcpServers: [row("github", 1, 10, 1)], loops: [], costDrivers: [] }));
  assert.ok(html.includes('data-usage-attribution-table="mcpServers"'));
  assert.ok(!html.includes('data-usage-attribution-table="skills"'));
});

// Row 2775: the workflows driver is shown with the setting to change; an unflagged one is not.
test("a flagged workflows driver says what to change; every flagged driver names its remedy", () => {
  const html = render(snapshot({
    skills: [], subagents: [], plugins: [], mcpServers: [], loops: [],
    costDrivers: [
      { kind: "workflows", flagged: true, count: 4, tokens: 250000, detail: [] },
      { kind: "max-effort", flagged: true, count: 3, tokens: 9000, detail: [] },
    ],
  }));
  assert.ok(html.includes('data-usage-cost-driver="workflows"'));
  assert.ok(html.includes("Use fewer agents in a workflow, or run it on a smaller model."));
  assert.ok(html.includes("Choose a lower level in the effort menu"));
  assert.ok(!render(snapshot({ skills: [], subagents: [], plugins: [], mcpServers: [], loops: [], costDrivers: [{ kind: "workflows", flagged: false, count: 1, tokens: 10, detail: [] }] })).includes('data-usage-cost-driver="workflows"'));
});
