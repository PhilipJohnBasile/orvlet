import type { DatabaseSync } from "node:sqlite";
import type { AppUsageAttribution, AppUsageAttributionRow, AppUsageCostDriver } from "@orvlet/contracts";

/** Tool results at least this large are flagged (specs/model-cost-and-budgets.md "Usage attribution"). */
export const LARGE_TOOL_RESULT_BYTES = 100_000;
/** Always-on context at least this many estimated tokens per turn is flagged. */
export const ALWAYS_ON_CONTEXT_FLAG_TOKENS = 2_000;
/** Workflow runs whose turns used at least this many model tokens are flagged (row 2775). */
export const WORKFLOW_FLAG_TOKENS = 100_000;
// The tools that start a workflow: the legacy Workflow tool and the dynamic-workflow tools (specs/dynamic-workflows.md).
const WORKFLOW_TOOL_NAMES = ["Workflow", "CreateWorkflow", "AmendWorkflow", "ResumeWorkflowRun"] as const;
const WORKFLOW_TOOLS_SQL = WORKFLOW_TOOL_NAMES.map((name) => `'${name}'`).join(", ");
const MAX_EFFORT_LEVELS = ["max", "xhigh"] as const;
const ROW_LIMIT = 25;

interface RawRow {
  name: string;
  runs: number;
  tokens: number;
  lastRunAt: number | null;
}

function toRows(rows: RawRow[]): AppUsageAttributionRow[] {
  return rows
    .map((row) => {
      const runs = Number(row.runs);
      const tokens = Number(row.tokens ?? 0);
      return {
        name: String(row.name),
        runs,
        tokens,
        tokensPerRun: runs > 0 ? Math.round(tokens / runs) : 0,
        lastRunAt: row.lastRunAt == null ? null : Number(row.lastRunAt),
      };
    })
    .slice(0, ROW_LIMIT);
}

/**
 * Local usage broken down by skill, subagent, plugin, MCP server and scheduled loop, plus cost
 * drivers (specs/model-cost-and-budgets.md "Usage attribution"). Tokens of skill, plugin, MCP and
 * loop rows are the model tokens of the distinct turns in which the item appeared.
 */
export function queryUsageAttribution(db: DatabaseSync, since: number, until: number): AppUsageAttribution {
  const byKind = (kind: string): AppUsageAttributionRow[] =>
    toRows(
      db
        .prepare(
          `with used as (
             select name, session_id, turn_id, max(started_at) as at
             from usage_attribution
             where kind = ? and started_at >= ? and started_at <= ?
             group by name, session_id, coalesce(turn_id, '')
           ),
           turn_tokens as (
             select session_id, turn_id, coalesce(sum(computed_total_tokens), 0) as tokens
             from model_usage
             group by session_id, turn_id
           )
           select
             used.name as name,
             count(*) as runs,
             coalesce(sum(turn_tokens.tokens), 0) as tokens,
             max(used.at) as lastRunAt
           from used
           left join turn_tokens
             on turn_tokens.session_id = used.session_id and turn_tokens.turn_id = used.turn_id
           group by used.name
           order by tokens desc, runs desc, name asc`,
        )
        .all(kind, since, until) as unknown as RawRow[],
    );

  // Subagents: requests of child sessions grouped by the agent that made them. Exact tokens.
  const subagents = toRows(
    db
      .prepare(
        `select
           coalesce(m.agent, 'subagent') as name,
           count(distinct m.session_id) as runs,
           coalesce(sum(m.computed_total_tokens), 0) as tokens,
           max(m.started_at) as lastRunAt
         from model_usage m
         join session s on s.id = m.session_id
         where s.parent_id is not null and m.started_at >= ? and m.started_at <= ?
         group by name
         order by tokens desc, runs desc, name asc`,
      )
      .all(since, until) as unknown as RawRow[],
  );

  const effort = db
    .prepare(
      `select count(*) as count, coalesce(sum(computed_total_tokens), 0) as tokens
       from model_usage
       where variant in (${MAX_EFFORT_LEVELS.map(() => "?").join(", ")}) and started_at >= ? and started_at <= ?`,
    )
    .get(...MAX_EFFORT_LEVELS, since, until) as { count: number; tokens: number };

  const alwaysOn = db
    .prepare(
      `select count(*) as count, coalesce(sum(estimated_tokens), 0) as tokens
       from usage_attribution
       where kind = 'always_on' and started_at >= ? and started_at <= ?`,
    )
    .get(since, until) as { count: number; tokens: number };

  const large = db
    .prepare(
      `select count(*) as count from tool_usage
       where output_bytes >= ? and started_at >= ? and started_at <= ?`,
    )
    .get(LARGE_TOOL_RESULT_BYTES, since, until) as { count: number };
  const largeTools = db
    .prepare(
      `select tool_name as name, max(output_bytes) as biggest from tool_usage
       where output_bytes >= ? and started_at >= ? and started_at <= ?
       group by tool_name order by biggest desc, name asc limit 3`,
    )
    .all(LARGE_TOOL_RESULT_BYTES, since, until) as Array<{ name: string }>;

  // Workflows (row 2775): runs of the Workflow tool and the model tokens of the distinct turns that ran one.
  const workflows = db
    .prepare(
      `with runs as (
         select session_id, turn_id from tool_usage
         where tool_name in (${WORKFLOW_TOOLS_SQL}) and started_at >= ? and started_at <= ?
         group by session_id, coalesce(turn_id, '')
       )
       select
         (select count(*) from tool_usage where tool_name in (${WORKFLOW_TOOLS_SQL}) and started_at >= ? and started_at <= ?) as count,
         coalesce((select sum(m.computed_total_tokens) from model_usage m
                   join runs on runs.session_id = m.session_id and runs.turn_id = m.turn_id), 0) as tokens`,
    )
    .get(since, until, since, until) as { count: number; tokens: number };

  const alwaysOnCount = Number(alwaysOn.count);
  const alwaysOnTokens = Number(alwaysOn.tokens);
  const costDrivers: AppUsageCostDriver[] = [
    {
      kind: "max-effort",
      flagged: Number(effort.count) > 0,
      count: Number(effort.count),
      tokens: Number(effort.tokens),
      detail: [],
    },
    {
      kind: "always-on-context",
      flagged: alwaysOnCount > 0 && alwaysOnTokens / alwaysOnCount >= ALWAYS_ON_CONTEXT_FLAG_TOKENS,
      count: alwaysOnCount,
      tokens: alwaysOnTokens,
      detail: [],
    },
    {
      kind: "large-tool-results",
      flagged: Number(large.count) > 0,
      count: Number(large.count),
      tokens: 0,
      detail: largeTools.map((row) => String(row.name)),
    },
    {
      kind: "workflows",
      flagged: Number(workflows.count) > 0 && Number(workflows.tokens) >= WORKFLOW_FLAG_TOKENS,
      count: Number(workflows.count),
      tokens: Number(workflows.tokens),
      detail: [],
    },
  ];

  return {
    skills: byKind("skill"),
    subagents,
    plugins: byKind("plugin"),
    mcpServers: byKind("mcp"),
    loops: byKind("loop"),
    costDrivers,
  };
}
