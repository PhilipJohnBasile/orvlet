import { z } from "zod";

export const ESTIMATED_TOKEN_CHAR_DIVISOR = 3;
// ── App Usage (real statistics from the agent database)────────────────────────────────
export const APP_USAGE_RANGES = ["all", "7d", "30d"] as const;
export type AppUsageRange = (typeof APP_USAGE_RANGES)[number];

export const appUsageFavoriteModelSchema = z.object({
  modelId: z.string().nullable(),
  totalTokens: z.number(),
  share: z.number(),
});

export const appUsageSummarySchema = z.object({
  totalTokens: z.number(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  reasoningTokens: z.number(),
  cacheCreationTokens: z.number(),
  cacheReadTokens: z.number(),
  cacheHitRate: z.number(),
  totalSessions: z.number(),
  totalTurns: z.number(),
  toolCallCount: z.number(),
  toolErrorRate: z.number(),
  modelErrorRate: z.number(),
  avgTimeToFirstTokenMs: z.number().nullable(),
  avgTurnDurationMs: z.number().nullable(),
  activeDays: z.number(),
  currentStreakDays: z.number(),
  longestSessionMs: z.number(),
  longestStreakDays: z.number(),
  peakDayTokens: z.number(),
  favoriteModel: appUsageFavoriteModelSchema.nullable(),
  // specs/model-cost-and-budgets.md: null when no request had a price; older hosts omit both.
  costUsd: z.number().nullable().optional(),
  unpricedTokens: z.number().optional(),
});

export const appUsageHeatmapCellSchema = z.object({
  date: z.string(),
  level: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
  totalTokens: z.number(),
  turnCount: z.number(),
  toolCallCount: z.number(),
});

export const appUsageHeatmapWeekSchema = z.object({
  weekIndex: z.number(),
  days: z.array(appUsageHeatmapCellSchema.nullable()),
});

export const appUsageHeatmapSchema = z.object({
  startDate: z.string().nullable(),
  endDate: z.string().nullable(),
  maxTokens: z.number(),
  weeks: z.array(appUsageHeatmapWeekSchema),
});

export const appUsageDailyModelItemSchema = z.object({
  modelId: z.string().nullable(),
  /** Earlier hosts omitted provider identity; do not infer it from the model name. */
  providerId: z.string().nullable().optional(),
  totalTokens: z.number(),
});

export const appUsageDailyModelUsageSchema = z.object({
  date: z.string(),
  models: z.array(appUsageDailyModelItemSchema),
});

export const appUsageModelUsageSchema = z.object({
  modelId: z.string().nullable(),
  // Rows from earlier hosts omit these (rows 3118, 3119).
  providerId: z.string().nullable().optional(),
  cacheReadTokens: z.number().optional(),
  cacheCreationTokens: z.number().optional(),
  /** Set by the Usage view when other models were mapped onto this row (row 3118). */
  mappedFrom: z.array(z.string()).optional(),
  totalTokens: z.number(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  requestCount: z.number(),
  share: z.number(),
  costUsd: z.number().nullable().optional(),
  unpricedTokens: z.number().optional(),
});

/** Usage of the sessions of one local workspace directory (specs/model-cost-and-budgets.md). */
export const appUsageProjectUsageSchema = z.object({
  directory: z.string(),
  sessionCount: z.number(),
  totalTokens: z.number(),
  costUsd: z.number().nullable(),
  unpricedTokens: z.number(),
});

export const appUsageToolUsageSchema = z.object({
  toolName: z.string(),
  callCount: z.number(),
  errorCount: z.number(),
  errorRate: z.number(),
  avgDurationMs: z.number().nullable(),
});

/**
 * A top-level task of the range, its child sessions included (specs/model-cost-and-budgets.md
 * "Tool activity and top tasks"). Carries the task title, never message text.
 */
export const appUsageTopTaskSchema = z.object({
  sessionId: z.string(),
  title: z.string(),
  directory: z.string(),
  totalTokens: z.number(),
  requestCount: z.number(),
  costUsd: z.number().nullable(),
  unpricedTokens: z.number(),
  lastActiveAt: z.number(),
  // Older hosts omit these two (session explorer, specs/model-cost-and-budgets.md).
  errorCount: z.number().optional(),
  firstActiveAt: z.number().optional(),
});

/**
 * Usage by skill, subagent, plugin, MCP server and scheduled loop plus flagged cost drivers
 * (specs/model-cost-and-budgets.md "Usage attribution"). Names only, never message text.
 */
export const appUsageAttributionRowSchema = z.object({
  name: z.string(),
  runs: z.number(),
  tokens: z.number(),
  tokensPerRun: z.number(),
  lastRunAt: z.number().nullable(),
});

export const appUsageCostDriverSchema = z.object({
  kind: z.enum(["max-effort", "always-on-context", "large-tool-results", "workflows"]),
  flagged: z.boolean(),
  count: z.number(),
  tokens: z.number(),
  detail: z.array(z.string()),
});

export const appUsageAttributionSchema = z.object({
  skills: z.array(appUsageAttributionRowSchema),
  subagents: z.array(appUsageAttributionRowSchema),
  plugins: z.array(appUsageAttributionRowSchema),
  mcpServers: z.array(appUsageAttributionRowSchema),
  loops: z.array(appUsageAttributionRowSchema),
  costDrivers: z.array(appUsageCostDriverSchema),
});

export const appUsageSnapshotSchema = z.object({
  range: z.enum(APP_USAGE_RANGES),
  generatedAt: z.number(),
  timeZone: z.string(),
  source: z.literal("agent-db"),
  summary: appUsageSummarySchema,
  heatmap: appUsageHeatmapSchema,
  dailyModelUsage: z.array(appUsageDailyModelUsageSchema),
  models: z.array(appUsageModelUsageSchema),
  projects: z.array(appUsageProjectUsageSchema).optional(),
  tools: z.array(appUsageToolUsageSchema),
  // Older hosts omit it.
  topTasks: z.array(appUsageTopTaskSchema).optional(),
  // Older hosts omit it.
  attribution: appUsageAttributionSchema.optional(),
});

export type AppUsageSummary = z.infer<typeof appUsageSummarySchema>;
export type AppUsageHeatmapCell = z.infer<typeof appUsageHeatmapCellSchema>;
export type AppUsageHeatmapWeek = z.infer<typeof appUsageHeatmapWeekSchema>;
export type AppUsageHeatmap = z.infer<typeof appUsageHeatmapSchema>;
export type AppUsageDailyModelItem = z.infer<typeof appUsageDailyModelItemSchema>;
export type AppUsageDailyModelUsage = z.infer<typeof appUsageDailyModelUsageSchema>;
export type AppUsageModelUsage = z.infer<typeof appUsageModelUsageSchema>;
export type AppUsageProjectUsage = z.infer<typeof appUsageProjectUsageSchema>;
export type AppUsageToolUsage = z.infer<typeof appUsageToolUsageSchema>;
export type AppUsageTopTask = z.infer<typeof appUsageTopTaskSchema>;
export type AppUsageFavoriteModel = z.infer<typeof appUsageFavoriteModelSchema>;
export type AppUsageAttributionRow = z.infer<typeof appUsageAttributionRowSchema>;
export type AppUsageCostDriver = z.infer<typeof appUsageCostDriverSchema>;
export type AppUsageAttribution = z.infer<typeof appUsageAttributionSchema>;
export type AppUsageSnapshot = z.infer<typeof appUsageSnapshotSchema>;

export interface AppUsageRequest {
  range: AppUsageRange;
  timeZone?: string;
}
