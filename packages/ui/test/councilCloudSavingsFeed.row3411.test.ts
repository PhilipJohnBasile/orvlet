// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row #3411: Local Cloud-Savings Meter live usage feed adapter (strict local-only filtering & non-double-counting).
import assert from "node:assert/strict";
import test from "node:test";
import type { AppUsageSnapshot, OrvletTaskTokenUsageResult } from "@orvlet/shared";
import {
  DEFAULT_CLOUD_REFERENCE_RATE_CARDS,
  aggregateCloudSavingsMeter,
} from "@orvlet/shared/workbench/zero-egress-and-savings";
import {
  buildLocalCloudSavingsSamples,
  isLocalUsageEntry,
  resolveLocalProviderIds,
} from "../src/workbench-council/useCouncilCloudSavingsFeed.ts";

test("row 3411: resolveLocalProviderIds and isLocalUsageEntry strictly count on-device / loopback models and exclude cloud APIs & PCC", () => {
  const localIds = resolveLocalProviderIds([
    { id: "custom-vllm", api: { baseUrl: "http://127.0.0.1:8000/v1" } },
    { id: "custom-ipv6", api: { baseUrl: "http://[::1]:11434/v1" } },
    { id: "openai", api: { baseUrl: "https://api.openai.com/v1" } },
    { id: "anthropic", api: { baseUrl: "https://api.anthropic.com" } },
  ]);

  assert.equal(isLocalUsageEntry("orvlet-engine", "nonian-1.0", localIds), true);
  assert.equal(isLocalUsageEntry("ollama", "qwen4-35b-a3b", localIds), true);
  assert.equal(isLocalUsageEntry("custom-vllm", "local-coder", localIds), true);
  assert.equal(isLocalUsageEntry("custom-ipv6", "local-coder", localIds), true);
  assert.equal(isLocalUsageEntry("apple-foundation-models", "apple-foundation-model", localIds), true);

  // Strictly excluded: Apple Private Cloud Compute and cloud providers.
  assert.equal(isLocalUsageEntry("apple-foundation-models", "apple-private-cloud-compute", localIds), false);
  assert.equal(isLocalUsageEntry("openai", "gpt-5", localIds), false);
  assert.equal(isLocalUsageEntry("anthropic", "claude-opus-4", localIds), false);
  assert.equal(isLocalUsageEntry(null, "unknown", localIds), false);
});

test("row 3411: buildLocalCloudSavingsSamples avoids double-counting active session tokens and computes exact USD avoided", () => {
  const localIds = resolveLocalProviderIds([]);
  const appUsageSnapshot = {
    range: "all",
    generatedAt: 1000,
    timeZone: "UTC",
    source: "agent-db",
    summary: {} as AppUsageSnapshot["summary"],
    heatmap: { startDate: null, endDate: null, maxTokens: 0, weeks: [] },
    dailyModelUsage: [],
    tools: [],
    models: [
      // Cumulative local usage: 1_500_000 input (500_000 cacheRead => 1_000_000 uncached), 200_000 output.
      {
        providerId: "orvlet-engine",
        modelId: "nonian-1.0",
        inputTokens: 1_500_000,
        cacheReadTokens: 500_000,
        outputTokens: 200_000,
        totalTokens: 1_700_000,
        requestCount: 10,
        share: 0.7,
      },
      // Cloud usage must be ignored completely.
      {
        providerId: "openai",
        modelId: "gpt-5",
        inputTokens: 9_000_000,
        cacheReadTokens: 0,
        outputTokens: 1_000_000,
        totalTokens: 10_000_000,
        requestCount: 5,
        share: 0.3,
      },
    ],
  } as AppUsageSnapshot;

  const activeTaskUsage = {
    sessionId: "sess-1",
    totalTokens: 600_000,
    inputTokens: 500_000,
    outputTokens: 100_000,
    reasoningTokens: 0,
    cacheCreationTokens: 0,
    cacheReadTokens: 200_000,
    modelRequestCount: 3,
    modelErrorCount: 0,
    inputBaselineBySource: {},
    models: [
      {
        providerId: "orvlet-engine",
        modelId: "nonian-1.0",
        requestCount: 3,
        inputTokens: 500_000,
        cacheReadTokens: 200_000,
        outputTokens: 100_000,
        costUsd: 0,
        unpricedTokens: 0,
      },
    ],
  } as OrvletTaskTokenUsageResult;

  const samples = buildLocalCloudSavingsSamples({
    appUsageSnapshot,
    activeSessionId: "sess-1",
    activeTaskUsage,
    localProviderIds: localIds,
  });

  const flagship = DEFAULT_CLOUD_REFERENCE_RATE_CARDS[0]!; // $15/1M uncached, $1.5/1M cached, $75/1M output
  const report = aggregateCloudSavingsMeter(samples, flagship, "sess-1");

  // Active session: 300k uncached ($4.50) + 200k cached ($0.30) + 100k output ($7.50) = $12.30.
  assert.equal(report.sessionTotals.uncachedInputTokens, 300_000);
  assert.equal(report.sessionTotals.cachedInputTokens, 200_000);
  assert.equal(report.sessionTotals.outputTokens, 100_000);
  assert.equal(report.sessionTotals.totalUsdSaved, 12.3);

  // Cumulative (non-double-counted): 1M uncached ($15) + 500k cached ($0.75) + 200k output ($15) = $30.75.
  assert.equal(report.cumulativeTotals.uncachedInputTokens, 1_000_000);
  assert.equal(report.cumulativeTotals.cachedInputTokens, 500_000);
  assert.equal(report.cumulativeTotals.outputTokens, 200_000);
  assert.equal(report.cumulativeTotals.totalUsdSaved, 30.75);
});
