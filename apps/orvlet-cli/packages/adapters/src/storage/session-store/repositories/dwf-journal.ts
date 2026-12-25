/**
 * SQLite implementation of `JournalStorePort` (the dwf_* tables).
 *
 * The port is synchronous, and storage fits node:sqlite's DatabaseSync well—that is why the engine does not have to
 * introduce a separate persistence gap, and replay determinism is not affected by storage.
 *
 * Dependency direction with @orvlet/dynamic-workflow: only `import type`. The port belongs to the domain pack; this file is its
 * adapter; no runtime value is needed from the domain (`implements` is erased at compile time).
 *
 * Business logic is not on the port side: it must be combined with the session atomic driver's use of `begin immediate`.
 */

import type { DatabaseSync } from "node:sqlite";
import type {
  ActorRecord,
  JournalStorePort,
  ListEventsOptions,
  NodeRecord,
  RunEvent,
  RunRecord,
  RunSettlementRecord,
  RunStatus,
  StoredEvent,
} from "@orvlet/dynamic-workflow";
import { encodeJson } from "../json.js";
// The implementation is read from one module: it is just one db handle, with run/actor/node/event read/write state not shared,
// And its two queries each carry a long explanation of "why this data source, this order, this tag."
import {
  listArtifactItems,
  listArtifactRows,
  type DwfArtifactItem,
  type DwfArtifactItemsQuery,
} from "./dwf-journal-artifacts.js";
import {
  decodeActor,
  decodeEvent,
  decodeNode,
  decodeRun,
  encodeResultJson,
  encodeRunSettlement,
  type DwfActorRow,
  type DwfEventRow,
  type DwfNodeRow,
  type DwfWorldNodeRow,
  type DwfRunDetailRow,
  type DwfRunListItem,
  type DwfRunRow,
  type DwfRunSessionListItem,
} from "./dwf-journal-codecs.js";
import {
  countNodesByStatus,
  getRunRow,
  listRecentLogEvents,
  listRuns,
  listRunsByParentSession,
  listWorldNodes,
  type DwfListRunsQuery,
  type DwfNodeStatusCounts,
  type DwfRunIntrospectionQueries,
} from "./dwf-journal-introspection.js";

export type { DwfArtifactItem, DwfArtifactItemsQuery } from "./dwf-journal-artifacts.js";
// run internal reads (DwfRunIntrospectionQueries and their SQL) live in dwf-journal-introspection.ts
// (max-lines) the type is still exported from this file, so importers do not need to change the path.
export type {
  DwfListRunsQuery,
  DwfNodeStatusCounts,
  DwfRunIntrospectionQueries,
} from "./dwf-journal-introspection.js";

class SqliteDwfJournalStore implements JournalStorePort, DwfRunIntrospectionQueries {
  constructor(private readonly db: DatabaseSync) {}

  createRun(record: RunRecord): void {
    const now = Date.now();
    // Logical → physical mapping (zero-migration terminal code; see the header of dwf-journal-codecs.ts).
    const settlement = encodeRunSettlement(record.status, record);
    try {
      this.db
        .prepare(
          `
          insert into dwf_run (
            id, parent_session_id, cwd, name, script_text, script_hash, tool_call_id,
            args_json, resumed_from, caps_max_concurrency,
            spent_tokens, status, failure_json, result_json, time_created, time_updated
          ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `,
        )
        .run(
          record.runId,
          record.parentSessionId ?? null,
          record.cwd ?? null,
          // name and scriptText / cwd follow the same metadata path: written only at run construction time, since nothing
          // writes to it (updateRunStatus does not deliberately include this column).
          record.name ?? null,
          record.scriptText ?? null,
          record.scriptHash ?? null,
          record.toolCallId ?? null,
          // The scriptText that actually participates follows the same metadata path: written only at run construction time, since no writer
          // touches it—resume must re-read the one that was approved.
          encodeJson(record.args),
          // lineage also belongs to this write-once metadata path: modified means supersede, and the front-end driver never touches it
          // "Born" runs: only "built" runs can be written at this moment.
          record.resumedFrom ?? null,
          record.caps.maxConcurrency,
          record.spentTokens,
          settlement.status,
          settlement.failureJson,
          encodeResultJson(record.result),
          now,
          now,
        );
    } catch (error) {
      // A duplicate run is a contract error by the caller, worth a directly readable message; other failures (FK, disk, limit) surface the original error.
      if (this.getRun(record.runId) !== undefined) {
        throw new Error(`dwf journal: run already exists: ${record.runId}`, { cause: error });
      }
      throw error;
    }
  }

  getRun(runId: string): RunRecord | undefined {
    const row = this.db.prepare("select * from dwf_run where id = ?").get(runId) as
      | DwfRunRow
      | undefined;
    return row ? decodeRun(row) : undefined;
  }

  updateRunStatus(runId: string, status: RunStatus, settlement?: RunSettlementRecord): void {
    const now = Date.now();
    // Unfinished = none settlement: resume the run Turn back running It has to be cleaned out of the past life failure_json /
    // result_json — the engine resume the branch does not contain a billing
    // bag, the missing key = the ultimate meaning of “not touch” will make
    // the orphan shaken
    // Written by Interrupted Failure and running Controversy settlement bag (not end-to-end but carrying) failure/result)
    // The same processing is made in the same way (contract test, two achieved the same meaning).
    if (status === "pending" || status === "running") {
      const { changes } = this.db
        .prepare(
          `
          update dwf_run set
            status = ?,
            failure_json = null,
            result_json = null,
            time_updated = ?
          where id = ?
          `,
        )
        .run(status, now, runId);
      this.assertRunTouched(changes, runId);
      return;
    }
    // End and Product**A Writing**: Divided two UPDATE It will open the collapse window and create it completed but result_json
    // for the empty.” run — it is 0020 this list will be covered by the loss
    // category.
    //
    // `failure_json` is completely rewritten (no coalesce). If an orphaned run was marked
    // failed/interrupted and the engine later reaches completion, coalesce would leave stale
    // failure state while marking the run complete.
    // Failed**All the truth**: stopped and the cover, errored Write its own failure (the absence is NULL, That is the truth,
    // completed Writing NULL.
    //
    // `result_json` retain coalesce: The term “existence” means ‘existence’ = Not touching (contract use example) keeps an
    // already-settled artifact when a later write omits it"), Repeated settlement without a product should not be deleted.
    const encoded = encodeRunSettlement(status, settlement);
    const { changes } = this.db
      .prepare(
        `
        update dwf_run set
          status = ?,
          failure_json = ?,
          result_json = coalesce(?, result_json),
          time_updated = ?
        where id = ?
        `,
      )
      .run(encoded.status, encoded.failureJson, encodeResultJson(settlement?.result), now, runId);
    this.assertRunTouched(changes, runId);
  }

  updateRunUsage(runId: string, spentTokens: number): void {
    const { changes } = this.db
      .prepare("update dwf_run set spent_tokens = ?, time_updated = ? where id = ?")
      .run(spentTokens, Date.now(), runId);
    this.assertRunTouched(changes, runId);
  }

  /**
   * A father named Session**Unfinished**of run. Not intentionally `JournalStorePort` Go: Engines are never looked for by the father session
   * run, this query serves only to the host side of the orphans — a process
   * was killed run will stop forever `running`,
   * Next time with session app The structure is shrinking it (`bootstrap/src/app/dynamic-workflow-run-service.ts`,
   * This method is used according to the ability to detect).
   *
   * This method only comes out SQL: The final group is here**Indicate friendly pre-section**, The authority remains service After it gets the record
   * and repeat the final order.) `parent_session_id` must be subject to
   * conditions — not taking it cleaning will take the same process brothers
   * session**is flying**of run The same death (the same sqlite, their own separate memory registration). SQL of `= ?` Nature does not match
   * `NULL`, So the absence of the father session does not belong to any session, nor will it be encountered at any time.
   */
  listNonTerminalRuns(parentSessionId: string): RunRecord[] {
    // The physical end ( failed / cancelled It is logic errored / stopped The shape of the shape, not moving).
    const rows = this.db
      .prepare(
        `
        select * from dwf_run
        where parent_session_id = ?
          and status not in ('completed', 'failed', 'cancelled')
        order by id
        `,
      )
      .all(parentSessionId) as unknown as DwfRunRow[];
    return rows.map(decodeRun);
  }

  // ---- The host side run Internal reading: SQL Living with arguments dwf-journal-introspection.ts, Here we are only committed.

  listRuns(query: DwfListRunsQuery): DwfRunListItem[] {
    return listRuns(this.db, query);
  }

  getRunRow(runId: string): DwfRunDetailRow | undefined {
    return getRunRow(this.db, runId);
  }

  countNodesByStatus(runId: string): DwfNodeStatusCounts {
    return countNodesByStatus(this.db, runId);
  }

  listRecentLogEvents(runId: string, limit: number): StoredEvent[] {
    return listRecentLogEvents(this.db, runId, limit);
  }

  listRunsByParentSession(parentSessionId: string, limit: number): DwfRunSessionListItem[] {
    return listRunsByParentSession(this.db, parentSessionId, limit);
  }


  putActor(record: ActorRecord): void {
    const now = Date.now();
    this.db
      .prepare(
        `
        insert into dwf_actor (
          run_id, site_id, ordinal, name, persona_json, session_id, resolved_model,
          worktree_json, time_created, time_updated
        ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        on conflict(run_id, site_id, ordinal) do update set
          name = excluded.name,
          persona_json = excluded.persona_json,
          session_id = excluded.session_id,
          resolved_model = excluded.resolved_model,
          worktree_json = excluded.worktree_json,
          time_updated = excluded.time_updated
        `,
      )
      .run(
        record.runId,
        record.siteId,
        record.ordinal,
        record.name ?? null,
        encodeJson(record.persona),
        record.sessionId ?? null,
        record.resolvedModel ?? null,
        record.worktree === undefined ? null : encodeJson(record.worktree),
        now,
        now,
      );
  }

  getActor(runId: string, siteId: string, ordinal: number): ActorRecord | undefined {
    const row = this.db
      .prepare("select * from dwf_actor where run_id = ? and site_id = ? and ordinal = ?")
      .get(runId, siteId, ordinal) as DwfActorRow | undefined;
    return row ? decodeActor(row) : undefined;
  }

  listActors(runId: string): ActorRecord[] {
    const rows = this.db
      .prepare("select * from dwf_actor where run_id = ? order by id")
      .all(runId) as unknown as DwfActorRow[];
    return rows.map(decodeActor);
  }

  putNode(record: NodeRecord): void {
    // Access to ( running)→ The settlement → Statistics are the same upsert, The key is (run_id, site_id, ordinal).
    const now = Date.now();
    this.db
      .prepare(
        `
        insert into dwf_node (
          run_id, site_id, ordinal, kind, actor_site_id, actor_ordinal, actor_seq,
          input_hash, status, result_json, error_json, stats_json, message_boundary,
          artifact_id, input_json, time_created, time_updated
        ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        on conflict(run_id, site_id, ordinal) do update set
          kind = excluded.kind,
          actor_site_id = excluded.actor_site_id,
          actor_ordinal = excluded.actor_ordinal,
          actor_seq = excluded.actor_seq,
          input_hash = excluded.input_hash,
          status = excluded.status,
          result_json = excluded.result_json,
          error_json = excluded.error_json,
          stats_json = excluded.stats_json,
          message_boundary = excluded.message_boundary,
          artifact_id = excluded.artifact_id,
          input_json = excluded.input_json,
          time_updated = excluded.time_updated
        `,
      )
      .run(
        record.runId,
        record.siteId,
        record.ordinal,
        record.kind,
        record.actorSiteId ?? null,
        record.actorOrdinal ?? null,
        record.actorSeq ?? null,
        record.inputHash,
        record.status,
        encodeResultJson(record.result),
        encodeJson(record.error),
        encodeJson(record.stats),
        // and stats_json The Countries driver Add to line: upsert The whole is replaced, so the add-on must first getNode
        // Then put the entire record on and rewrite it (the contract test holds this read-rewrite form).
        record.messageBoundary ?? null,
        // Products id and kind The Companion**The engine has two times written**The Identity (Access) running with the settlement
        // completed/failed It is written the same id): upsert The whole is replaced, so less than once it is worth writing
        // Because upsert replaces the row entirely, omitting artifactId on settlement would wipe out recorded artifacts.
        record.artifactId ?? null,
        // 0030: bounded input, kind, and artifact_id are written on both entry and settlement; upsert replaces the row,
        // Once the access is recorded op / args Remove back NULL.
        encodeJson(record.input),
        now,
        now,
      );
  }

  getNode(runId: string, siteId: string, ordinal: number): NodeRecord | undefined {
    const row = this.db
      .prepare("select * from dwf_node where run_id = ? and site_id = ? and ordinal = ?")
      .get(runId, siteId, ordinal) as DwfNodeRow | undefined;
    return row ? decodeNode(row) : undefined;
  }

  listNodes(runId: string): NodeRecord[] {
    const rows = this.db
      .prepare("select * from dwf_node where run_id = ? order by id")
      .all(runId) as unknown as DwfNodeRow[];
    return rows.map(decodeNode);
  }

  listArtifactRows(runId: string): NodeRecord[] {
    return listArtifactRows(this.db, runId);
  }

  listWorldNodes(runId: string): DwfWorldNodeRow[] {
    return listWorldNodes(this.db, runId);
  }

  listArtifactItems(
    runId: string,
    artifactId: string,
    query: DwfArtifactItemsQuery,
  ): DwfArtifactItem[] {
    return listArtifactItems(this.db, runId, artifactId, query);
  }

  appendEvent(runId: string, event: RunEvent): StoredEvent {
    // Write in time_created The moment to return to the calling party: read this line back decodeEvent Give the same number,
    // Using the same timestamp for insertion and return ensures memory matches database reads.
    const timeCreated = Date.now();
    // Serious number allocation and writing must be the same phrase: MAX(sequence)+1 Learn one and a few times, and it will be a process
    // (WAL down orvlet allow many Agent Repeat sequence numbers between the same library) compete.
    const row = this.db
      .prepare(
        `
        insert into dwf_event (run_id, sequence, type, payload_json, time_created)
        values (
          ?,
          coalesce((select max(sequence) + 1 from dwf_event where run_id = ?), 0),
          ?, ?, ?
        )
        returning sequence
        `,
      )
      .get(runId, runId, event.type, JSON.stringify(event), timeCreated) as
      | Pick<DwfEventRow, "sequence">
      | undefined;
    if (row === undefined) {
      throw new Error(`dwf journal: event insert returned no sequence for run: ${runId}`);
    }
    return { sequence: row.sequence, event, timeCreated };
  }

  listEvents(runId: string, opts?: ListEventsOptions): StoredEvent[] {
    // cursor and limit All down SQL: Take the full amount of the piece again, equal to each double page to the whole piece journal
    // Read in memory — the reason for the page exists is not to do so. cursor
    // the word is "strictly greater than" (memory is accomplished).
    const after = opts?.afterSequence;
    const limit = opts?.limit;
    const where = after === undefined ? "run_id = ?" : "run_id = ? and sequence > ?";
    const params: Array<string | number> = after === undefined ? [runId] : [runId, after];
    // `limit -1` is SQLite of"Unlimited"Writing, therefore, is a shortage and a lack of clarity limit Sharing the same word form.
    const rows = this.db
      .prepare(`select * from dwf_event where ${where} order by sequence limit ?`)
      .all(...params, limit === undefined ? -1 : Math.max(0, limit)) as unknown as DwfEventRow[];
    return rows.map(decodeEvent);
  }

  /** UPDATE influence 0 and then "unknown run" — SQLite there is no mistake,
   * it must be clearly detected and failed. */
  private assertRunTouched(changes: number | bigint, runId: string): void {
    if (Number(changes) === 0) throw new Error(`dwf journal: unknown run: ${runId}`);
  }
}

/** There is already session Open one in the box dwf journal View of the table; migration `0019_dwf_journal` to establish. */
export function createDwfJournalStore(db: DatabaseSync): JournalStorePort {
  return new SqliteDwfJournalStore(db);
}
