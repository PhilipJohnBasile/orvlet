/**
 * Codec for `dwf_*` journal tables ↔ records.
 *
 * Record types are imported only via `import type` from @orvlet/dynamic-workflow: the port lives in the domain package,
 * and the SQLite store is only one of its adapters, so at runtime there is no dependency on the domain package.
 *
 * Decoding rule: an optional field is written as NULL only when the key is **not written** (not when undefined or null is written).
 * When testing a whole record with `toEqual`, optional fields absent from the input must remain absent in the output.
 */

import type {
  ActorRecord,
  AskStats,
  Caps,
  NodeKind,
  NodeRecord,
  NodeRecordStatus,
  ActorWorktree,
  PersonaSpec,
  RunEvent,
  RunRecord,
  RunSettlementRecord,
  RunStatus,
  StoredEvent,
  WorkflowErrorJson,
  WorldReadInput,
} from "@orvlet/dynamic-workflow";
import { decodeJson, encodeJson } from "../json.js";

/**
 * `dwf_run.status` **physical** vocabulary (set by migration 0019's CHECK; do not migrate). The logical vocabulary is the engine's
 * `RunStatus` (`errored` / `stopped`); the mapping between the two lives only in this file:
 *
 * | Logical                    | Physical status | failure_json                                        |
 * | -------------------------- | --------------- | --------------------------------------------------- |
 * | stopped{reason, error?}    | cancelled       | `{"stopReason": …, "error"?: WorkflowErrorJson}` (closed) |
 * | errored{error}             | failed          | WorkflowErrorJson as-is                             |
 * | completed/pending/running  | same name       | unchanged                                           |
 *
 * Decoding (history is free to fill back): `cancelled` → stopped, reason = the covered stopReason, absent (legacy) ⇒ `user`;
 * `failed` + code `Interrupted` → stopped(interrupted) (legacy orphaned); all other `failed` → errored.
 * Not exact: legacy cancelled with no reason are all interpreted as user (including TaskStop cancellations).
 */
export type DwfRunPhysicalStatus = "pending" | "running" | "completed" | "failed" | "cancelled";

type RunStopReason = NonNullable<RunRecord["stopReason"]>;

/**
 * `stopped` ↔ `failure_json` override (distinguished from WorkflowErrorJson by the `stopReason` key).
 * `supersededBy` and `stopReason: "superseded"` are written the same way—the override is a full rewrite, so it is zero-migration
 * and stays here.
 */
interface DwfStoppedEnvelope {
  stopReason: RunStopReason;
  supersededBy?: string;
  error?: WorkflowErrorJson;
}

/** Logical triple: state + reason (+ follow-up) + structured failure. */
interface DwfRunSettlementFields {
  status: RunStatus;
  stopReason?: RunStopReason;
  supersededBy?: string;
  failure?: WorkflowErrorJson;
}

const INTERRUPTED_CODE = "Interrupted";
// Allowlist for the override smell detector: with one value missing, the full override envelope cannot be decoded, so I am decomposing it to stopped(user).
const STOP_REASONS: ReadonlySet<string> = new Set([
  "user",
  "model",
  "provider",
  "interrupted",
  "superseded",
]);

/** Logical (plus payload) → physical encoding: the only entry point on the write side (shared by createRun / updateRunStatus). */
export function encodeRunSettlement(
  status: RunStatus,
  settlement?: Pick<RunSettlementRecord, "stopReason" | "supersededBy" | "failure">,
): { status: DwfRunPhysicalStatus; failureJson: string | null } {
  switch (status) {
    case "stopped": {
      const envelope: DwfStoppedEnvelope = { stopReason: settlement?.stopReason ?? "user" };
      if (settlement?.supersededBy !== undefined) envelope.supersededBy = settlement.supersededBy;
      if (settlement?.failure !== undefined) envelope.error = settlement.failure;
      return { status: "cancelled", failureJson: JSON.stringify(envelope) };
    }
    case "errored":
      return { status: "failed", failureJson: encodeJson(settlement?.failure) };
    case "completed":
      return { status: "completed", failureJson: encodeJson(settlement?.failure) };
    case "pending":
    case "running":
      return { status, failureJson: null };
  }
}

/** Physical value → logical triple; the only entry point on the read side (shared by full-record and partial reads). */
function decodeRunSettlement(
  status: DwfRunPhysicalStatus,
  failureJson: string | null,
): DwfRunSettlementFields {
  const raw = decodeJson<Record<string, unknown>>(failureJson);
  switch (status) {
    case "cancelled": {
      const fields: DwfRunSettlementFields = { status: "stopped", stopReason: "user" };
      if (raw !== undefined && isStoppedEnvelope(raw)) {
        fields.stopReason = raw.stopReason;
        if (typeof raw.supersededBy === "string" && raw.supersededBy.length > 0) {
          fields.supersededBy = raw.supersededBy;
        }
        if (raw.error !== undefined) fields.failure = raw.error;
      }
      return fields;
    }
    case "failed": {
      const failure = raw as WorkflowErrorJson | undefined;
      if (failure?.code === INTERRUPTED_CODE) {
        return { status: "stopped", stopReason: "interrupted", failure };
      }
      return failure === undefined ? { status: "errored" } : { status: "errored", failure };
    }
    case "completed": {
      const failure = raw as WorkflowErrorJson | undefined;
      return failure === undefined ? { status: "completed" } : { status: "completed", failure };
    }
    case "pending":
    case "running":
      return { status };
  }
}

function isStoppedEnvelope(
  value: Record<string, unknown>,
): value is DwfStoppedEnvelope & Record<string, unknown> {
  return typeof value.stopReason === "string" && STOP_REASONS.has(value.stopReason);
}

/**
 * Logical status filters → SQL vocabulary (`listRuns` statuses drop-down). `stopped` / `errored` share the physical-level
 * `failed` column value, relying on `failure_json` code to decide—use SQLite's `json_extract` to distinguish within SQL,
 * rather than fetching a page again (which would apply limit and truncation-error detection).
 */
export function encodeRunStatusPredicate(statuses: readonly RunStatus[]): {
  sql: string;
  params: string[];
} {
  const clauses: string[] = [];
  const params: string[] = [];
  for (const status of statuses) {
    switch (status) {
      case "stopped":
        clauses.push(
          "(status = 'cancelled' or (status = 'failed' and json_extract(failure_json, '$.code') = ?))",
        );
        params.push(INTERRUPTED_CODE);
        break;
      case "errored":
        clauses.push(
          "(status = 'failed' and coalesce(json_extract(failure_json, '$.code'), '') <> ?)",
        );
        params.push(INTERRUPTED_CODE);
        break;
      default:
        clauses.push("status = ?");
        params.push(status);
    }
  }
  return { sql: clauses.length === 0 ? "0" : `(${clauses.join(" or ")})`, params };
}

export interface DwfRunRow {
  args_json: string | null;
  caps_max_concurrency: number;
  cwd: string | null;
  failure_json: string | null;
  id: string;
  name: string | null;
  parent_session_id: string | null;
  result_json: string | null;
  /** amend-resume of lineage Indications (new migration added). narrow projections also select It is: see {@link DwfRunMetadataRow}. */
  resumed_from: string | null;
  script_hash: string | null;
  script_text: string | null;
  /** run grade token The Old Name (Old Name) budget_spent; The same number, just no longer called the budget). */
  spent_tokens: number;
  /** Physical Dictionary (see the screenshot of the file head); logical state by {@link decodeRunSettlement} and failure_json Together to dissolve. */
  status: DwfRunPhysicalStatus;
  time_created: number;
  time_updated: number;
  tool_call_id: string | null;
}

/**
 * dwf_run of**The data column**(It may not be large result_json). A question only select These columns:
 * One page 50 to take result_json Together dissolving it, it is equal to reading the whole library’s products into memory, and the list surface does not show it at all.
 *
 * Physical `failed` It may be errored also
 * may be stopped(interrupted), The logic status Only in connection failure_json It’s done; it’s a small structure
 * The object ( code + message + Closed), gradually dissolved no memory risk**not carrying** `failure` The field.
 *
 * The statement was tested
 * small JSON the bag, GUI the operating history of the center is to show
 * it — while failure / result it is the unlimited product line.
 *
 * `resumed_from` belongs to this layer (not a stored column): it is a short string, where absent means unmodified.
 * The decoding rule requires the list to be true select — lost it, in
 * the narrow query `row.resumed_from` will be undefined,
 * and NULL Go different branches, so the event brings one value to undefined The key.
 */
export type DwfRunMetadataRow = Omit<DwfRunRow, "result_json">;

/** journal Time on the side.`RunRecord` It does not intend to take time (the engine doesn’t care), but the reading page is to report created/updated. */
export interface DwfRunTimestamps {
  timeCreated: number;
  timeUpdated: number;
}

/**
 * A line of inquiries: run by data + time to stick,**Not included** failure / result.
 * The detail is its super collection, so list and get The two pages of reading can share the same set of labels and affiliation indications.
 */
export type DwfRunListItem = Omit<RunRecord, "failure" | "result"> & DwfRunTimestamps;

/** A line of detailed query: complete `RunRecord`(Included failure / result)+ Time to stick. */
export type DwfRunDetailRow = RunRecord & DwfRunTimestamps;

/**
 * Session line for enumeration query:{@link DwfRunListItem} + `failure`, **Still not included result**.
 *
 * Why not directly {@link DwfRunListItem}: Session Element`listRunsForSession` → `/dwf list`)
 * to report failureCode/failureMessage, and `resumable` The word is “ failed and code for
 * Interrupted" — saving it failure_json everyone will be interrupted run
 * all are classified as unrecoverable,
 * It was a silent wrong answer, not a few shows.
 *
 * Why not take result_json: That column is truly unlimited (the top layer of the script returns the value), and the list sheet never shows it
 * The product. failure_json The small structure ( code + message), There is no memory risk.
 */
export type DwfRunSessionRow = DwfRunMetadataRow;

/** {@link DwfRunSessionRow} the form of recording. */
export type DwfRunSessionListItem = DwfRunListItem & Pick<RunRecord, "failure">;

export interface DwfActorRow {
  id: number;
  name: string | null;
  ordinal: number;
  persona_json: string | null;
  resolved_model: string | null;
  /** Absent in databases before migration 0028. */
  worktree_json?: string | null;
  run_id: string;
  session_id: string | null;
  site_id: string;
  time_created: number;
  time_updated: number;
}

export interface DwfNodeRow {
  actor_ordinal: number | null;
  actor_seq: number | null;
  actor_site_id: string | null;
  /**
   * The user’s product id (Added new migrations).`kind = 'artifact'` The band it published / the product declared;
   * with label `kind = 'report'` The pre-made product that carries it. the rest of the action NULL.
   * ⚠ and `RunSettlement.artifact`(The scripture top return value) is not related.
   */
  artifact_id: string | null;
  error_json: string | null;
  id: number;
  input_hash: string;
  /** world-read / world-run There are boundaries `{op, args}`(Add new migrations; the rest of the lines and the old behavior NULL. */
  input_json: string | null;
  kind: NodeKind;
  /** ask After the settlement actor Session Message log The length ( count offset, Added new migrations). */
  message_boundary: number | null;
  ordinal: number;
  result_json: string | null;
  run_id: string;
  site_id: string;
  stats_json: string | null;
  status: NodeRecordStatus;
  time_created: number;
  time_updated: number;
}

/**
 * Workspace line for reading: world-read / world-run of
 * `NodeRecord` (**not included `result`**) — the original text is otherwise
 * (siteId, ordinal) the reading) + journal time to stick +
 * `result_json` byte length (reported as "size" in listings without parsing full JSON payload).
 */
export interface DwfWorldNodeRow extends Omit<NodeRecord, "result">, DwfRunTimestamps {
  /** `result_json` of UTF-8 The number of bytes; the lines are not yet settled or absent when the settlement fails. */
  resultBytes?: number;
  /**
   * The original is JSON The number of elements (`glob` The number of documents,`grep` The number of fate,`git.changedFiles` The number of routes).
   * by SQLite of JSON The function is calculated in the query and the original text itself does not come out of the library.
   */
  resultCount?: number;
  /** `world.run` In the aftermath of accounting `exitCode`; other op with unreserved absence. */
  exitCode?: number;
  /** `world.run` After the settlement `stdout` / `stderr` of UTF-8 The number of bits. */
  stdoutBytes?: number;
  stderrBytes?: number;
}

export interface DwfEventRow {
  id: number;
  payload_json: string;
  run_id: string;
  sequence: number;
  time_created: number;
  type: string;
}

/**
 * `result` Specific codes.`null` is legal ask The result (`ask<T | null>` I will return it,
 * and shared encodeJson the undefined and null compressed together SQL
 * NULL — so so `result: null`
 * The book will be read again"no result". Only here undefined Showing for SQL NULL.
 */
export function encodeResultJson(value: unknown): string | null {
  if (value === undefined) return null;
  const text = JSON.stringify(value);
  return text === undefined ? null : text;
}

/**
 * Decodes run metadata row into RunRecord fields, ensuring optional columns are omitted when NULL.
 */
function decodeRunMetadata(row: DwfRunMetadataRow): Omit<RunRecord, "failure" | "result"> {
  const caps: Caps = { maxConcurrency: row.caps_max_concurrency };

  const settlement = decodeRunSettlement(row.status, row.failure_json);
  const record: Omit<RunRecord, "failure" | "result"> = {
    runId: row.id,
    caps,
    spentTokens: row.spent_tokens,
    status: settlement.status,
  };
  if (settlement.stopReason !== undefined) record.stopReason = settlement.stopReason;
  if (settlement.supersededBy !== undefined) record.supersededBy = settlement.supersededBy;
  if (row.parent_session_id !== null) record.parentSessionId = row.parent_session_id;
  if (row.cwd !== null) record.cwd = row.cwd;
  // The previous introduction name for NULL (New column, not filling back: dissolved**The absence key**, Read this side according to the scripture first line.
  if (row.name !== null) record.name = row.name;
  // The line of the early stack has no value in this column ( NULL The absence, the absence, history run Read back as old.
  if (row.tool_call_id !== null) record.toolCallId = row.tool_call_id;
  if (row.script_text !== null) record.scriptText = row.script_text;
  if (row.script_hash !== null) record.scriptHash = row.script_hash;
  // Early storage lines, and each not modified run (Most of them are listed NULL: dissolved**The absence key**.
  // Used to determine whether this workflow run must rebuild the import cache.
  if (row.resumed_from !== null) record.resumedFrom = row.resumed_from;
  // The line of the early stack has no value in this column ( NULL Disappearance: Resolved**The absence key**rather than `{}`, Let ‘No Reality’
  // Preserves distinction between absent args and empty args {}; sandbox normalizes absence to {}.
  if (row.args_json !== null) record.args = JSON.parse(row.args_json) as Record<string, unknown>;
  return record;
}

export function decodeRun(row: DwfRunRow): RunRecord {
  const record: RunRecord = decodeRunMetadata(row);
  const { failure } = decodeRunSettlement(row.status, row.failure_json);
  if (failure !== undefined) record.failure = failure;
  // The line of early deposits has no value (column is new added, value is NULL): must be resolved**The absence key**, rather than undefined
  // Value or drop error, otherwise all history after upgrading run They cannot read back.`result: null` Going is the same JSON.parse
  // The path, therefore, is legal null The product appears in the record (and node of result_json The same agreement).
  if (row.result_json !== null) record.result = JSON.parse(row.result_json);
  return record;
}

/** Date of the event: data + Time to stick. */
export function decodeRunListItem(row: DwfRunMetadataRow): DwfRunListItem {
  return {
    ...decodeRunMetadata(row),
    timeCreated: row.time_created,
    timeUpdated: row.time_updated,
  };
}

/** Details: Full record + Time to stick. */
export function decodeRunDetailRow(row: DwfRunRow): DwfRunDetailRow {
  return { ...decodeRun(row), timeCreated: row.time_created, timeUpdated: row.time_updated };
}

/** Session mine convening: metadata + time to stick + failure (I don’t
 * understand result_json — that line was not select). */
export function decodeRunSessionListItem(row: DwfRunSessionRow): DwfRunSessionListItem {
  const item: DwfRunSessionListItem = decodeRunListItem(row);
  const { failure } = decodeRunSettlement(row.status, row.failure_json);
  if (failure !== undefined) item.failure = failure;
  return item;
}

export function decodeActor(row: DwfActorRow): ActorRecord {
  const record: ActorRecord = {
    runId: row.run_id,
    siteId: row.site_id,
    ordinal: row.ordinal,
  };
  if (row.name !== null) record.name = row.name;
  const persona = decodeJson<PersonaSpec>(row.persona_json);
  if (persona !== undefined) record.persona = persona;
  if (row.session_id !== null) record.sessionId = row.session_id;
  // The line to be listed before the introduction NULL: dissolved**The absence key**, History actor The records come back as old.
  if (row.resolved_model !== null) record.resolvedModel = row.resolved_model;
  const worktree = decodeJson<ActorWorktree>(row.worktree_json ?? null);
  if (
    worktree !== undefined &&
    typeof worktree?.path === "string" &&
    typeof worktree.branch === "string" &&
    typeof worktree.baseCommit === "string"
  ) {
    record.worktree = { path: worktree.path, branch: worktree.branch, baseCommit: worktree.baseCommit };
  }
  return record;
}

export function decodeNode(row: DwfNodeRow): NodeRecord {
  const record: NodeRecord = {
    runId: row.run_id,
    siteId: row.site_id,
    ordinal: row.ordinal,
    kind: row.kind,
    inputHash: row.input_hash,
    status: row.status,
  };
  if (row.actor_site_id !== null) record.actorSiteId = row.actor_site_id;
  if (row.actor_ordinal !== null) record.actorOrdinal = row.actor_ordinal;
  if (row.actor_seq !== null) record.actorSeq = row.actor_seq;
  if (row.result_json !== null) record.result = JSON.parse(row.result_json);
  const error = decodeJson<WorkflowErrorJson>(row.error_json);
  if (error !== undefined) record.error = error;
  const stats = decodeJson<AskStats>(row.stats_json);
  if (stats !== undefined) record.stats = stats;
  // Early loss, not ask Node, and not yet driver Supplementing the boundaries ask All of NULL → The absence key.
  // `0` is**Legal borders**(Copy of zero messages), so judgment must be `!== null` Not the true judgment.
  if (row.message_boundary !== null) record.messageBoundary = row.message_boundary;
  // Early stock lines, and each item not either product lines or without label report / ask / world-* All is NULL
  // Omit property rather than setting undefined, preventing schema validation failures.
  if (row.artifact_id !== null) record.artifactId = row.artifact_id;
  // 0030 The previous, and ask / report / artifact All is NULL → The missing key (read the page according to this back to the static label).
  const input = decodeJson<WorldReadInput>(row.input_json);
  if (input !== undefined) record.input = input;
  return record;
}

export function decodeEvent(row: DwfEventRow): StoredEvent {
  return {
    sequence: row.sequence,
    event: JSON.parse(row.payload_json) as RunEvent,
    // The only clock in the event journal: the age of the journal, the subsidiary
    // The moment of the last action is counted from it 0019 It is permanent, so it is unconditionally written here.
    timeCreated: row.time_created,
  };
}
