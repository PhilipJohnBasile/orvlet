import type { DatabaseSync } from "node:sqlite";
import { PROMPT_CACHE_MISS_LIMIT, promptCacheMissUsageSchema } from "@orvlet/shared";

/** Recorded completion facts only; no recomputation from message or prompt content. */
export function queryPromptCacheMisses(db: DatabaseSync, sessionId: string) {
  const rows = db.prepare(`
    with recursive tree(id, depth) as (
      select id, 0 from session where id = ?
      union all
      select session.id, tree.depth + 1
      from session join tree on session.parent_id = tree.id where tree.depth < 16
    )
    select coalesce(model_usage.cache_miss_request_id, model_usage.id) as requestId,
      tree.id as sessionId, tree.depth as depth,
      case when tree.depth = 0 then '' else coalesce(model_usage.agent, '') end as agentType,
      model_usage.provider_id as providerId, model_usage.model_id as modelId,
      model_usage.started_at as recordedAt, model_usage.cache_miss_cause as cause
    from tree join model_usage on model_usage.session_id = tree.id
    where model_usage.status = 'completed' and model_usage.query_source = 'main_turn'
      and model_usage.cache_miss_cause is not null
    order by model_usage.started_at desc, model_usage.id desc limit ?
  `).all(sessionId, PROMPT_CACHE_MISS_LIMIT + 1);
  const cacheMisses = rows.slice(0, PROMPT_CACHE_MISS_LIMIT).map((row) =>
    promptCacheMissUsageSchema.parse({ ...row, agentType: String(row.agentType).replace(/^orvlet-/u, "") }));
  return { cacheMisses, cacheMissesTruncated: rows.length > PROMPT_CACHE_MISS_LIMIT };
}
