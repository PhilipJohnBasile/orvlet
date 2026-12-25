// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test packages/services/test/usageStatsRetention.parity4d.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import type { AppUsageSnapshot } from "@orvlet/shared";
import type { UsageRetentionDays } from "@orvlet/shared/usage-pace";
import { createUsageStatsService } from "../src/usage-stats/usageStatsService.js";

test("createUsageStatsService honors settings.usageRetentionDays when returning usage snapshots", async () => {
  const now = Date.UTC(2026, 10, 20, 12, 0, 0);
  const day = 24 * 60 * 60 * 1000;
  let configuredRetention: UsageRetentionDays = 30;

  const baseSnapshot: AppUsageSnapshot = {
    range: "30d",
    generatedAt: now,
    timeZone: "UTC",
    source: "agent-db",
    summary: {
      totalTokens: 3000,
      inputTokens: 2000,
      outputTokens: 1000,
      reasoningTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      cacheHitRate: 0,
      totalSessions: 3,
      totalTurns: 6,
      toolCallCount: 4,
      toolErrorRate: 0,
      modelErrorRate: 0,
      avgTimeToFirstTokenMs: 100,
      avgTurnDurationMs: 250,
      activeDays: 3,
      currentStreakDays: 1,
      longestSessionMs: 5000,
      longestStreakDays: 2,
      peakDayTokens: 1500,
      favoriteModel: { modelId: "model-recent", totalTokens: 1500, share: 0.5 },
      costUsd: 3.0,
      unpricedTokens: 0,
    },
    heatmap: {
      startDate: "2026-07-01",
      endDate: "2026-11-19",
      maxTokens: 1500,
      weeks: [
        {
          weekIndex: 0,
          days: [
            { date: "2026-07-01", level: 2, totalTokens: 600, turnCount: 2, toolCallCount: 1 },
            { date: "2026-10-05", level: 3, totalTokens: 900, turnCount: 2, toolCallCount: 1 },
            { date: "2026-11-19", level: 4, totalTokens: 1500, turnCount: 2, toolCallCount: 2 },
          ],
        },
      ],
    },
    dailyModelUsage: [
      { date: "2026-07-01", models: [{ modelId: "model-old", providerId: "p1", totalTokens: 600 }] },
      { date: "2026-10-05", models: [{ modelId: "model-mid", providerId: "p1", totalTokens: 900 }] },
      { date: "2026-11-19", models: [{ modelId: "model-recent", providerId: "p1", totalTokens: 1500 }] },
    ],
    models: [
      {
        modelId: "model-recent",
        providerId: "p1",
        totalTokens: 1500,
        inputTokens: 1000,
        outputTokens: 500,
        requestCount: 2,
        share: 0.5,
        costUsd: 1.5,
      },
      {
        modelId: "model-mid",
        providerId: "p1",
        totalTokens: 900,
        inputTokens: 600,
        outputTokens: 300,
        requestCount: 2,
        share: 0.3,
        costUsd: 0.9,
      },
      {
        modelId: "model-old",
        providerId: "p1",
        totalTokens: 600,
        inputTokens: 400,
        outputTokens: 200,
        requestCount: 2,
        share: 0.2,
        costUsd: 0.6,
      },
    ],
    tools: [],
    topTasks: [
      {
        sessionId: "s-old",
        title: "Old",
        directory: "/repo",
        totalTokens: 600,
        requestCount: 2,
        costUsd: 0.6,
        unpricedTokens: 0,
        lastActiveAt: now - 140 * day,
      },
      {
        sessionId: "s-mid",
        title: "Mid",
        directory: "/repo",
        totalTokens: 900,
        requestCount: 2,
        costUsd: 0.9,
        unpricedTokens: 0,
        lastActiveAt: now - 45 * day,
      },
      {
        sessionId: "s-recent",
        title: "Recent",
        directory: "/repo",
        totalTokens: 1500,
        requestCount: 2,
        costUsd: 1.5,
        unpricedTokens: 0,
        lastActiveAt: now - 1 * day,
      },
    ],
  };

  const service = createUsageStatsService({
    orvletAgentService: {
      getAppUsageStats: async () => baseSnapshot,
    },
    settingService: {
      get: async () => ({ usageRetentionDays: configuredRetention }) as never,
    },
    now: () => now,
  });

  const snap30 = await service.getAppUsageSnapshot({ range: "30d" });
  assert.deepEqual(snap30.dailyModelUsage.map((d) => d.date), ["2026-11-19"]);
  assert.deepEqual(snap30.models.map((m) => m.modelId), ["model-recent"]);
  assert.equal(snap30.summary.totalTokens, 1500);
  assert.deepEqual(snap30.topTasks?.map((t) => t.sessionId), ["s-recent"]);

  configuredRetention = 90;
  const snap90 = await service.getAppUsageSnapshot({ range: "30d" });
  assert.deepEqual(snap90.dailyModelUsage.map((d) => d.date), ["2026-10-05", "2026-11-19"]);
  assert.deepEqual(snap90.models.map((m) => m.modelId), ["model-recent", "model-mid"]);
  assert.equal(snap90.summary.totalTokens, 2400);
  assert.deepEqual(snap90.topTasks?.map((t) => t.sessionId), ["s-mid", "s-recent"]);

  configuredRetention = "unlimited";
  const snapUnlimited = await service.getAppUsageSnapshot({ range: "30d" });
  assert.equal(snapUnlimited.dailyModelUsage.length, 3);
  assert.equal(snapUnlimited.summary.totalTokens, 3000);
  assert.equal(snapUnlimited.topTasks?.length, 3);
});
