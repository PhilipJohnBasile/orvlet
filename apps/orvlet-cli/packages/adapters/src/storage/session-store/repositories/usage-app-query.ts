import type { DatabaseSync } from "node:sqlite";
import type { AppUsageDayModelRow, AppUsageDayRow, AppUsageModelRow, AppUsageProjectRow, AppUsageQueryInput, AppUsageQueryResult, AppUsageToolRow, AppUsageTopTaskRow } from "@orvlet/contracts";
import { queryUsageAttribution } from "./usage-attribution-query.js";
import { APP_USAGE_TOP_TASK_LIMIT, UNPRICED_TOKENS_SQL } from "./usage-values.js";

// Description: Fixed transfer to the local day tzOffsetMs, dayIndex = floor((started_at + off)/DAY).
// DST There are the most cross-day boundaries 1 The hour error, the statistics of dosage are acceptable.
export async function queryAppUsage(
  db: DatabaseSync,
  input: AppUsageQueryInput,
): Promise<AppUsageQueryResult> {
  const { since, until, tzOffsetMs } = input;
  const DAY_MS = 86_400_000;

  const totals = db
    .prepare(
      `select
         coalesce(sum(computed_total_tokens), 0) as totalTokens,
         coalesce(sum(input_tokens), 0) as inputTokens,
         coalesce(sum(output_tokens), 0) as outputTokens,
         coalesce(sum(reasoning_tokens), 0) as reasoningTokens,
         coalesce(sum(cache_creation_input_tokens), 0) as cacheCreationTokens,
         coalesce(sum(cache_read_input_tokens), 0) as cacheReadTokens,
         count(*) as modelRequestCount,
         coalesce(sum(case when status = 'error' then 1 else 0 end), 0) as modelErrorCount,
         avg(time_to_first_token_ms) as avgTimeToFirstTokenMs,
         sum(cost_usd) as costUsd,
         ${UNPRICED_TOKENS_SQL} as unpricedTokens
       from model_usage
       where started_at >= ? and started_at <= ?`,
    )
    .get(since, until) as Record<string, number | null>;

  const turnTotals = db
    .prepare(
      `select
         count(distinct session_id) as totalSessions,
         count(*) as totalTurns,
         avg(case when status = 'completed' then duration_ms else null end) as avgTurnDurationMs
       from turn_usage
       where started_at >= ? and started_at <= ?`,
    )
    .get(since, until) as Record<string, number | null>;
  const longestSession = db
    .prepare(
      `select coalesce(max(sessionDurationMs), 0) as longestSessionMs
       from (
         select coalesce(sum(case when status = 'completed' then duration_ms else 0 end), 0)
           as sessionDurationMs
         from turn_usage
         where started_at >= ? and started_at <= ?
         group by session_id
       )`,
    )
    .get(since, until) as Record<string, number | null>;

  const toolTotals = db
    .prepare(
      `select
         count(*) as toolCallCount,
         coalesce(sum(case when status = 'error' then 1 else 0 end), 0) as toolErrorCount
       from tool_usage
       where started_at >= ? and started_at <= ?`,
    )
    .get(since, until) as Record<string, number>;

  const models = db
    .prepare(
      `select
         model_id as modelId,
         provider_id as providerId,
         coalesce(sum(cache_read_input_tokens), 0) as cacheReadTokens,
         coalesce(sum(cache_creation_input_tokens), 0) as cacheCreationTokens,
         coalesce(sum(computed_total_tokens), 0) as totalTokens,
         coalesce(sum(input_tokens), 0) as inputTokens,
         coalesce(sum(output_tokens), 0) as outputTokens,
         count(*) as requestCount,
         sum(cost_usd) as costUsd,
         ${UNPRICED_TOKENS_SQL} as unpricedTokens
       from model_usage
       where started_at >= ? and started_at <= ?
       group by provider_id, model_id
       order by totalTokens desc, model_id asc, provider_id asc`,
    )
    .all(since, until) as unknown as AppUsageModelRow[];

  // specs/model-cost-and-budgets.md "Showing cost": sessions grouped by their local directory.
  const projects = db
    .prepare(
      `select
         s.directory as directory,
         count(distinct m.session_id) as sessionCount,
         coalesce(sum(m.computed_total_tokens), 0) as totalTokens,
         sum(m.cost_usd) as costUsd,
         coalesce(sum(case when m.cost_usd is null then m.computed_total_tokens else 0 end), 0)
           as unpricedTokens
       from model_usage m
       join session s on s.id = m.session_id
       where m.started_at >= ? and m.started_at <= ?
       group by s.directory
       order by coalesce(sum(m.cost_usd), 0) desc, totalTokens desc`,
    )
    .all(since, until) as unknown as AppUsageProjectRow[];

  const tools = db
    .prepare(
      `select
         tool_name as toolName,
         count(*) as callCount,
         coalesce(sum(case when status = 'error' then 1 else 0 end), 0) as errorCount,
         avg(duration_ms) as avgDurationMs
       from tool_usage
       where started_at >= ? and started_at <= ?
       group by tool_name
       order by callCount desc`,
    )
    .all(since, until) as unknown as AppUsageToolRow[];

  // Each request counts toward its top-level task: a child session (subagent, workflow actor) at
  // any depth is folded into the root reached through session.parent_id. Titles only, no text.
  const topTasks = db
    .prepare(
      `with recursive tree(root_id, id) as (
         select id, id from session where parent_id is null
         union all
         select tree.root_id, child.id from session child join tree on child.parent_id = tree.id
       )
       select
         root.id as sessionId,
         root.title as title,
         root.directory as directory,
         coalesce(sum(m.computed_total_tokens), 0) as totalTokens,
         count(*) as requestCount,
         sum(m.cost_usd) as costUsd,
         coalesce(sum(case when m.cost_usd is null then m.computed_total_tokens else 0 end), 0)
           as unpricedTokens,
         max(m.started_at) as lastActiveAt,
         min(m.started_at) as firstActiveAt,
         coalesce(sum(case when m.status = 'error' then 1 else 0 end), 0) as errorCount
       from model_usage m
       join tree on tree.id = m.session_id
       join session root on root.id = tree.root_id
       where m.started_at >= ? and m.started_at <= ?
       group by root.id
       order by totalTokens desc, lastActiveAt desc
       limit ?`,
    )
    .all(since, until, APP_USAGE_TOP_TASK_LIMIT) as unknown as AppUsageTopTaskRow[];

  const days = db
    .prepare(
      `select
         cast((started_at + ?) / ? as integer) as dayIndex,
         coalesce(sum(computed_total_tokens), 0) as totalTokens
       from model_usage
       where started_at >= ? and started_at <= ?
       group by dayIndex`,
    )
    .all(tzOffsetMs, DAY_MS, since, until) as Array<{ dayIndex: number; totalTokens: number }>;

  const turnDays = db
    .prepare(
      `select cast((started_at + ?) / ? as integer) as dayIndex, count(*) as turnCount
       from turn_usage
       where started_at >= ? and started_at <= ?
       group by dayIndex`,
    )
    .all(tzOffsetMs, DAY_MS, since, until) as Array<{ dayIndex: number; turnCount: number }>;

  const toolDays = db
    .prepare(
      `select cast((started_at + ?) / ? as integer) as dayIndex, count(*) as toolCallCount
       from tool_usage
       where started_at >= ? and started_at <= ?
       group by dayIndex`,
    )
    .all(tzOffsetMs, DAY_MS, since, until) as Array<{ dayIndex: number; toolCallCount: number }>;

  // Three categories of statistics per day to the same dayIndex
  const dayMap = new Map<number, AppUsageDayRow>();
  for (const row of days) {
    dayMap.set(row.dayIndex, {
      dayIndex: row.dayIndex,
      totalTokens: Number(row.totalTokens),
      turnCount: 0,
      toolCallCount: 0,
    });
  }
  for (const row of turnDays) {
    const existing = dayMap.get(row.dayIndex) ?? {
      dayIndex: row.dayIndex,
      totalTokens: 0,
      turnCount: 0,
      toolCallCount: 0,
    };
    existing.turnCount = Number(row.turnCount);
    dayMap.set(row.dayIndex, existing);
  }
  for (const row of toolDays) {
    const existing = dayMap.get(row.dayIndex) ?? {
      dayIndex: row.dayIndex,
      totalTokens: 0,
      turnCount: 0,
      toolCallCount: 0,
    };
    existing.toolCallCount = Number(row.toolCallCount);
    dayMap.set(row.dayIndex, existing);
  }

  const dayModels = db
    .prepare(
      `select
         cast((started_at + ?) / ? as integer) as dayIndex,
         model_id as modelId,
         provider_id as providerId,
         coalesce(sum(computed_total_tokens), 0) as totalTokens
       from model_usage
       where started_at >= ? and started_at <= ?
       group by dayIndex, provider_id, model_id`,
    )
    .all(tzOffsetMs, DAY_MS, since, until) as unknown as AppUsageDayModelRow[];

  return {
    totals: {
      totalTokens: Number(totals.totalTokens ?? 0),
      inputTokens: Number(totals.inputTokens ?? 0),
      outputTokens: Number(totals.outputTokens ?? 0),
      reasoningTokens: Number(totals.reasoningTokens ?? 0),
      cacheCreationTokens: Number(totals.cacheCreationTokens ?? 0),
      cacheReadTokens: Number(totals.cacheReadTokens ?? 0),
      modelRequestCount: Number(totals.modelRequestCount ?? 0),
      modelErrorCount: Number(totals.modelErrorCount ?? 0),
      avgTimeToFirstTokenMs:
        totals.avgTimeToFirstTokenMs == null ? null : Number(totals.avgTimeToFirstTokenMs),
      costUsd: totals.costUsd == null ? null : Number(totals.costUsd),
      unpricedTokens: Number(totals.unpricedTokens ?? 0),
    },
    turnTotals: {
      totalSessions: Number(turnTotals.totalSessions ?? 0),
      totalTurns: Number(turnTotals.totalTurns ?? 0),
      avgTurnDurationMs:
        turnTotals.avgTurnDurationMs == null ? null : Number(turnTotals.avgTurnDurationMs),
      longestSessionMs: Number(longestSession.longestSessionMs ?? 0),
    },
    toolTotals: {
      toolCallCount: Number(toolTotals.toolCallCount ?? 0),
      toolErrorCount: Number(toolTotals.toolErrorCount ?? 0),
    },
    models: models.map((m) => ({
      modelId: m.modelId ?? null,
      providerId: m.providerId ?? null,
      cacheReadTokens: Number(m.cacheReadTokens ?? 0),
      cacheCreationTokens: Number(m.cacheCreationTokens ?? 0),
      totalTokens: Number(m.totalTokens),
      inputTokens: Number(m.inputTokens),
      outputTokens: Number(m.outputTokens),
      requestCount: Number(m.requestCount),
      costUsd: m.costUsd == null ? null : Number(m.costUsd),
      unpricedTokens: Number(m.unpricedTokens ?? 0),
    })),
    projects: projects.map((p) => ({
      directory: String(p.directory),
      sessionCount: Number(p.sessionCount),
      totalTokens: Number(p.totalTokens),
      costUsd: p.costUsd == null ? null : Number(p.costUsd),
      unpricedTokens: Number(p.unpricedTokens ?? 0),
    })),
    tools: tools.map((t) => ({
      toolName: t.toolName,
      callCount: Number(t.callCount),
      errorCount: Number(t.errorCount),
      avgDurationMs: t.avgDurationMs == null ? null : Number(t.avgDurationMs),
    })),
    topTasks: topTasks.map((task) => ({
      sessionId: String(task.sessionId),
      title: String(task.title),
      directory: String(task.directory),
      totalTokens: Number(task.totalTokens),
      requestCount: Number(task.requestCount),
      costUsd: task.costUsd == null ? null : Number(task.costUsd),
      unpricedTokens: Number(task.unpricedTokens ?? 0),
      lastActiveAt: Number(task.lastActiveAt),
      errorCount: Number(task.errorCount ?? 0),
      firstActiveAt: Number(task.firstActiveAt ?? task.lastActiveAt),
    })),
    days: [...dayMap.values()].sort((a, b) => a.dayIndex - b.dayIndex),
    dayModels: dayModels.map((d) => ({
      dayIndex: Number(d.dayIndex),
      modelId: d.modelId ?? null,
      providerId: d.providerId ?? null,
      totalTokens: Number(d.totalTokens),
    })),
    attribution: queryUsageAttribution(db, since, until),
  };
}
