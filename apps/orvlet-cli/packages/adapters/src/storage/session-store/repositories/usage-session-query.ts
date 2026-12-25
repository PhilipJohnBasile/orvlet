import { AI_RUN_SESSION_ENTRY_TYPE, parseAiRuns } from "@orvlet/shared/ai-participants";
import { sessionEntries } from "./session-entries.js";
import type { DatabaseSync } from "node:sqlite";
import type { SessionId, TaskUsageModelRow, TaskUsageQueryInput, TaskUsageQueryResult } from "@orvlet/contracts";
import { USAGE_RETENTION_MS, UNPRICED_TOKENS_SQL, inputSideTokensFromStoredUsage, taskUsageInputBaselineSource } from "./usage-values.js";
import { queryPromptCacheMisses } from "./prompt-cache-misses.js";

export async function querySessionCostSince(
  db: DatabaseSync,
  input: { sessionID: string; since: number },
): Promise<number | null> {
  const row = db
    .prepare(
      `select sum(cost_usd) as costUsd
       from model_usage
       where session_id = ? and started_at >= ?`,
    )
    .get(input.sessionID, input.since) as { costUsd: number | null } | undefined;
  return row?.costUsd == null ? null : Number(row.costUsd);
}

/** Usage of every descendant session (by `session.parent_id`) since a time; the root is excluded. */
export async function queryDescendantUsageSince(
  db: DatabaseSync,
  input: { sessionID: string; since: number },
): Promise<{ totalTokens: number; costUsd: number | null }> {
  const row = db
    .prepare(
      `with recursive descendants(id, depth) as (
         select id, 1 from session where parent_id = ?
         union
         select session.id, descendants.depth + 1
         from session join descendants on session.parent_id = descendants.id
         where descendants.depth < 16
       )
       select sum(computed_total_tokens) as totalTokens, sum(cost_usd) as costUsd
       from model_usage
       where session_id in (select id from descendants) and started_at >= ?`,
    )
    .get(input.sessionID, input.since) as
    | { totalTokens: number | null; costUsd: number | null }
    | undefined;
  return {
    totalTokens: Number(row?.totalTokens ?? 0),
    costUsd: row?.costUsd == null ? null : Number(row.costUsd),
  };
}

export async function queryTaskUsage(
  db: DatabaseSync,
  input: TaskUsageQueryInput,
): Promise<TaskUsageQueryResult> {
  const rows = db
    .prepare(
      `select
         id,
         query_source as querySource,
         status,
         input_tokens as inputTokens,
         output_tokens as outputTokens,
         reasoning_tokens as reasoningTokens,
         cache_creation_input_tokens as cacheCreationTokens,
         cache_read_input_tokens as cacheReadTokens,
         computed_total_tokens as computedTotalTokens,
         provider_total_tokens as providerTotalTokens
       from model_usage
       where session_id = ?
       order by started_at asc, id asc`,
    )
    .all(input.sessionID) as Array<{
    cacheCreationTokens: number;
    cacheReadTokens: number;
    computedTotalTokens: number;
    inputTokens: number;
    outputTokens: number;
    providerTotalTokens: number | null;
    querySource: string;
    reasoningTokens: number;
    status: string;
  }>;

  let totalTokens = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;
  let cacheCreationTokens = 0;
  let cacheReadTokens = 0;
  let modelErrorCount = 0;
  const inputBaselineBySource: Record<string, number> = {};

  for (const row of rows) {
    const rawTotalTokens = Number(row.providerTotalTokens ?? row.computedTotalTokens ?? 0);
    const inputSideTokens = inputSideTokensFromStoredUsage(row);
    const source = taskUsageInputBaselineSource(row.querySource);
    const incrementalInputTokens =
      source === undefined
        ? inputSideTokens
        : Math.max(0, inputSideTokens - (inputBaselineBySource[source] ?? 0));
    if (source !== undefined) {
      // Compression will continue context input It is a minor; the accumulated consumption cannot thus recover history,
      // but baseline It must be lowered to the value after compression, and the subsequent new rounds can continue to be calculated according to the increase.
      inputBaselineBySource[source] = inputSideTokens;
    }

    const nonInputTokens = Math.max(0, rawTotalTokens - inputSideTokens);
    const rowOutputTokens = Number(row.outputTokens ?? 0);
    const rowReasoningTokens = Number(row.reasoningTokens ?? 0);
    totalTokens += incrementalInputTokens + nonInputTokens;
    inputTokens += incrementalInputTokens;
    outputTokens += rowOutputTokens;
    reasoningTokens += rowReasoningTokens;
    if (source === undefined) {
      cacheCreationTokens += Number(row.cacheCreationTokens ?? 0);
      cacheReadTokens += Number(row.cacheReadTokens ?? 0);
    }
    if (row.status === "error") {
      modelErrorCount += 1;
    }
  }

  const models = db
    .prepare(
      `select
         provider_id as providerId,
         model_id as modelId,
         count(*) as requestCount,
         coalesce(sum(input_tokens), 0) as inputTokens,
         coalesce(sum(cache_read_input_tokens), 0) as cacheReadTokens,
         coalesce(sum(output_tokens), 0) as outputTokens,
         sum(cost_usd) as costUsd,
         ${UNPRICED_TOKENS_SQL} as unpricedTokens
       from model_usage
       where session_id = ?
       group by provider_id, model_id
       order by min(started_at) asc`,
    )
    .all(input.sessionID) as unknown as TaskUsageModelRow[];
  const servedModels = queryServedModelIds(db, input.sessionID);

  const tree0 = (row: Record<string, unknown>) => Number(row.depth) === 0;
  // Per agent: this session and its descendants (session.parent_id, bounded depth), each with its
  // own usage. Sessions that recorded no request are left out.
  const agents = db
    .prepare(
      `with recursive tree(id, parent, depth) as (
         select id, null, 0 from session where id = ?
         union all
         select session.id, session.parent_id, tree.depth + 1
         from session join tree on session.parent_id = tree.id
         where tree.depth < 16
       )
       select
         tree.id as sessionId,
         tree.parent as parentSessionId,
         tree.depth as depth,
         coalesce(max(model_usage.agent), '') as agentName,
         count(model_usage.id) as requestCount,
         coalesce(sum(model_usage.input_tokens), 0) as inputTokens,
         coalesce(sum(model_usage.cache_read_input_tokens), 0) as cacheReadTokens,
         coalesce(sum(model_usage.output_tokens), 0) as outputTokens,
         sum(model_usage.cost_usd) as costUsd,
         ${UNPRICED_TOKENS_SQL} as unpricedTokens
       from tree
       join model_usage on model_usage.session_id = tree.id
       group by tree.id
       order by tree.depth asc, min(model_usage.started_at) asc`,
    )
    .all(input.sessionID) as Array<Record<string, unknown>>;

  return {
    sessionID: input.sessionID,
    descendantAiUsage: queryDescendantAiUsage(db, input.sessionID),
    ...queryPromptCacheMisses(db, input.sessionID),
    agents: agents.map((row) => ({
      sessionId: String(row.sessionId),
      parentSessionId: row.parentSessionId == null ? null : String(row.parentSessionId),
      depth: Number(row.depth),
      agentType: tree0(row) ? "" : String(row.agentName ?? "").replace(/^orvlet-/u, ""),
      requestCount: Number(row.requestCount),
      inputTokens: Number(row.inputTokens),
      cacheReadTokens: Number(row.cacheReadTokens),
      outputTokens: Number(row.outputTokens),
      costUsd: row.costUsd == null ? null : Number(row.costUsd),
      unpricedTokens: Number(row.unpricedTokens ?? 0),
    })),
    models: models.map((row) => ({
      providerId: String(row.providerId),
      modelId: String(row.modelId),
      requestCount: Number(row.requestCount),
      inputTokens: Number(row.inputTokens),
      cacheReadTokens: Number(row.cacheReadTokens),
      outputTokens: Number(row.outputTokens),
      costUsd: row.costUsd == null ? null : Number(row.costUsd),
      unpricedTokens: Number(row.unpricedTokens ?? 0),
      ...servedModelIdsOf(servedModels, String(row.providerId), String(row.modelId)),
    })),
    totalTokens,
    inputTokens,
    outputTokens,
    reasoningTokens,
    cacheCreationTokens,
    cacheReadTokens,
    modelRequestCount: rows.length,
    modelErrorCount,
    inputBaselineBySource,
  };
}

const MAX_SERVED_MODEL_IDS = 4;
const SERVED_MODEL_SQL = `case when json_valid(provider_metadata_json)
  and json_type(provider_metadata_json, '$.orvletServedModel.modelId') = 'text'
  then json_extract(provider_metadata_json, '$.orvletServedModel.modelId') end`;

/**
 * The models the server reported it served (`providerMetadata.orvletServedModel`, specs/model-cost-and-budgets.md,
 * "/session", "Served model"), per provider and configured model, in the order of their first request.
 */
function queryServedModelIds(db: DatabaseSync, sessionID: string): Map<string, string[]> {
  const rows = db
    .prepare(
      `select provider_id as providerId, model_id as modelId, served as servedModelId
       from (
         select provider_id, model_id, ${SERVED_MODEL_SQL} as served, min(started_at) as firstAt, min(id) as firstId
         from model_usage
         where session_id = ?
         group by provider_id, model_id, served
       )
       where served is not null and length(served) between 1 and 200
       order by firstAt asc, firstId asc`,
    )
    .all(sessionID) as Array<{ providerId: string; modelId: string; servedModelId: string }>;
  const byModel = new Map<string, string[]>();
  for (const row of rows) {
    const key = `${row.providerId}\u0000${row.modelId}`;
    const ids = byModel.get(key) ?? [];
    if (ids.length < MAX_SERVED_MODEL_IDS) ids.push(String(row.servedModelId));
    byModel.set(key, ids);
  }
  return byModel;
}

function servedModelIdsOf(served: Map<string, string[]>, providerId: string, modelId: string): { servedModelIds?: string[] } {
  const ids = served.get(`${providerId}\u0000${modelId}`);
  return ids && ids.length > 0 ? { servedModelIds: ids } : {};
}

/** Counts each logical auxiliary request once; settlement upserts its original running fact. */
export async function queryModelUsageSince(
  db: DatabaseSync,
  input: { sessionID: string; since: number; querySource?: string },
): Promise<{ totalTokens: number; costUsd: number | null; unknownRequests: number; unknownCostRequests: number; historyComplete: boolean }> {
  const row = db.prepare(`select coalesce(sum(coalesce(provider_total_tokens, computed_total_tokens)), 0) as totalTokens,
    sum(cost_usd) as costUsd,
    coalesce(sum(case when status = 'running' or (provider_total_tokens is null and coalesce((json_valid(raw_usage_json) and json_type(raw_usage_json, '$.inputTokens') in ('integer', 'real') and json_type(raw_usage_json, '$.outputTokens') in ('integer', 'real')), 0) = 0) then 1 else 0 end), 0) as unknownRequests,
    coalesce(sum(case when status = 'running' or cost_usd is null then 1 else 0 end), 0) as unknownCostRequests
    from model_usage where session_id = ? and started_at >= ? and (? is null or query_source = ?)`)
    .get(input.sessionID, input.since, input.querySource ?? null, input.querySource ?? null) as { totalTokens: number; costUsd: number | null; unknownRequests: number; unknownCostRequests: number };
  return { totalTokens: Number(row.totalTokens), costUsd: row.costUsd == null ? null : Number(row.costUsd), unknownRequests: Number(row.unknownRequests), unknownCostRequests: Number(row.unknownCostRequests), historyComplete: input.since >= Date.now() - USAGE_RETENTION_MS };
}

/** The existing session and entry repositories remain the source of child identity and encrypted run data. */
function queryDescendantAiUsage(db: DatabaseSync, sessionID: string): NonNullable<TaskUsageQueryResult["descendantAiUsage"]> {
  const children = db.prepare(`with recursive tree(id, depth) as (
    select id, 1 from session where parent_id = ?
    union select session.id, tree.depth + 1 from session join tree on session.parent_id = tree.id where tree.depth < 16
  ) select distinct id from tree where id != ? order by id`).all(sessionID, sessionID) as Array<{ id: string }>;
  return children.flatMap(child => {
    const runs = parseAiRuns(sessionEntries(db, { sessionID: child.id as SessionId, type: AI_RUN_SESSION_ENTRY_TYPE }));
    if (runs.length === 0) return [];
    const models = db.prepare(`select provider_id as providerId, model_id as modelId,
      count(*) as requestCount, sum(input_tokens) as inputTokens, sum(cache_read_input_tokens) as cacheReadTokens,
      sum(output_tokens) as outputTokens, sum(cost_usd) as costUsd, ${UNPRICED_TOKENS_SQL} as unpricedTokens
      from model_usage where session_id = ? group by provider_id, model_id`).all(child.id) as unknown as TaskUsageModelRow[];
    return [{ sessionId: child.id, runs, models }];
  });
}
