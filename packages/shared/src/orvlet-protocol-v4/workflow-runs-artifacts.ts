// ============================================================
// workflowRuns user artifact parts
// ============================================================
// Extracted from workflow-runs-reducer.ts (max-lines gate, the same precedent as workflow-runs-concurrency.ts):
// The reducer keeps only the switch; the rules for the three branches and the artifacts live here. Same discipline: pure function, no clock, no I/O.
//
// ⚠ Terminology: in this module, artifact means a script
// `artifact.*` is published to the **user**; the primary one is called by `resultPreview`
// `serializeWorkflowArtifact` (workflow-artifact.ts, where artifact has **another meaning**)
// — the engine-internal call to the model is the "Scripture Top Return Value".
//
// Each of the three rules has a key, the most important concept in this module:
//   artifact-published ⇒ upsert by **product id**. Re-publishing the same id creates a new version, which must overwrite the same card;
//                        and the two versions with the same id come from two different **site instances**, so here we cannot
//                        use nodes/actors/reports keyed by (siteId, ordinal).
//   artifact-failed    ⇒ the main command returns only a single line. A failure carries no id / type /
//                        version, and performs no upsert.
//   report(artifactId) ⇒ falls back to the (siteId, ordinal) key using the id of itemCount — it is one
//                        report, Identity is still report of identity.

import {
  WORKFLOW_ARTIFACT_LIMITS,
  type WorkflowRunArtifactKind,
  type WorkflowRunArtifactSummary,
} from "./workflow-artifacts.js";

/** 6 types of products. assigned not tested schema, So here you have a closed collection of readings. */
const ARTIFACT_KINDS: ReadonlySet<string> = new Set<WorkflowRunArtifactKind>([
  "file",
  "markdown",
  "chart",
  "table",
  "metrics",
  "board",
]);

/**
 * `artifact-published` in Hory: `ArtifactVersionRecord` → projected to **the latest version's data**.
 *
 * Omits `versions` / `spec` / `description` / `uri` / `sourcePath` / `publishedAt`: the snapshot is
 * a high-frequency state key; its reader only needs "which artifacts, now at which version, changed or not".
 * Query via `workflowRunArtifacts`; otherwise use `workflowRunArtifactRead` — the source of truth is always the journal.
 *
 * Absent `id` / `kind` / `version` are not shown (returned as undefined), only to keep the payload small: an unrecognized card type
 * cannot select a renderer or distinguish icons; the remaining fields may be present or entirely absent.
 */
export function workflowArtifactSummary(value: unknown): WorkflowRunArtifactSummary | undefined {
  if (!isPlainRecord(value)) return undefined;
  const id = nonEmptyString(value.id);
  const kind = nonEmptyString(value.kind);
  const version = value.version;
  if (id === undefined || kind === undefined || !ARTIFACT_KINDS.has(kind)) return undefined;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) return undefined;
  const title = nonEmptyString(value.title);
  const contentType = nonEmptyString(value.contentType);
  const bytes = value.bytes;
  return {
    id: id.slice(0, WORKFLOW_ARTIFACT_LIMITS.maxIdLength),
    kind: kind as WorkflowRunArtifactKind,
    ...(title === undefined
      ? {}
      : { title: title.slice(0, WORKFLOW_ARTIFACT_LIMITS.maxTitleLength) }),
    version: Math.min(version, WORKFLOW_ARTIFACT_LIMITS.maxVersions),
    ...(contentType === undefined ? {} : { contentType: contentType.slice(0, 128) }),
    ...(typeof bytes === "number" && Number.isInteger(bytes) && bytes >= 0 ? { bytes } : {}),
    ...(value.primary === true ? { primary: true as const } : {}),
  };
}

/**
 * by**Products id** upsert to the product table, and**Keeping a Terms `itemCount`**.
 *
 * This is the function and `upsertBoundedByInstance` The only substantial difference is the reason for its existence: the new version
 * No in the record `itemCount`(That is the label report It is not the fact that it is counted, it is not the time of publication, the whole replacement will be
 * A piece of data that is being fed is counted zero — update the signal to zero, and the label will no longer increase the number.
 *
 * Touch the word with the other three tables: refuse new articles, the previous articles are updated as usual.
 */
export function upsertBoundedByArtifactId(
  list: readonly WorkflowRunArtifactSummary[],
  entry: WorkflowRunArtifactSummary,
  limit: number,
): { list: WorkflowRunArtifactSummary[]; truncated: boolean } {
  const index = list.findIndex((item) => item.id === entry.id);
  if (index >= 0) {
    const previous = list[index]!;
    const next = [...list];
    next[index] = {
      ...entry,
      ...(previous.itemCount === undefined ? {} : { itemCount: previous.itemCount }),
    };
    return { list: next, truncated: false };
  }
  if (list.length >= limit) return { list: [...list], truncated: true };
  return { list: [...list, entry], truncated: false };
}

/**
 * One of them marked `report` Falling on a product: put it on id of `itemCount` Added to 1.
 *
 * This is not on the table id when**Ignoring the numbers**(Return to the original, the article is still as usual `reports`). Operating time is impossible
 * — `report(item, tag)` of tag it must first be declared as a pre-installed product, otherwise the engine failRun — so here is pure
 * Defence: When the incident is disordered or the load is missing, it is better to make less than one number than to make no one by air spec, Can’t rewrite the card.
 *
 * **The disappropriate direction of counting is intentional.** Go to the key (siteId, ordinal) from `reports` The table, and the table 64 The line
 * Rejected the new article — a tag that was re-established after the overworld report not recognizing yourself is re-installed, will be mostly once
 * The direction is because `itemCount` The duty is only**Update the signal**: Most of the times, the sign is made to be a single band `afterSequence`
 * increased quantity query, take back zero lines, harmless; a few times (e.g. change to"The superworld is no longer counting")It will put the line in 64 at one point
 * It is forever frozen, and that’s why this character exists `truncated` It is placed, and the reader knows `reports`
 * and `itemCount` It is all similar; the purpose**Authority**The number is journal, by `workflowRunArtifactData` The page is received.
 */
export function countTaggedReport(
  list: readonly WorkflowRunArtifactSummary[] | undefined,
  artifactId: string,
): WorkflowRunArtifactSummary[] | undefined {
  if (list === undefined) return undefined;
  const index = list.findIndex((item) => item.id === artifactId);
  // return undefined = **This key does not move**: The whole person does not write artifacts, And then I have repaid
  // The same by the same run The top, the top JSON More than immediately back null.
  if (index < 0) return undefined;
  const previous = list[index]!;
  const next = [...list];
  next[index] = { ...previous, itemCount: (previous.itemCount ?? 0) + 1 };
  return next;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
