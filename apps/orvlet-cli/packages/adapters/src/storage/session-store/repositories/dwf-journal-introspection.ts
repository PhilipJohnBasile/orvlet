/**
 * Split out of dwf-journal.ts to satisfy the oxlint max-lines limit (400), hosting the host-side **run read introspection**
 * family (`DwfRunIntrospectionQueries` and their SQL). The public API is still exported from dwf-journal.ts, and
 * `SqliteDwfJournalStore` merely delegates.
 *
 * Same split as dwf-journal-artifacts.ts: these queries share a single db handle, with run/actor/node/event
 * read-only state, and each carries a long explanation of why this table is the source of data and why this order.
 * The engine `JournalStorePort` is not written to here — there is no writer here.
 */

import type { DatabaseSync } from "node:sqlite";
import type { NodeRecord, NodeRecordStatus, RunStatus, StoredEvent } from "@orvlet/dynamic-workflow";
import type { DwfArtifactItem, DwfArtifactItemsQuery } from "./dwf-journal-artifacts.js";
import {
  decodeEvent,
  decodeNode,
  decodeRunDetailRow,
  decodeRunListItem,
  decodeRunSessionListItem,
  type DwfEventRow,
  type DwfNodeRow,
  type DwfWorldNodeRow,
  type DwfRunDetailRow,
  type DwfRunListItem,
  type DwfRunMetadataRow,
  type DwfRunRow,
  type DwfRunSessionListItem,
  type DwfRunSessionRow,
  encodeRunStatusPredicate,
} from "./dwf-journal-codecs.js";

/** The result bag for {@link DwfRunIntrospectionQueries.listRuns}. */
export interface DwfListRunsQuery {
  /**
   * Project key. Exact literal value match against `dwf_run.cwd` (written and read as-is on both sides).
   *
   * **Optional**: When absent, no cwd filter is added, and the overall workflow run history spans every
   * project it was launched from (`workflows/runs`'s `scope: "global"` variant; the project-file variant still has a cwd, so behavior is unchanged).
   */
  cwd?: string;
  /**
   * The returned limit **must be provided**. System policy belongs to the caller (tools use [1, 50]); the storage layer does not guess
   * a default for it — an unbounded query is the one form that must not appear here.
   *
   * But **do not add your own cap here** (such as `Math.min(50, limit)`). Callers legitimately pass "limit + 1":
   * the run service takes one extra to determine `truncated` (rather than doing a count query). A hard cap of 50 would silently
   * swallow that extra row, so `truncated` would **never** be true at limit = 50 — and that is exactly the "there is more"
   * the user needs to know. The page is large, and no test would catch any other limit.
   */
  limit: number;
  /** Optional state subset. Absence is not filtering; an empty array means "match no state" (returns an empty page). */
  statuses?: readonly RunStatus[];
  /**
   * Optional run name (the literal value of `dwf_run.name`). The GUI relies on "workflow name" = run name being assigned to run history; filtering must be pushed into SQL rather than applied after paging.
   * Otherwise a high-frequency workflow pulls other workflows into the page, and the "last run" on the card is wrong.
   */
  name?: string;
}

/** The three `dwf_node` states (all `NodeRecordStatus` values, persisted under three keys). */
export interface DwfNodeStatusCounts {
  completed: number;
  failed: number;
  running: number;
}

/**
 * Host-side run introspection queries (`ListWorkflowRuns` / `GetWorkflowRun`), two read-only tools that source the data.
 *
 * Intentionally **not** widening the engine `JournalStorePort`, matching the argument of {@link SqliteDwfJournalStore.listNonTerminalRuns}:
 * the engine only reads a row by runId, never lists runs, never aggregates — adding these
 * query ports would require every journal implementation (including the engine-backed in-memory one) to implement what the engine does not do.
 *
 * Consumers can feature-detect (`typeof journal.listRuns === "function"`) to determine tool availability, so this interface is
 * **the only** signature source between host and adapter: if the signature is written in both places independently and they diverge, the result is a silent tool failure
 * "This session doesn't have the capability."
 */
export interface DwfRunIntrospectionQueries {
  countNodesByStatus(runId: string): DwfNodeStatusCounts;
  getRunRow(runId: string): DwfRunDetailRow | undefined;
  listArtifactItems(
    runId: string,
    artifactId: string,
    query: DwfArtifactItemsQuery,
  ): DwfArtifactItem[];
  listArtifactRows(runId: string): NodeRecord[];
  listRecentLogEvents(runId: string, limit: number): StoredEvent[];
  listRuns(query: DwfListRunsQuery): DwfRunListItem[];
  /**
   * Reads this run's world-read / world-run events in `order by id`, consistent with journal time. **Does not fetch
   * `result_json`**: this page is a list (op / args / state / time); the raw text is read differently (siteId, ordinal)—
   * 256 nodes per page, each with 256 KB of stdout; together that equals reading the whole journal into memory.
   */
  listWorldNodes(runId: string): DwfWorldNodeRow[];
}

/**
 * Runs are summarized by project (cwd), most recently updated first. Same rationale as {@link SqliteDwfJournalStore.listNonTerminalRuns}: the engine
 * never lists runs; this is a host request (`ListWorkflowRuns` tool), so don't add it to the engine port.
 *
 * cwd / statuses / ordered / limit are **all pushed down to SQL**: `dwf_run_cwd_idx`(0021) exists for this;
 * checking the index and limit in JS would waste resources. `cwd` is matched **literally**—the write side stores
 * `context.workingDirectory`, the read side checks the raw value; any one-sided path normalization would only create incompatibility.
 *
 * It is a narrow projection ({@link DwfRunListItem}, not carrying failure / result): the list doesn't show artifacts, but artifacts
 * can be large.
 */
export function listRuns(db: DatabaseSync, query: DwfListRunsQuery): DwfRunListItem[] {
  // An empty states array means "matches no state", not "no filtering": treating it as the latter is equivalent to "match any state".
  // Filters fail silently, and limit ≤ 0 makes the page empty (the `limit -1` full usage of listEvents).
  // Not applicable to this query—the surface is always at the boundaries.
  //
  // The lower bound is inclusive here, but the upper bound is not: callers may legitimately pass "tool surface limit" + 1; when probing for the cutoff, add one.
  // `Math.min(50, …)` would truncate when limit = 50, causing permanent absence. See {@link DwfListRunsQuery.limit}.
  if (query.statuses !== undefined && query.statuses.length === 0) return [];
  if (query.limit <= 0) return [];

  // A missing cwd is not filled in: the history of a global workflow spans all projects it has run in (global variants are not filtered by cwd).
  // given cwd The literal value corresponds, go dwf_run_cwd_idx, Behavior is literally unchanged.
  const cwdFilter = query.cwd === undefined ? "" : " and cwd = ?";
  // The logical state → The physical word ( stopped / errored Sharing Physics failed, rely on failure_json of code in SQL
  // It is clear; see dwf-journal-codecs.ts of encodeRunStatusPredicate).
  const statusPredicate =
    query.statuses === undefined ? undefined : encodeRunStatusPredicate(query.statuses);
  const statusFilter = statusPredicate === undefined ? "" : ` and ${statusPredicate.sql}`;
  const nameFilter = query.name === undefined ? "" : " and name = ?";
  const rows = db
    .prepare(
      `
      select
        id, parent_session_id, cwd, name, script_text, script_hash, tool_call_id,
        args_json, resumed_from, caps_max_concurrency,
        spent_tokens, status, failure_json, time_created, time_updated
      from dwf_run
      where 1 = 1${cwdFilter}${statusFilter}${nameFilter}
      order by time_updated desc
      limit ?
      `,
    )
    .all(
      ...(query.cwd === undefined ? [] : [query.cwd]),
      ...(statusPredicate?.params ?? []),
      ...(query.name === undefined ? [] : [query.name]),
      query.limit,
    ) as unknown as DwfRunMetadataRow[];
  return rows.map(decodeRunListItem);
}

/**
 * The individual run The full line + journal Time to stick.`getRun` back to `RunRecord` It doesn’t take time (the engine doesn’t care),
 * The details are to be reported createdAt / updatedAt, and **must be read directly journal** — the memory is given after the item is wiped
 * The false start time.
 */
export function getRunRow(db: DatabaseSync, runId: string): DwfRunDetailRow | undefined {
  const row = db.prepare("select * from dwf_run where id = ?").get(runId) as DwfRunRow | undefined;
  return row ? decodeRunDetailRow(row) : undefined;
}

/**
 * this run The nodes are status The number is counted SQL In detail, only three numbers, put it dwf_node The whole line
 * Re-read is a expensive version of the same answer (and the number of nodes is not guaranteed beyond the top).
 *
 * There are three key stages (the lack of node is 0): They are going to take them directly nodesObserved, The shortcut will put “no nodes yet”
 * becoming NaN. The dictionary is `NodeRecordStatus` the three values — `queued` it exists only in the event location, not falling.
 */
export function countNodesByStatus(db: DatabaseSync, runId: string): DwfNodeStatusCounts {
  const rows = db
    .prepare("select status, count(*) as total from dwf_node where run_id = ? group by status")
    .all(runId) as unknown as { status: NodeRecordStatus; total: number }[];
  const counts: DwfNodeStatusCounts = { running: 0, completed: 0, failed: 0 };
  for (const row of rows) counts[row.status] = Number(row.total);
  return counts;
}

/**
 * this run The Last N The line `log` The event is scheduled ( sequence Return to (Return)
 *
 * The law is `order by sequence desc limit ?` Again in JS In the reverse: a long run of dwf_event It is the greatest
 * A table, for a few edges, put the whole journal Reading in memory is the practice to eliminate the reason for the subpage existence. type filter is the same
 * Drop down — `type` this is the rest of this (payload_json there is also one).
 */
export function listRecentLogEvents(db: DatabaseSync, runId: string, limit: number): StoredEvent[] {
  if (limit <= 0) return [];
  const rows = db
    .prepare(
      "select * from dwf_event where run_id = ? and type = 'log' order by sequence desc limit ?",
    )
    .all(runId, limit) as unknown as DwfEventRow[];
  return rows.reverse().map(decodeEvent);
}

/**
 * Under the name of a father’s meeting run (Last updated before, the most limit The service host side
 * (`DynamicWorkflowRunPort.listRunsForSession` → UI Repeat the search after opening:`workflowRuns` Projects through the process are not alive, tool cards join
 * and Resume The availability of the button can only be restored from this table.
 *
 * and {@link SqliteDwfJournalStore.listNonTerminalRuns} The hosts are narrow, intentionally not entering the engine JournalStorePort.
 * No index needed: dwf_run rows per session are small (typically low single to double digits), making table scans acceptable;
 * If the level changes in the future, the index form should be (parent_session_id, time_updated).
 *
 * It is a short project ({@link DwfRunSessionListItem}): **no select `result_json`** — that is a script
 * The upper layer returns values, really without boundaries, and the list surface never shows the product.`failure_json` Instead, you have to take: session item
 * failureCode, and `resumable` The word is “ failed and code for Interrupted", Save it will make every one
 * was interrupted run They are silently counted as non-recoverable`RunRecord` It does not intend to take time.)
 */
export function listRunsByParentSession(
  db: DatabaseSync,
  parentSessionId: string,
  limit: number,
): DwfRunSessionListItem[] {
  const rows = db
    .prepare(
      `
      select
        id, parent_session_id, cwd, name, script_text, script_hash, tool_call_id,
        args_json, resumed_from, caps_max_concurrency,
        spent_tokens, status, failure_json, time_created, time_updated
      from dwf_run
      where parent_session_id = ?
      order by time_updated desc, id desc
      limit ?
      `,
    )
    .all(parentSessionId, Math.max(0, limit)) as unknown as DwfRunSessionRow[];
  return rows.map(decodeRunSessionListItem);
}

export function listWorldNodes(db: DatabaseSync, runId: string): DwfWorldNodeRow[] {
  const rows = db
    .prepare(
      `
      select
        run_id, site_id, ordinal, kind, actor_site_id, actor_ordinal, actor_seq, input_hash,
        status, error_json, stats_json, message_boundary, artifact_id, input_json,
        length(cast(result_json as blob)) as result_bytes,
        case when json_type(result_json) = 'array' then json_array_length(result_json) end
          as result_count,
        case when json_type(result_json) = 'object' then json_extract(result_json, '$.exitCode') end
          as exit_code,
        case when json_type(result_json) = 'object'
          then length(cast(json_extract(result_json, '$.stdout') as blob)) end as stdout_bytes,
        case when json_type(result_json) = 'object'
          then length(cast(json_extract(result_json, '$.stderr') as blob)) end as stderr_bytes,
        time_created, time_updated
      from dwf_node
      where run_id = ? and kind in ('world-read', 'world-run')
      order by id
      `,
    )
    .all(runId) as unknown as (Omit<DwfNodeRow, "id" | "result_json"> & {
    result_bytes: number | null;
    result_count: number | null;
    exit_code: number | null;
    stdout_bytes: number | null;
    stderr_bytes: number | null;
  })[];
  return rows.map((row) => {
    const record = decodeNode({ ...row, id: 0, result_json: null });
    return {
      ...record,
      timeCreated: row.time_created,
      timeUpdated: row.time_updated,
      ...(row.result_bytes === null ? {} : { resultBytes: row.result_bytes }),
      ...(row.result_count === null ? {} : { resultCount: row.result_count }),
      ...(typeof row.exit_code === "number" ? { exitCode: row.exit_code } : {}),
      ...(row.stdout_bytes === null ? {} : { stdoutBytes: row.stdout_bytes }),
      ...(row.stderr_bytes === null ? {} : { stderrBytes: row.stderr_bytes }),
    };
  });
}
