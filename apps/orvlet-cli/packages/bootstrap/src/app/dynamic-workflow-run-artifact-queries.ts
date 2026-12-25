// ============================================================
// The user-facing product journal is read via DynamicWorkflowRunPort (the three product methods share the port internals).
// ============================================================
//
// ⚠ Note: here artifact refers to a script `artifact.*` exposed to the **user**, not inside the engine.
// `RunSettlement.artifact` (the script side inverts the value).

import type { DwfArtifactItem, DwfRunIntrospectionQueries } from "@orvlet/adapters/storage";
import type { DynamicWorkflowRunArtifactItem } from "@orvlet/contracts";
import type { JournalStorePort, NodeRecord } from "@orvlet/dynamic-workflow";

/**
 * The only source for reading the product journal is the adapters' {@link DwfRunIntrospectionQueries}
 * (`import type`, zero runtime dependency—the same reasoning as `DynamicWorkflowIntrospectableJournal`:
 * neither is part of the engine's {@link JournalStorePort} (the engine never surfaces the product or connects to the event table),
 * so it can only be detected by capability).
 */
interface ArtifactReadableJournal
  extends JournalStorePort, Pick<DwfRunIntrospectionQueries, "listArtifactItems" | "listArtifactRows"> {}

/**
 * The journal reads the product. **It is intentionally a `supportsRunIntrospection` sibling, not expanded into six.**
 *
 * The four methods (listRuns / getRunRow / countNodesByStatus / listRecentLogEvents) form one capability:
 * The list needs one, the details need the other three; missing any one would degrade the whole, and **later** the second capability can grow.
 * They do not depend on each other—only the first four journal methods (in the old adapter's dist; only the internal test replacement should be implemented
 * to keep running `ListWorkflowRuns` / `GetWorkflowRun`, just without providing products). Grouping them into one detection
 * would make such a journal's two previously working tools silently disappear, and the symptoms would be very distant.
 */
export function supportsArtifactReads(journal: JournalStorePort): journal is ArtifactReadableJournal {
  const candidate = journal as Partial<DwfRunIntrospectionQueries>;
  return (
    typeof candidate.listArtifactItems === "function" &&
    typeof candidate.listArtifactRows === "function"
  );
}

/**
 * Feed for some product `report` entries, ordered by journal sequence.
 *
 * The storage layer **accurately** enforces the limit and never decides `hasMore` itself—that is
 * the caller's job (`limit+1`). Getting an empty page from the cursor is not an error but
 * a normal end of pagination, not an exception.
 */
export function listArtifactItemsFrom(
  journal: JournalStorePort,
  runId: string,
  artifactId: string,
  page: { afterSequence?: number; limit: number },
): DynamicWorkflowRunArtifactItem[] {
  if (!supportsArtifactReads(journal)) return [];
  const rows = journal.listArtifactItems(runId, artifactId, {
    ...(page.afterSequence === undefined ? {} : { afterSequence: page.afterSequence }),
    limit: page.limit,
  });
  return rows.map(toArtifactItem);
}

/**
 * One storage row → one port row, field-to-field mapping; intentionally **do not pre-serialize**: the pure label function should resolve a value by field
 * path (`ChartSpec.x.field` form, e.g. "timing.after"); it cannot consume pretty JSON text.
 * The item pipeline already enforces `REPORT_CAPS.maxItemSerializedBytes` (32KB), so there is a bound and no need to layer another one.
 */
function toArtifactItem(row: DwfArtifactItem): DynamicWorkflowRunArtifactItem {
  return {
    sequence: row.sequence,
    siteId: row.siteId,
    ordinal: row.ordinal,
    item: row.item,
  };
}

/**
 * A one-line artifact product identified by node id.
 *
 * Prefer reading the `dwf_node.artifact_id` column (the column with the index added in the new migration); fall back to `id` in the record.
 * Both are written by the same engine's putNode and are equal, but old rows with NULL should not make the whole table unreadable.
 */
export function artifactRowId(row: NodeRecord): string | undefined {
  if (typeof row.artifactId === "string" && row.artifactId.length > 0) return row.artifactId;
  const record = row.result;
  if (record === null || typeof record !== "object" || Array.isArray(record)) return undefined;
  const id = (record as Record<string, unknown>).id;
  return typeof id === "string" && id.length > 0 ? id : undefined;
}
