/**
 * `metrics` Pre-set renderer: a line of wheels, each piece shows**The last one takes the field**The value of the article.
 *
 * Two forms:
 * - `compact`: run Sideboard card wire lines, horizontal rows, only values and labels;
 * - The whole size:`workflow-artifact` tab In the network, the value is bigger, with the unit.
 */

import { memo, useMemo } from "react";
import {
  applyArtifactItems,
  type ArtifactItem,
  type MetricTileModel,
} from "@/app-shell/workflow-artifacts/presets/apply.js";
import {
  PresetEmpty,
  PresetHeading,
  REVEAL_ANIMATION_CLASS,
  type PresetLabels,
} from "@/app-shell/workflow-artifacts/presets/parts.js";
import type { MetricsSpec } from "@/app-shell/workflow-artifacts/presets/spec.js";
import { cn } from "@/components/lib/utils.js";

/** No value of the wheat. Using a breakdown number rather than 0 — "not known and not known 0" not one thing. */
const EMPTY_VALUE = "—";

function MetricTile({ tile, compact }: { tile: MetricTileModel; compact: boolean }) {
  return (
    <div
      className={cn(
        "flex min-w-0 flex-col gap-0.5",
        compact ? "" : "rounded-lg border border-border bg-card px-3 py-2",
      )}
      data-testid="artifact-metric-tile"
      data-metric-field={tile.field}
    >
      <span
        className={cn("truncate text-foreground-subtlest", compact ? "text-ui-xs" : "text-ui-sm")}
        title={tile.label}
      >
        {tile.label}
      </span>
      <span className="flex min-w-0 items-baseline gap-1">
        {/* key brought up sequence: The value is changed and re-loaded, so updating that moment will be broadcast once revealing the animation;
            Unchanged wheat remains the same DOM The nodes will not flash along with other wheels. */}
        <span
          className={cn(
            "truncate font-mono font-medium text-foreground tabular-nums",
            compact ? "text-ui-sm" : "text-ui-lg",
            REVEAL_ANIMATION_CLASS,
          )}
          key={`${tile.field}:${tile.sequence ?? "none"}`}
          data-testid="artifact-metric-value"
          title={tile.value ?? EMPTY_VALUE}
        >
          {tile.value ?? EMPTY_VALUE}
        </span>
        {tile.unit && tile.value !== undefined ? (
          <span
            className={cn("shrink-0 text-foreground-subtle", compact ? "text-ui-xs" : "text-ui-sm")}
          >
            {tile.unit}
          </span>
        ) : null}
      </span>
    </div>
  );
}

export const ArtifactMetrics = memo(function ArtifactMetrics({
  spec,
  items,
  compact = false,
  labels,
  className,
}: {
  spec: MetricsSpec;
  items: readonly ArtifactItem[];
  compact?: boolean;
  labels: PresetLabels;
  className?: string;
}) {
  const model = useMemo(() => applyArtifactItems("metrics", spec, items), [spec, items]);
  const hasAnyValue = model.metrics.some((tile) => tile.value !== undefined);

  if (!hasAnyValue) {
    return (
      <div className={className}>
        {compact ? null : (
          <PresetHeading className="mb-3" description={spec.description} title={spec.title} />
        )}
        <PresetEmpty compact={compact} label={labels.empty} />
      </div>
    );
  }

  return (
    <div className={className} data-testid="artifact-metrics">
      {compact ? null : (
        <PresetHeading className="mb-3" description={spec.description} title={spec.title} />
      )}
      {/* The Strong Side (~372px)Riva plots will be switched lines, not horizontal flowing; under the whole size automatically filled according to the content width. */}
      <div
        className={cn(
          "grid gap-2",
          compact
            ? "grid-cols-[repeat(auto-fill,minmax(6rem,1fr))]"
            : "grid-cols-[repeat(auto-fill,minmax(10rem,1fr))]",
        )}
      >
        {model.metrics.map((tile) => (
          <MetricTile compact={compact} key={tile.field} tile={tile} />
        ))}
      </div>
    </div>
  );
});
