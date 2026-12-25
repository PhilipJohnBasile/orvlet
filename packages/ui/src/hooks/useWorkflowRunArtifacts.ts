import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  WorkflowRunArtifact,
  WorkflowRunArtifactKind,
  WorkflowRunArtifactSummary,
  WorkflowRunArtifactVersion,
} from "@orvlet/shared/orvlet-protocol-v4";
import { orderArtifactsPrimaryFirst } from "@/app-shell/workflow-artifacts/artifactPresentation.js";
import { logger } from "@/logger.js";
import { useV4Conversation } from "@/v4/V4ConversationContext.js";

/**
 * ⚠ Terminology: the artifact in this module is
 * **the product that the script's `artifact.*` publishes to the user's view**, not the same term as the "script top-level return value" inside the engine.
 */

/**
 * A combined view of an artifact: live projections (**fresh data**) plus the journal (**full data**: version history and spec).
 *
 * The two sources complement each other, so this type combines them rather than choosing one:
 * - The live projection (`workflowRuns[].artifacts`) intentionally carries only the latest version's metadata—it is a high-frequency state key,
 *   and adding the spec with all versions would make every item repeat data that never changes;
 * - The journal carries `versions` and `spec`, but **it cannot render a spec without a prefix**,
 *   so even when a run is still live it must be checked once in the journal.
 */
export interface WorkflowRunArtifactView {
  id: string;
  kind: WorkflowRunArtifactKind;
  title?: string;
  description?: string;
  contentType?: string;
  /** The byte count of the latest version (only available when content is present). */
  bytes?: number;
  /** Workspace-relative raw path (present only for `file`) — rendered as "on workspace" by resolving it. */
  sourcePath?: string;
  /** The latest version. */
  version: number;
  /** After a version upgrade, when the journal (old CLI / read failure) lacks the full key, the version ladder degrades to only the latest version. */
  versions?: readonly WorkflowRunArtifactVersion[];
  /** Pre-signed signal spec; when the journal query also finds nothing, the card returns "cannot read details". */
  spec?: unknown;
  /** Number of label reports hitting this id — the signals hook's **update signal**. */
  itemCount: number;
  /** Run delivery; the two sources each carry it. */
  primary?: true;
}

interface WorkflowRunArtifactsViewState {
  artifacts: readonly WorkflowRunArtifactView[];
  /**
   * The data's **primary** source. `live` = the run is still live (in this case the journal only fills in spec / versions);
   * `journal` = cold or recovered run; the full list is read from the journal.
   *
   * It's not "Have you checked the journal?" — both cases will be checked — instead, give the reader and the test an observable
   * judgment: this list follows whether the run is re-read in real time or later read from the journal.
   */
  source: "live" | "journal";
  loading: boolean;
  /** The capability does not support artifact queries (old CLI): artifact contents can still be listed, but the preset tables cannot be rendered. */
  unavailable: boolean;
  error: string | null;
  /**
   * This list is **complete**: either from live projection (its upper bound of 32 = the per-run limit, so it is never truncated), or
   * the journal card is complete according to whether it writes `+N` numbers or omits them — the load disclosure is about **the load**
   * itself, not the list rendered here; when capability is missing (old CLI), the list may be incomplete, but the flag is still false.
   */
  complete: boolean;
}

/**
 * Lack of capability (the CLI has no `listArtifacts`) and the host having no artifacts for this run must be distinguished:
 * the former should let the preview card say "cannot read details", while the latter is the absence handled the same way as `useWorkflowRunJournalSummaries`.
 * The error crosses JSON-RPC only as a reliable reasonCode, so two variants are accepted alongside the capability name.
 */
function isWorkflowRunArtifactsCapabilityMissing(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("capabilityUnsupported") || message.includes("ArtifactRows");
}

/**
 * The live projections' **signature shape**: a single combined `id:kind:version`.
 *
 * The journal re-examination trigger uses it rather than the entire set of references: each `report` projection creates a new number
 * (`itemCount` changes, but a change in the number of items does **not change** the version of any artifact or spec — otherwise it would make one
 * journal check per report round. Conversely, a new artifact appearing with an id/new version changes this signature.
 * Both things **must** trigger re-examination for a new artifact spec; the new version is in versions).
 */
function summariesSignature(summaries: readonly WorkflowRunArtifactSummary[] | undefined): string {
  if (summaries === undefined) return "";
  return summaries.map((summary) => `${summary.id}:${summary.kind}:${summary.version}`).join("|");
}

function viewFromJournal(record: WorkflowRunArtifact): WorkflowRunArtifactView {
  return {
    id: record.id,
    kind: record.kind,
    ...(record.title === undefined ? {} : { title: record.title }),
    ...(record.description === undefined ? {} : { description: record.description }),
    ...(record.contentType === undefined ? {} : { contentType: record.contentType }),
    ...(record.sourcePath === undefined ? {} : { sourcePath: record.sourcePath }),
    ...(record.spec === undefined ? {} : { spec: record.spec }),
    // journal The elements are not bytes (The byte is hanging on the version), so take it from the latest version.
    ...(() => {
      const latest = record.versions.at(-1);
      return latest?.bytes === undefined ? {} : { bytes: latest.bytes };
    })(),
    version: record.version,
    versions: record.versions,
    itemCount: record.itemCount,
    ...(record.primary === true ? { primary: true as const } : {}),
  };
}

function viewFromSummary(summary: WorkflowRunArtifactSummary): WorkflowRunArtifactView {
  return {
    id: summary.id,
    kind: summary.kind,
    ...(summary.title === undefined ? {} : { title: summary.title }),
    ...(summary.contentType === undefined ? {} : { contentType: summary.contentType }),
    ...(summary.bytes === undefined ? {} : { bytes: summary.bytes }),
    version: summary.version,
    itemCount: summary.itemCount ?? 0,
    ...(summary.primary === true ? { primary: true as const } : {}),
  };
}

/**
 * The combination of two sources.**Order and identity are determined by live projections**(It is run which is growing up, journal only supplement
 * the fields that are deliberately untouched; journal there is no live
 * in the show id added at the end — it is a projection 32 rejecting the
 * products that remain real after rejection, losing them is equal to
 * making a full amount run the product disappears.
 *
 * After delivery the head (the rest remains according to the first publication order): live projections according to the publication order upsert, journal The gate is already
 * The two roads are in the same order.
 */
function mergeArtifacts(
  live: readonly WorkflowRunArtifactSummary[] | undefined,
  journal: readonly WorkflowRunArtifact[] | undefined,
): readonly WorkflowRunArtifactView[] {
  return orderArtifactsPrimaryFirst(mergeArtifactSources(live, journal));
}

function mergeArtifactSources(
  live: readonly WorkflowRunArtifactSummary[] | undefined,
  journal: readonly WorkflowRunArtifact[] | undefined,
): readonly WorkflowRunArtifactView[] {
  if (live === undefined) {
    return journal === undefined ? [] : journal.map(viewFromJournal);
  }
  const byId = new Map((journal ?? []).map((record) => [record.id, record] as const));
  const merged = live.map((summary) => {
    const record = byId.get(summary.id);
    if (record === undefined) return viewFromSummary(summary);
    byId.delete(summary.id);
    // Updated version of the live project ( journal The query may be postponed once); spec / versions only journal There is.
    // `itemCount` It is also a vibrant projection: it is a renewed signal, a shot behind is less than one point painting.
    return {
      ...viewFromJournal(record),
      ...viewFromSummary(summary),
      ...(record.versions.length === 0 ? {} : { versions: record.versions }),
      ...(record.spec === undefined ? {} : { spec: record.spec }),
      ...(record.sourcePath === undefined ? {} : { sourcePath: record.sourcePath }),
      ...(record.description === undefined ? {} : { description: record.description }),
    } satisfies WorkflowRunArtifactView;
  });
  return [...merged, ...[...byId.values()].map(viewFromJournal)];
}

/**
 * a workflow run The product list.
 *
 * ```
 * Live projecting workflowRuns[].artifacts ─┐
 *   (Fresh and no spec, The upper world 32)      ├─▶ merge ─▶ artifacts[]
 * journal workflowRunArtifacts ───┘
 *   (Complete and Included versions + spec)
 * ```
 *
 * journal Inquiry is**Two circumstances**Subject: Live projections to be used when present spec / versions (No signs spec and
 * It is the only source when the live projection is absent (cold recovery) / being 8-run The re-examination is a summary
 * **Form of signature** change, not number reference — see `summariesSignature`.
 */
export function useWorkflowRunArtifacts(options: {
  sessionId: string;
  runId: string;
  /**
   * Live in the project run The product summary.`undefined` = run Not in the live show (on this time) `source` for journal);
   * The empty group = run The two are different, and the caller does not cut the first one into the last one.
   */
  live?: readonly WorkflowRunArtifactSummary[];
  enabled?: boolean;
}): WorkflowRunArtifactsViewState {
  const { workflowRunArtifacts } = useV4Conversation();
  const [journal, setJournal] = useState<readonly WorkflowRunArtifact[] | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Requested version number: CET run / Cut session late responses must be discarded and new ones not contaminated run The list.
  const requestVersionRef = useRef(0);

  const enabled =
    options.enabled !== false && options.sessionId.length > 0 && options.runId.length > 0;
  const signature = summariesSignature(options.live);
  const { sessionId, runId } = options;

  const fetchArtifacts = useCallback(async () => {
    const requestVersion = ++requestVersionRef.current;
    setLoading(true);
    setError(null);
    try {
      const result = await workflowRunArtifacts({ sessionId, runId });
      if (requestVersion !== requestVersionRef.current) return;
      setJournal(result.artifacts);
      setUnavailable(false);
      setLoading(false);
    } catch (caught) {
      if (requestVersion !== requestVersionRef.current) return;
      setLoading(false);
      if (isWorkflowRunArtifactsCapabilityMissing(caught)) {
        // Absence of ability is not a mistake: the cards of the content products are still out of the live projections, only the panels can not paint.
        setJournal(undefined);
        setUnavailable(true);
        return;
      }
      const message = caught instanceof Error ? caught.message : String(caught);
      logger.warn("[workflow-artifacts] Read the product list failed", { error: message, runId, sessionId });
      setError(message);
    }
  }, [runId, sessionId, workflowRunArtifacts]);

  useEffect(() => {
    // Cut run / Cut Session: Lose the old run The list is reviewed again: Old products remain on the screen far more dangerous than the empty.
    requestVersionRef.current += 1;
    setJournal(undefined);
    setUnavailable(false);
    setError(null);
    if (!enabled) {
      setLoading(false);
      return;
    }
    void fetchArtifacts();
    // signature It is intentionally dependent: new products appear / same id The new version must be reviewed`itemCount` Changes are not reviewed.
  }, [enabled, fetchArtifacts, signature]);

  return useMemo(
    () => ({
      artifacts: mergeArtifacts(options.live, journal),
      source: options.live === undefined ? "journal" : "live",
      loading,
      unavailable,
      error,
      complete: options.live !== undefined || journal !== undefined,
    }),
    [error, journal, loading, options.live, unavailable],
  );
}
