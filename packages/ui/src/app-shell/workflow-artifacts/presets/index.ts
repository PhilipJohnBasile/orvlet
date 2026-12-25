/**
 * Artifact preset renderers and spec parsing.
 *
 * Four preset renderers and two pure functional layers:
 * - `parseArtifactPresetSpec(kind, spec)` validates whether an unknown spec is renderable.
 * - `applyArtifactItems(kind, spec, items)` maps reported items into the display model.
 * - `<ArtifactChart|Table|Metrics|Board>` renders the preset. `compact` mode renders in the run side pane.
 *
 * This barrel module avoids static dependencies on recharts: `ArtifactChart` is lazy loaded
 * (see `ArtifactChart.tsx`), keeping bundle size minimal until charts are displayed.
 */

export { type ArtifactItem } from "@/app-shell/workflow-artifacts/presets/apply.js";
export {
  parseArtifactPresetSpec,
  type ArtifactPresetKind,
  type BoardSpec,
  type ChartSpec,
  type MetricsSpec,
  type TableSpec,
} from "@/app-shell/workflow-artifacts/presets/spec.js";

export { type PresetLabels } from "@/app-shell/workflow-artifacts/presets/parts.js";
export { ArtifactChart } from "@/app-shell/workflow-artifacts/presets/ArtifactChart.js";
export { ArtifactTable } from "@/app-shell/workflow-artifacts/presets/ArtifactTable.js";
export { ArtifactMetrics } from "@/app-shell/workflow-artifacts/presets/ArtifactMetrics.js";
export { ArtifactBoard } from "@/app-shell/workflow-artifacts/presets/ArtifactBoard.js";
