import {
  ArtifactBoard,
  ArtifactChart,
  ArtifactMetrics,
  ArtifactTable,
  parseArtifactPresetSpec,
  type ArtifactItem,
  type BoardSpec,
  type ChartSpec,
  type MetricsSpec,
  type TableSpec,
} from "@/app-shell/workflow-artifacts/presets/index.js";
import { isArtifactPresetKind } from "@/app-shell/workflow-artifacts/artifactPresentation.js";
import type { PresetLabels } from "@/app-shell/workflow-artifacts/presets/index.js";
import type { WorkflowRunArtifactView } from "@/hooks/useWorkflowRunArtifacts.js";

/**
 * Preview of the signature.
 *
 * ⚠ Term: artifact = the output published by the script `artifact.*` for the user to see, not
 * the same word as the "script top-level return value" inside the engine.
 *
 * The side panel's artifact card was a document; after the card was replaced by the artifact pill, the artifact card is a document;
 * only the small preview and full-size tab part differs.
 */
/**
 * Both the per-kind spec and the artifact are handed to one of four renderers, shared by the sidebar card
 * (`compact`) and the full-size tab; the switch is written once, since writing it twice rendered in one place only.
 */
export function ArtifactPresetBody({
  artifact,
  items,
  labels,
  compact,
  invalidLabel,
  missingLabel,
  className,
}: {
  artifact: Pick<WorkflowRunArtifactView, "kind" | "spec">;
  items: readonly ArtifactItem[];
  labels: PresetLabels;
  compact?: boolean;
  /** The spec is present but **cannot be parsed**, in which case fall back; if absent, the whole block is not rendered. */
  invalidLabel?: string;
  /** When the spec is **not fully present**; absence means the whole piece is not rendered (see the note on loading below). */
  missingLabel?: string;
  className?: string;
}) {
  if (!isArtifactPresetKind(artifact.kind)) return null;
  // "spec not present" and "spec is bad" need to be stated separately.
  //
  // The spec can only be retrieved by the journal query (live projections deliberately don't return it), so **open the first few panels every time**.
  // The whole spec is still undefined. The two are combined into a single "can't render" state; this is because each label starts out undefined during loading.
  // Error case: not present ⇒ the caller (Side Card) decides it is undefined and keeps quiet;
  // Full-size tab only after the data**has been read** (otherwise missingLabel is shown).
  if (artifact.spec === undefined) {
    return missingLabel === undefined ? null : (
      <p
        className="text-ui-sm text-foreground-subtlest"
        data-testid="workflow-run-artifact-preset-missing"
      >
        {missingLabel}
      </p>
    );
  }
  const spec = parseArtifactPresetSpec(artifact.kind, artifact.spec);
  if (spec === undefined) {
    return invalidLabel === undefined ? null : (
      <p
        className="text-ui-sm text-foreground-subtlest"
        data-testid="workflow-run-artifact-preset-invalid"
      >
        {invalidLabel}
      </p>
    );
  }
  // For each of the `as`**same kind** guarantees: `parseArtifactPresetSpec(kind, …)` is narrowed according to kind and tested,
  // The shape it recognizes depends on the spec kind. This function does not narrow the kind (only
  // `applyArtifactItems` does), so this narrowing layer can only be done by the caller.
  const shared = { compact, items, labels, className };
  switch (artifact.kind) {
    case "chart":
      return <ArtifactChart spec={spec as ChartSpec} {...shared} />;
    case "table":
      return <ArtifactTable spec={spec as TableSpec} {...shared} />;
    case "metrics":
      return <ArtifactMetrics spec={spec as MetricsSpec} {...shared} />;
    default:
      return <ArtifactBoard spec={spec as BoardSpec} {...shared} />;
  }
}
