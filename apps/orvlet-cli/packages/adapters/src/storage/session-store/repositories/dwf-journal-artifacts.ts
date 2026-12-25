/**
 * User-facing **artifacts** read by the two hosts.
 *
 * ⚠ The artifact here is a script's **published-to-user** delivery document (documents / markdown / pre-set signature), not
 * `RunSettlement.artifact` (the script's upper-layer return value).
 *
 * Why it lives **outside** `JournalStorePort`: same argument as `listRuns` — the engine only
 * walks that single `listNodes` ordinal chain, never asking "what artifacts does this run have?" or "what items has a signature received?"
 * Adding them to the port's fields is equivalent to requiring every journal implementation (including the engine's self-contained memory implementation) to be one
 * that the engine does not do, while what the consumer can detect (`typeof journal.listArtifactRows === "function"`)
 * The only source of the signature is the readable `DwfRunIntrospectionQueries`.
 *
 * Why it lives **outside** dwf-journal.ts: two requests share only one db handle (with run/actor/node/event
 * read/write state), and each has a large section of reasoning: "why this table is the source of numbers, why this order is the way it is."
 * and the same division as dwf-journal-codecs.ts.
 */

import type { DatabaseSync } from "node:sqlite";
import type { NodeRecord } from "@orvlet/dynamic-workflow";
import { decodeNode, type DwfEventRow, type DwfNodeRow } from "./dwf-journal-codecs.js";

/** {@link listArtifactItems} page cursor (position) = journal sequence. */
export interface DwfArtifactItemsQuery {
  /**
   * Only returns items whose sequence is **strictly greater than** that value. The marker is "the last read sequence", not the count,
   * same wording as `listEvents`—the hook's marker is the position it has already used.
   */
  afterSequence?: number;
  /**
   * The maximum page size, **required**. The storage layer does not guess a default for the caller: an unbounded count query is the only form that should not exist here.
   *
   * But **do not add a cap here** (such as `Math.min(500, limit)`). Callers legitimately pass `limit + 1`
   * to determine `hasMore` (that page is not fetched — a hard cap quietly swallows the detection row, so `hasMore` would
   * rightly be permanently absent at the maximum limit; and `DwfListRunsQuery.limit` makes the same argument for discovery.
   */
  limit: number;
}

/**
 * A feed for the pre-made product `report` article, **positioned by journal `sequence`**.
 *
 * Why the key is `sequence` rather than `(siteId, ordinal)`: the UI appends journal entries by increasing
 * `sequence` (`afterSequence`, the form used in incident investigation), and `dwf_node`'s site coordinates still follow behind—
 * the animation discovery requires a React key that is stable across weights, while `sequence` coordinates satisfy that.
 */
export interface DwfArtifactItem {
  /** The original (optional) JSON value of the reported item; `REPORT_CAPS` guarantees a limit on the write side. */
  item: unknown;
  ordinal: number;
  sequence: number;
  siteId: string;
}

/**
 * **Artifacts** for this run (`kind = 'artifact'`), after the run ends (`order by id`).
 *
 * one row = one version (a new `id` is a new row, preserving history), so callers group by `artifactId`,
 * and order versions from each row's `result` (`ArtifactVersionRecord`) by **insertion order**, rather than
 * `order by artifact_id, ordinal`: the first version's starting point is the same, and the natural continuity of
 * `id` values is just a coincidence—placing the display order on it means a script published by mistake will make the versions look unordered.
 *
 * The same goes for a publication failure in the result (`status: "failed"` + `error`): treating it as though the publication did not happen
 * would be equivalent to making a user-visible failure vanish on every surface.
 */
export function listArtifactRows(db: DatabaseSync, runId: string): NodeRecord[] {
  const rows = db
    .prepare("select * from dwf_node where run_id = ? and kind = 'artifact' order by id")
    .all(runId) as unknown as DwfNodeRow[];
  return rows.map(decodeNode);
}

/**
 * Feed for some product `report` articles, upgrading the page by journal `sequence` (the label's page number).
 *
 * The source is **dwf_event rather than dwf_node**, although both tables contain the same label report. Reasons for the choice:
 * the UI appends the event journal by increasing `sequence`, and dwf_node has no such sequence, only one
 * composite (siteId, ordinal) coordinate—faking a total order on it is equivalent to creating a second set of logical identifiers for the same data.
 * So `json_extract(payload_json, '$.artifactId') = ?` was chosen; `dwf_event_artifact_idx`
 * (the expression index from 0029) is exactly this form.
 *
 * `type = 'report'` is also a condition: `type` filters for downstream—other events that carry
 * `artifactId` (currently only `artifact-published`, which embeds
 * `artifact.id` rather than top-level `artifactId`, but may change in the future) would be mixed into the report data flow.
 *
 * Non-report rows are naturally excluded: their payload has no `artifactId` key, so `json_extract`
 * returns NULL, while SQL's `= ?` does not match NULL.
 */
export function listArtifactItems(
  db: DatabaseSync,
  runId: string,
  artifactId: string,
  query: DwfArtifactItemsQuery,
): DwfArtifactItem[] {
  // limit ≤ 0 makes the page empty (`listEvents`'s general `limit -1` convention does not apply to this query—the sentinel
  // The floor is here, the ceiling is not: see {@link DwfArtifactItemsQuery}.limit.
  if (query.limit <= 0) return [];
  const after = query.afterSequence;
  const cursor = after === undefined ? "" : " and sequence > ?";
  const rows = db
    .prepare(
      `
      select sequence, payload_json from dwf_event
      where run_id = ?
        and type = 'report'
        and json_extract(payload_json, '$.artifactId') = ?${cursor}
      order by sequence
      limit ?
      `,
    )
    .all(
      runId,
      artifactId,
      ...(after === undefined ? [] : [after]),
      query.limit,
    ) as unknown as Pick<DwfEventRow, "payload_json" | "sequence">[];
  return rows.map((row) => {
    // payload It is being appendEvent as originally stringify of `RunEvent`, This is the short form and
    // `{ type: "report"; instance: InstanceRef; item: unknown; artifactId?: string }` The same source.
    const payload = JSON.parse(row.payload_json) as {
      instance: { ordinal: number; siteId: string };
      item: unknown;
    };
    return {
      sequence: row.sequence,
      siteId: payload.instance.siteId,
      ordinal: payload.instance.ordinal,
      item: payload.item,
    };
  });
}
