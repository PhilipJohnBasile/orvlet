import type { ReactNode } from "react";
import { resolvePrimaryArtifact } from "@/app-shell/workflow-artifacts/artifactPresentation.js";
import type { PresetLabels } from "@/app-shell/workflow-artifacts/presets/index.js";
import { WorkflowArtifactIndex } from "./WorkflowArtifactIndex.js";
import { WorkflowArtifactRow } from "./WorkflowArtifactRow.js";
import { ArtifactSheetGlyph, type WorkflowCompletionArtifact } from "./WorkflowArtifactTile.js";
import { PILL_STAGGER_MS } from "./WorkflowTimeline.js";

/**
 * The completed artifact area of the card.
 * The card itself from `WorkflowCompletionCard` must keep 400.
 *
 * - **Delivery present** (the primary flag of the beat, or the list holds only one deliverable): then the rest of the artifacts become **the index** —
 *   one per row, two columns; up to six rows; from the seventh, five rows + one "and N more" (opens the run side panel to see them all).
 * - **No delivery**: none is worthy of a preview or a tile — the index is the only artifact area, with the same cap.
 *
 * Only delivery tiles read bytes (a preview is either clearly read or not painted); index rows and "and N more" are not read.
 *
 * ⚠ Terminology: artifact = the output of a script `artifact.*` published for the user to see.
 */

/** The maximum line count of the card index, and the maximum when not overlapping. */
export const COMPLETION_INDEX_MAX = 6;
/** Whether "and" N is needed, and the count that comes with it. */
const COMPLETION_INDEX_WITH_MORE = COMPLETION_INDEX_MAX - 1;

export interface CompletionArtifactLayout {
  /** Delivery; absent means excluded from the index. */
  primary?: WorkflowCompletionArtifact;
  /** The items rendered (excluding the delivery). */
  lines: readonly WorkflowCompletionArtifact[];
  /** The number of items not rendered (the remaining N of "and N"). */
  folded: number;
  /** Renders "and N more": there are overflowing items, or the list is truncated on the launch side (in that case N is unknown; write `…`). */
  more: boolean;
}

/** The **single** arrangement decision; the card cadence, the numbering gates (which bytes are read) and the rendering are read from here. */
export function completionArtifactLayout(
  artifacts: readonly WorkflowCompletionArtifact[],
  truncated: boolean,
): CompletionArtifactLayout {
  if (artifacts.length === 0) return { lines: [], folded: 0, more: false };
  const primary = resolvePrimaryArtifact(artifacts);
  const rest = primary === undefined ? artifacts : artifacts.filter((a) => a !== primary);
  // The list is truncated (over 8) and the real count is unknown: still render a gate, writing N as `…` — the result is the same.
  const more = rest.length > COMPLETION_INDEX_MAX || truncated;
  const lines = rest.slice(0, more ? COMPLETION_INDEX_WITH_MORE : COMPLETION_INDEX_MAX);
  return {
    ...(primary === undefined ? {} : { primary }),
    lines,
    folded: rest.length - lines.length,
    more,
  };
}

/** The number drawn on the card (one number per index, plus the "and N" level; the landing point's four-digit numbers are taken after them). */
export function completionArtifactCellCount(layout: CompletionArtifactLayout): number {
  return (layout.primary === undefined ? 0 : 1) + layout.lines.length + (layout.more ? 1 : 0);
}

/** The items that will read the bits: only the delivery boxes read; the index lines and gates never read. */
export function completionPreviewIds(layout: CompletionArtifactLayout): ReadonlySet<string> {
  return new Set(layout.primary === undefined ? [] : [layout.primary.id]);
}

export function WorkflowCompletionArtifacts({
  artifactsTruncated,
  labels,
  layout,
  onOpenArtifact,
  onOpenRun,
  renderPreview,
}: {
  layout: CompletionArtifactLayout;
  artifactsTruncated: boolean;
  labels: PresetLabels;
  renderPreview?: (artifact: WorkflowCompletionArtifact) => ReactNode;
  onOpenArtifact?: (artifactId: string) => void;
  onOpenRun?: () => void;
}) {
  const { primary, lines, folded, more } = layout;
  if (primary === undefined && lines.length === 0 && !more) return null;
  const hasPrimary = primary !== undefined;
  return (
    <>
      {hasPrimary ? (
        <WorkflowArtifactRow
          artifact={primary}
          enterDelayMs={PILL_STAGGER_MS}
          labels={labels}
          preview={renderPreview?.(primary) ?? <ArtifactSheetGlyph />}
          testId="workflow-completion-row"
          {...(onOpenArtifact === undefined ? {} : { onOpen: onOpenArtifact })}
        />
      ) : null}
      {lines.length > 0 || more ? (
        // The index is a thin line after the delivery line; not drawn when the product area is exclusive (there is nothing to separate).
        <WorkflowArtifactIndex
          artifacts={lines}
          columns="auto"
          firstDelayMs={PILL_STAGGER_MS * (hasPrimary ? 2 : 1)}
          folded={folded}
          labels={labels}
          lineTestId="workflow-completion-line"
          more={more}
          moreTestId="workflow-completion-more"
          rule={hasPrimary}
          testId="workflow-completion-index"
          truncated={artifactsTruncated}
          {...(onOpenArtifact === undefined ? {} : { onOpenArtifact })}
          {...(onOpenRun === undefined ? {} : { onOpenRun })}
        />
      ) : null}
    </>
  );
}
