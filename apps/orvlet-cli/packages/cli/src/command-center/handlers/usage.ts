// `/usage [7d|30d|all]` (specs/cli-task-commands.md): local usage analytics from the agent database,
// the same snapshot as the desktop's Settings → Usage, drawn as text. No message text is read.
import { APP_USAGE_RANGES, appUsageSnapshotSchema, type AppUsageRange, type AppUsageSnapshot } from "@orvlet/shared";
import { formatCostUsd } from "@orvlet/shared/model-cost";
import type { TuiSubmitPromptResult } from "@orvlet/tui";
import type { CommandCenterDeps } from "../types.js";
import { shortText } from "../utils.js";

const USAGE_USAGE = "Usage: /usage [7d|30d|all]";
const BAR_WIDTH = 16;
const MAX_ROWS = 8;
const MAX_TOP_TASKS = 5;
const SPARK = "▁▂▃▄▅▆▇█";

export function formatTokenCount(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return String(Math.round(value));
}

const percent = (value: number) => `${Math.round(value * 100)}%`;
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

function bar(share: number): string {
  const filled = Math.max(0, Math.min(BAR_WIDTH, Math.round(share * BAR_WIDTH)));
  return `${"█".repeat(filled)}${"░".repeat(BAR_WIDTH - filled)}`;
}

function costText(costUsd: number | null | undefined, unpricedTokens: number | undefined): string {
  if (costUsd === null || costUsd === undefined) return formatCostUsd(undefined);
  return formatCostUsd(costUsd, { partial: (unpricedTokens ?? 0) > 0 });
}

function rangeLabel(range: AppUsageRange): string {
  return range === "all" ? "all time" : range === "7d" ? "last 7 days" : "last 30 days";
}

/** The text dashboard of one usage snapshot. */
export function formatUsageDashboard(snapshot: AppUsageSnapshot): string {
  const { summary } = snapshot;
  const header = `Usage · ${rangeLabel(snapshot.range)} (${snapshot.timeZone}), from this computer's Orvlet database`;
  if (summary.totalTokens === 0 && summary.totalTurns === 0 && summary.toolCallCount === 0) {
    return `${header}\nNo usage recorded in this range.`;
  }
  const lines = [
    header,
    `Tokens ${formatTokenCount(summary.totalTokens)} (input ${formatTokenCount(summary.inputTokens)} · output ${formatTokenCount(summary.outputTokens)} · reasoning ${formatTokenCount(summary.reasoningTokens)} · cache read ${formatTokenCount(summary.cacheReadTokens)}) · cost ${costText(summary.costUsd, summary.unpricedTokens)}`,
    `${plural(summary.totalSessions, "task")} · ${plural(summary.totalTurns, "turn")} · ${plural(summary.toolCallCount, "tool call")} (${percent(summary.toolErrorRate)} errors) · ${plural(summary.activeDays, "active day")} · streak ${plural(summary.currentStreakDays, "day")}`,
  ];
  const days = snapshot.heatmap.weeks.flatMap((week) => week.days).filter((day) => day !== null);
  if (days.length > 0 && snapshot.heatmap.maxTokens > 0) {
    const spark = days
      .map((day) => (day.totalTokens <= 0 ? " " : SPARK[Math.min(SPARK.length - 1, Math.floor((day.totalTokens / snapshot.heatmap.maxTokens) * (SPARK.length - 1)))]))
      .join("");
    lines.push(`Daily tokens ${spark.slice(-60)} (${days[Math.max(0, days.length - 60)]!.date} → ${days[days.length - 1]!.date})`);
  }
  if (snapshot.models.length > 0) {
    lines.push("By model");
    for (const model of snapshot.models.slice(0, MAX_ROWS)) {
      lines.push(
        `  ${shortText(model.modelId ?? "unknown model", 32).padEnd(32)} ${bar(model.share)} ${percent(model.share).padStart(4)} ${formatTokenCount(model.totalTokens)} tokens · ${plural(model.requestCount, "request")} · ${costText(model.costUsd, model.unpricedTokens)}`,
      );
    }
  }
  if (snapshot.tools.length > 0) {
    lines.push("Tools");
    for (const tool of snapshot.tools.slice(0, MAX_ROWS)) {
      lines.push(`  ${shortText(tool.toolName, 32).padEnd(32)} ${plural(tool.callCount, "call")} · ${plural(tool.errorCount, "error")}`);
    }
  }
  if (snapshot.topTasks && snapshot.topTasks.length > 0) {
    lines.push("Top tasks");
    for (const task of snapshot.topTasks.slice(0, MAX_TOP_TASKS)) {
      lines.push(`  ${shortText(task.title || task.sessionId, 48).padEnd(48)} ${formatTokenCount(task.totalTokens)} tokens`);
    }
  }
  const attribution = snapshot.attribution;
  if (attribution) {
    const sections: Array<[string, typeof attribution.skills]> = [
      ["By skill", attribution.skills],
      ["By subagent", attribution.subagents],
      ["By plugin", attribution.plugins],
      ["By MCP server", attribution.mcpServers],
      ["By scheduled loop", attribution.loops],
    ];
    for (const [title, rows] of sections) {
      if (rows.length === 0) continue;
      lines.push(title);
      for (const row of rows.slice(0, MAX_ROWS)) {
        lines.push(
          `  ${shortText(row.name, 32).padEnd(32)} ${plural(row.runs, "run")} · ${formatTokenCount(row.tokens)} tokens · ${formatTokenCount(row.tokensPerRun)} per run · last ${row.lastRunAt === null ? "never" : new Date(row.lastRunAt).toISOString().slice(0, 16).replace("T", " ")}`,
        );
      }
    }
    const flagged = attribution.costDrivers.filter((driver) => driver.flagged);
    if (flagged.length > 0) {
      lines.push("Cost drivers");
      for (const driver of flagged) {
        lines.push(`  ${driver.kind}: ${plural(driver.count, "occurrence")}${driver.tokens > 0 ? ` · ${formatTokenCount(driver.tokens)} tokens` : ""}${driver.detail.length > 0 ? ` (${driver.detail.join(", ")})` : ""}`);
      }
    }
  }
  return lines.join("\n");
}

export async function handleUsageCommand(args: string, deps: CommandCenterDeps): Promise<TuiSubmitPromptResult> {
  const range = (args.trim().toLowerCase() || "30d") as AppUsageRange;
  if (!APP_USAGE_RANGES.includes(range)) return { mode: deps.getMode?.(), response: USAGE_USAGE, exitCode: 1 };
  if (!deps.readUsageStats) {
    return { mode: deps.getMode?.(), response: "Usage analytics are not available in this client.", exitCode: 1 };
  }
  // The snapshot crosses from bootstrap: validate it before drawing (a newer or broken store fails here).
  const snapshot = appUsageSnapshotSchema.parse(await deps.readUsageStats(range));
  return { mode: deps.getMode?.(), response: formatUsageDashboard(snapshot) };
}
