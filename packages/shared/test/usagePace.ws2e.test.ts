// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test packages/shared/test/usagePace.ws2e.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  USAGE_RETENTION_DAYS_OPTIONS,
  calculateUsageBurnRatePace,
  calculateWindowBurnRatePace,
  formatProjectedExhaustion,
  pruneAppUsageSnapshotByRetention,
  pruneUsageDailyEntries,
  pruneUsageRecordsByRetention,
  usageRetentionDaysSchema,
} from "@orvlet/shared/usage-pace";
import type { AppUsageSnapshot } from "../src/usage-stats.js";

test("burn-rate pace classifies on-pace, ahead, over-pace, and exhausted windows with projected exhaustion time", () => {
  const windowDurationSeconds = 5 * 3600; // 5-hour window
  const windowStart = Date.UTC(2026, 10, 20, 10, 0, 0);
  const resetsAtMs = windowStart + windowDurationSeconds * 1000;
  const halfway = windowStart + (windowDurationSeconds * 1000) / 2; // 50% elapsed

  const onPace = calculateUsageBurnRatePace({
    consumedPercent: 42,
    windowDurationSeconds,
    resetsAtMs,
    nowMs: halfway,
  });
  assert.equal(onPace.status, "on-pace");
  assert.equal(onPace.elapsedPercent, 50);
  assert.equal(onPace.consumedPercent, 42);
  assert.equal(onPace.willExhaustBeforeReset, false);
  assert.equal(formatProjectedExhaustion(onPace, halfway), "Under limit through reset");

  const ahead = calculateUsageBurnRatePace({
    consumedPercent: 58,
    windowDurationSeconds,
    resetsAtMs,
    nowMs: halfway,
  });
  assert.equal(ahead.status, "ahead");
  assert.equal(ahead.willExhaustBeforeReset, true);
  assert.ok(ahead.projectedExhaustionAtMs !== null && ahead.projectedExhaustionAtMs < resetsAtMs);
  assert.match(formatProjectedExhaustion(ahead, halfway), /Exhausts in ~/u);

  const overPace = calculateUsageBurnRatePace({
    consumedPercent: 80,
    windowDurationSeconds,
    resetsAtMs,
    nowMs: halfway,
  });
  assert.equal(overPace.status, "over-pace");
  assert.equal(overPace.willExhaustBeforeReset, true);
  assert.ok(overPace.paceRatio !== null && overPace.paceRatio >= 1.5);

  const exhausted = calculateUsageBurnRatePace({
    consumedPercent: 100,
    windowDurationSeconds,
    resetsAtMs,
    nowMs: halfway,
  });
  assert.equal(exhausted.status, "over-pace");
  assert.equal(exhausted.exhausted, true);
  assert.equal(formatProjectedExhaustion(exhausted, halfway), "Limit reached");

  const fromProviderWindow = calculateWindowBurnRatePace(
    {
      limit: 100,
      remaining: 25,
      policyWindowSeconds: windowDurationSeconds,
      resetAt: new Date(resetsAtMs).toISOString(),
    },
    halfway,
  );
  assert.equal(fromProviderWindow?.status, "over-pace");
});

test("usage history retention validates options and prunes records and daily entries cleanly", () => {
  assert.deepEqual([...USAGE_RETENTION_DAYS_OPTIONS], [30, 90, 180, 365, "unlimited"]);
  assert.equal(usageRetentionDaysSchema.safeParse(90).success, true);
  assert.equal(usageRetentionDaysSchema.safeParse("unlimited").success, true);
  assert.equal(usageRetentionDaysSchema.safeParse(14).success, false);

  const now = Date.UTC(2026, 10, 20, 12, 0, 0);
  const day = 24 * 60 * 60 * 1000;
  const records = [
    { id: "old", timestamp: now - 100 * day },
    { id: "mid", timestamp: now - 45 * day },
    { id: "recent", timestamp: now - 5 * day },
  ];

  assert.deepEqual(
    pruneUsageRecordsByRetention(records, 30, now).map((r) => r.id),
    ["recent"],
  );
  assert.deepEqual(
    pruneUsageRecordsByRetention(records, 90, now).map((r) => r.id),
    ["mid", "recent"],
  );
  assert.deepEqual(
    pruneUsageRecordsByRetention(records, "unlimited", now).map((r) => r.id),
    ["old", "mid", "recent"],
  );

  const daily = [
    { date: "2026-08-01", totalTokens: 10 },
    { date: "2026-10-15", totalTokens: 20 },
    { date: "2026-11-18", totalTokens: 30 },
  ];
  assert.deepEqual(
    pruneUsageDailyEntries(daily, 30, now).map((d) => d.date),
    ["2026-11-18"],
  );
  assert.deepEqual(
    pruneUsageDailyEntries(daily, 90, now).map((d) => d.date),
    ["2026-10-15", "2026-11-18"],
  );

  const snapshot: AppUsageSnapshot = {
    range: "all",
    generatedAt: now,
    timeZone: "UTC",
    source: "agent-db",
    summary: {
      totalTokens: 1500,
      inputTokens: 1000,
      outputTokens: 500,
      reasoningTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      cacheHitRate: 0,
      totalSessions: 2,
      totalTurns: 4,
      toolCallCount: 2,
      toolErrorRate: 0,
      modelErrorRate: 0,
      avgTimeToFirstTokenMs: 120,
      avgTurnDurationMs: 400,
      activeDays: 2,
      currentStreakDays: 1,
      longestSessionMs: 1000,
      longestStreakDays: 1,
      peakDayTokens: 1000,
      favoriteModel: { modelId: "qwen3:8b", totalTokens: 1000, share: 2 / 3 },
      costUsd: 1.5,
      unpricedTokens: 0,
    },
    heatmap: {
      startDate: "2026-08-01",
      endDate: "2026-11-18",
      maxTokens: 1000,
      weeks: [
        {
          weekIndex: 0,
          days: [
            { date: "2026-08-01", level: 2, totalTokens: 500, turnCount: 2, toolCallCount: 1 },
            { date: "2026-11-18", level: 4, totalTokens: 1000, turnCount: 2, toolCallCount: 1 },
          ],
        },
      ],
    },
    dailyModelUsage: [
      { date: "2026-08-01", models: [{ modelId: "old-model", providerId: "local", totalTokens: 500 }] },
      { date: "2026-11-18", models: [{ modelId: "qwen3:8b", providerId: "local", totalTokens: 1000 }] },
    ],
    models: [
      {
        modelId: "qwen3:8b",
        providerId: "local",
        totalTokens: 1000,
        inputTokens: 700,
        outputTokens: 300,
        requestCount: 2,
        share: 2 / 3,
        costUsd: 1.0,
      },
      {
        modelId: "old-model",
        providerId: "local",
        totalTokens: 500,
        inputTokens: 300,
        outputTokens: 200,
        requestCount: 2,
        share: 1 / 3,
        costUsd: 0.5,
      },
    ],
    tools: [],
    topTasks: [
      {
        sessionId: "old-task",
        title: "Old Task",
        directory: "/work",
        totalTokens: 500,
        requestCount: 2,
        costUsd: 0.5,
        unpricedTokens: 0,
        lastActiveAt: now - 100 * day,
      },
      {
        sessionId: "recent-task",
        title: "Recent Task",
        directory: "/work",
        totalTokens: 1000,
        requestCount: 2,
        costUsd: 1.0,
        unpricedTokens: 0,
        lastActiveAt: now - 2 * day,
      },
    ],
  };

  const pruned30 = pruneAppUsageSnapshotByRetention(snapshot, 30, now);
  assert.deepEqual(pruned30.dailyModelUsage.map((d) => d.date), ["2026-11-18"]);
  assert.deepEqual(pruned30.models.map((m) => m.modelId), ["qwen3:8b"]);
  assert.equal(pruned30.summary.totalTokens, 1000);
  assert.deepEqual(pruned30.topTasks?.map((t) => t.sessionId), ["recent-task"]);
  assert.equal(pruned30.heatmap.weeks[0]?.days[0]?.totalTokens, 0);
  assert.equal(pruned30.heatmap.weeks[0]?.days[1]?.totalTokens, 1000);
});
