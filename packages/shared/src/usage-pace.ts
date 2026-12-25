// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Usage burn-rate pace calculator and local usage history retention helpers (WS-2E).
 * Pure: no I/O, no DOM, no hidden timers.
 */
import { z } from "zod";
import type { ProviderRateLimitWindow } from "./provider-rate-limits.js";
import type { AppUsageHeatmapCell, AppUsageSnapshot } from "./usage-stats.js";

export type UsageBurnRateStatus = "on-pace" | "ahead" | "over-pace";

export interface UsageBurnRatePace {
  status: UsageBurnRateStatus;
  /** Percentage of the quota window that has elapsed (0..100). */
  elapsedPercent: number;
  /** Percentage of the quota window already consumed (0..100). */
  consumedPercent: number;
  /** Consumed % divided by elapsed %; null if elapsed % is 0. */
  paceRatio: number | null;
  /** Projected epoch ms when consumption hits 100% at the current average burn rate, or null. */
  projectedExhaustionAtMs: number | null;
  /** True when the projected exhaustion occurs before the window resets. */
  willExhaustBeforeReset: boolean;
  /** True when consumedPercent >= 100. */
  exhausted: boolean;
  /** Short English display label. */
  label: string;
}

export interface CalculateUsageBurnRateInput {
  consumedPercent: number;
  windowDurationSeconds: number;
  resetsAtMs: number;
  nowMs?: number;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const AHEAD_RATIO_THRESHOLD = 1.05;
const OVER_PACE_RATIO_THRESHOLD = 1.25;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * Compares elapsed window % against consumed quota % to determine burn-rate pace and projected
 * exhaustion timestamp.
 */
export function calculateUsageBurnRatePace(input: CalculateUsageBurnRateInput): UsageBurnRatePace {
  const nowMs = input.nowMs ?? Date.now();
  const consumedPercent = round1(clamp(Number.isFinite(input.consumedPercent) ? input.consumedPercent : 0, 0, 100));
  const windowMs = Math.max(0, input.windowDurationSeconds * 1000);
  const windowStartMs = input.resetsAtMs - windowMs;
  const elapsedMs = windowMs > 0 ? clamp(nowMs - windowStartMs, 0, windowMs) : windowMs;
  const elapsedPercent = round1(windowMs > 0 ? (elapsedMs / windowMs) * 100 : 100);
  const exhausted = consumedPercent >= 100;

  if (exhausted) {
    return {
      status: "over-pace",
      elapsedPercent,
      consumedPercent,
      paceRatio: elapsedPercent > 0 ? round1(consumedPercent / elapsedPercent) : null,
      projectedExhaustionAtMs: nowMs,
      willExhaustBeforeReset: nowMs <= input.resetsAtMs,
      exhausted: true,
      label: "Over pace",
    };
  }

  if (consumedPercent <= 0) {
    return {
      status: "on-pace",
      elapsedPercent,
      consumedPercent,
      paceRatio: elapsedPercent > 0 ? 0 : null,
      projectedExhaustionAtMs: null,
      willExhaustBeforeReset: false,
      exhausted: false,
      label: "On pace",
    };
  }

  if (elapsedMs <= 0) {
    const status: UsageBurnRateStatus = consumedPercent >= 20 ? "over-pace" : "ahead";
    return {
      status,
      elapsedPercent: 0,
      consumedPercent,
      paceRatio: null,
      projectedExhaustionAtMs: null,
      willExhaustBeforeReset: true,
      exhausted: false,
      label: status === "over-pace" ? "Over pace" : "Ahead",
    };
  }

  const paceRatioRaw = consumedPercent / elapsedPercent;
  const paceRatio = Math.round(paceRatioRaw * 100) / 100;
  const burnPerMs = consumedPercent / elapsedMs;
  const remainingPercent = 100 - consumedPercent;
  const projectedExhaustionAtMs = Math.round(nowMs + remainingPercent / burnPerMs);
  const willExhaustBeforeReset = projectedExhaustionAtMs < input.resetsAtMs;

  let status: UsageBurnRateStatus;
  let label: string;
  if (paceRatioRaw >= OVER_PACE_RATIO_THRESHOLD) {
    status = "over-pace";
    label = "Over pace";
  } else if (paceRatioRaw > AHEAD_RATIO_THRESHOLD) {
    status = "ahead";
    label = "Ahead";
  } else {
    status = "on-pace";
    label = "On pace";
  }

  return {
    status,
    elapsedPercent,
    consumedPercent,
    paceRatio,
    projectedExhaustionAtMs,
    willExhaustBeforeReset,
    exhausted: false,
    label,
  };
}

/** Calculates burn-rate pace for a provider rate-limit window when duration and reset time are known. */
export function calculateWindowBurnRatePace(
  window: Pick<
    ProviderRateLimitWindow,
    | "limit"
    | "remaining"
    | "remainingFraction"
    | "resetAt"
    | "policyWindowSeconds"
    | "effectiveWindowSeconds"
  >,
  nowMs = Date.now(),
): UsageBurnRatePace | null {
  const windowDurationSeconds = window.policyWindowSeconds ?? window.effectiveWindowSeconds;
  if (!windowDurationSeconds || windowDurationSeconds <= 0 || !window.resetAt) {
    return null;
  }
  const resetsAtMs = Date.parse(window.resetAt);
  if (!Number.isFinite(resetsAtMs)) return null;
  let consumedPercent: number | null = null;
  if (window.remainingFraction !== undefined) {
    consumedPercent = (1 - window.remainingFraction) * 100;
  } else if (window.limit !== undefined && window.limit > 0 && window.remaining !== undefined) {
    consumedPercent = ((window.limit - window.remaining) / window.limit) * 100;
  }
  if (consumedPercent === null) return null;
  return calculateUsageBurnRatePace({
    consumedPercent,
    windowDurationSeconds,
    resetsAtMs,
    nowMs,
  });
}

/** Human-readable relative projection text for UI tooltips/badges (e.g. "in 2h 15m" or "after reset"). */
export function formatProjectedExhaustion(
  pace: UsageBurnRatePace,
  nowMs = Date.now(),
): string {
  if (pace.exhausted) return "Limit reached";
  if (pace.projectedExhaustionAtMs === null) return "No burn yet";
  if (!pace.willExhaustBeforeReset) return "Under limit through reset";
  const remainingMs = Math.max(0, pace.projectedExhaustionAtMs - nowMs);
  const totalMinutes = Math.max(1, Math.round(remainingMs / 60_000));
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return `Exhausts in ~${days}d ${hours}h`;
  if (hours > 0) return `Exhausts in ~${hours}h ${minutes}m`;
  return `Exhausts in ~${minutes}m`;
}

// ── Usage history retention ───────────────────────────────────────────────────

export const USAGE_RETENTION_DAYS_OPTIONS = [30, 90, 180, 365, "unlimited"] as const;
export type UsageRetentionDays = (typeof USAGE_RETENTION_DAYS_OPTIONS)[number];
export const DEFAULT_USAGE_RETENTION_DAYS: UsageRetentionDays = "unlimited";

export const usageRetentionDaysSchema = z.union([
  z.literal(30),
  z.literal(90),
  z.literal(180),
  z.literal(365),
  z.literal("unlimited"),
]);

export function usageRetentionLabel(retention: UsageRetentionDays): string {
  return retention === "unlimited" ? "Unlimited" : `${retention} days`;
}

/** Cutoff epoch timestamp (ms) before which records are pruned, or null when unlimited. */
export function usageRetentionCutoffMs(
  retention: UsageRetentionDays,
  nowMs = Date.now(),
): number | null {
  if (retention === "unlimited") return null;
  return nowMs - retention * MS_PER_DAY;
}

/** Prunes timestamped usage records older than the configured retention window. */
export function pruneUsageRecordsByRetention<T extends { timestamp: number }>(
  records: readonly T[],
  retention: UsageRetentionDays,
  nowMs = Date.now(),
): T[] {
  const cutoff = usageRetentionCutoffMs(retention, nowMs);
  if (cutoff === null) return [...records];
  return records.filter((record) => record.timestamp >= cutoff);
}

/** Prunes YYYY-MM-DD daily usage rows older than the configured retention window. */
export function pruneUsageDailyEntries<T extends { date: string }>(
  entries: readonly T[],
  retention: UsageRetentionDays,
  nowMs = Date.now(),
): T[] {
  const cutoff = usageRetentionCutoffMs(retention, nowMs);
  if (cutoff === null) return [...entries];
  const cutoffDate = new Date(cutoff);
  const cutoffDayStart = Date.UTC(
    cutoffDate.getUTCFullYear(),
    cutoffDate.getUTCMonth(),
    cutoffDate.getUTCDate(),
  );
  return entries.filter((entry) => {
    const parsed = Date.parse(`${entry.date}T00:00:00.000Z`);
    return Number.isFinite(parsed) && parsed >= cutoffDayStart;
  });
}

/**
 * Applies the selected usage retention window (`30 | 90 | 180 | 365 | "unlimited"`) to an
 * `AppUsageSnapshot`, pruning daily model usage, heatmap cells, top tasks, attribution rows,
 * and recalculating model/summary totals when daily rows are pruned.
 */
export function pruneAppUsageSnapshotByRetention(
  snapshot: AppUsageSnapshot,
  retention: UsageRetentionDays | undefined,
  nowMs = Date.now(),
): AppUsageSnapshot {
  const effectiveRetention = retention ?? DEFAULT_USAGE_RETENTION_DAYS;
  if (effectiveRetention === "unlimited") {
    return snapshot;
  }

  const dailyModelUsage = pruneUsageDailyEntries(snapshot.dailyModelUsage, effectiveRetention, nowMs);
  const retainedCellDates = new Set(
    pruneUsageDailyEntries(
      snapshot.heatmap.weeks.flatMap((week) =>
        week.days.filter((cell): cell is AppUsageHeatmapCell => cell !== null),
      ),
      effectiveRetention,
      nowMs,
    ).map((cell) => cell.date),
  );

  let maxHeatmapTokens = 0;
  let earliestHeatmapDate: string | null = null;
  const heatmapWeeks = snapshot.heatmap.weeks.map((week) => ({
    ...week,
    days: week.days.map((cell) => {
      if (!cell) return null;
      if (!retainedCellDates.has(cell.date)) {
        return {
          ...cell,
          level: 0 as const,
          totalTokens: 0,
          turnCount: 0,
          toolCallCount: 0,
        };
      }
      if (cell.totalTokens > maxHeatmapTokens) {
        maxHeatmapTokens = cell.totalTokens;
      }
      if (earliestHeatmapDate === null || cell.date < earliestHeatmapDate) {
        earliestHeatmapDate = cell.date;
      }
      return cell;
    }),
  }));

  const topTasks = snapshot.topTasks
    ? pruneUsageRecordsByRetention(
        snapshot.topTasks.map((task) => ({ task, timestamp: task.lastActiveAt })),
        effectiveRetention,
        nowMs,
      ).map((entry) => entry.task)
    : undefined;

  const pruneAttributionRows = <T extends { lastRunAt: number | null }>(rows: readonly T[]): T[] =>
    rows.filter(
      (row) =>
        row.lastRunAt === null ||
        pruneUsageRecordsByRetention([{ timestamp: row.lastRunAt }], effectiveRetention, nowMs)
          .length > 0,
    );

  const attribution = snapshot.attribution
    ? {
        ...snapshot.attribution,
        skills: pruneAttributionRows(snapshot.attribution.skills),
        subagents: pruneAttributionRows(snapshot.attribution.subagents),
        plugins: pruneAttributionRows(snapshot.attribution.plugins),
        mcpServers: pruneAttributionRows(snapshot.attribution.mcpServers),
        loops: pruneAttributionRows(snapshot.attribution.loops),
      }
    : undefined;

  let models = snapshot.models;
  let summary = snapshot.summary;

  if (dailyModelUsage.length < snapshot.dailyModelUsage.length) {
    const retainedByModelKey = new Map<string, number>();
    let peakDayTokens = 0;
    let activeDays = 0;
    for (const day of dailyModelUsage) {
      let dayTotal = 0;
      for (const item of day.models) {
        dayTotal += item.totalTokens;
        const key = `${item.providerId ?? ""}\u0000${item.modelId ?? ""}`;
        retainedByModelKey.set(key, (retainedByModelKey.get(key) ?? 0) + item.totalTokens);
      }
      if (dayTotal > 0) activeDays += 1;
      if (dayTotal > peakDayTokens) peakDayTokens = dayTotal;
    }

    const scaledModels = snapshot.models
      .map((row) => {
        const exactKey = `${row.providerId ?? ""}\u0000${row.modelId ?? ""}`;
        const fallbackKey = `\u0000${row.modelId ?? ""}`;
        const retainedTokens =
          retainedByModelKey.get(exactKey) ??
          (row.providerId ? undefined : retainedByModelKey.get(fallbackKey)) ??
          0;
        if (retainedTokens <= 0) return null;
        const ratio = row.totalTokens > 0 ? Math.min(1, retainedTokens / row.totalTokens) : 1;
        return {
          ...row,
          totalTokens: retainedTokens,
          inputTokens: Math.round(row.inputTokens * ratio),
          outputTokens: Math.round(row.outputTokens * ratio),
          ...(row.cacheReadTokens !== undefined
            ? { cacheReadTokens: Math.round(row.cacheReadTokens * ratio) }
            : {}),
          ...(row.cacheCreationTokens !== undefined
            ? { cacheCreationTokens: Math.round(row.cacheCreationTokens * ratio) }
            : {}),
          ...(row.costUsd != null ? { costUsd: row.costUsd * ratio } : {}),
          ...(row.unpricedTokens !== undefined
            ? { unpricedTokens: Math.round(row.unpricedTokens * ratio) }
            : {}),
        };
      })
      .filter((row): row is NonNullable<typeof row> => row !== null)
      .sort((a, b) => b.totalTokens - a.totalTokens);

    const totalTokens = scaledModels.reduce((sum, row) => sum + row.totalTokens, 0);
    models = scaledModels.map((row) => ({
      ...row,
      share: totalTokens > 0 ? row.totalTokens / totalTokens : 0,
    }));
    const inputTokens = models.reduce((sum, row) => sum + row.inputTokens, 0);
    const outputTokens = models.reduce((sum, row) => sum + row.outputTokens, 0);
    const pricedRows = models.filter((row) => row.costUsd != null);
    summary = {
      ...snapshot.summary,
      totalTokens,
      inputTokens,
      outputTokens,
      activeDays,
      peakDayTokens,
      favoriteModel: models[0]
        ? {
            modelId: models[0].modelId,
            totalTokens: models[0].totalTokens,
            share: models[0].share,
          }
        : null,
      ...(snapshot.summary.costUsd !== undefined
        ? {
            costUsd:
              pricedRows.length > 0
                ? pricedRows.reduce((sum, row) => sum + (row.costUsd ?? 0), 0)
                : null,
          }
        : {}),
    };
  }

  return {
    ...snapshot,
    summary,
    dailyModelUsage,
    models,
    heatmap: {
      ...snapshot.heatmap,
      startDate: earliestHeatmapDate ?? snapshot.heatmap.startDate,
      maxTokens: maxHeatmapTokens,
      weeks: heatmapWeeks,
    },
    ...(topTasks !== undefined ? { topTasks } : {}),
    ...(attribution !== undefined ? { attribution } : {}),
  };
}
