/**
 * `chart` preset renderer **entry point**: lazily loaded + local failure isolation; this module itself does not touch recharts.
 *
 * Why the workaround: during module evaluation recharts reads LN10 from decimal.js-light, which in Electron
 * Linux containers blocks the whole renderer from starting (`AppUsagePanel.tsx` recorded that fix; the spec's
 * "rendering" is also a hard requirement that it be `lazy()`). So:
 * - the drawing lives in `ArtifactChartView.tsx`, pulled in dynamically only via `lazy()`;
 * - this file and `index.ts` have no static dependency on recharts, so whoever imports them doesn't put the chart on the first screen.
 *
 * You can also bypass this layer and write your own `lazy(() => import(".../ArtifactChartView.js"))` and take over
 * Suspense / the error boundary — this file is just the default packaging of that setup.
 */

import { lazy, Suspense } from "react";
import type { ArtifactItem } from "@/app-shell/workflow-artifacts/presets/apply.js";
import type { PresetLabels } from "@/app-shell/workflow-artifacts/presets/parts.js";
import type { ChartSpec } from "@/app-shell/workflow-artifacts/presets/spec.js";
import { cn } from "@/components/lib/utils.js";
import { ScopedErrorBoundary } from "@/ErrorBoundary.js";

const ArtifactChartView = lazy(
  () => import("@/app-shell/workflow-artifacts/presets/ArtifactChartView.js"),
);

/** Placeholder duty: reserve the space and say nothing — the "in charge" bit only flashes after 200 ms. */
function ChartSkeleton({ compact }: { compact: boolean }) {
  return (
    <div
      aria-hidden="true"
      className={cn(
        "w-full animate-pulse rounded-lg bg-surface motion-reduce:animate-none",
        compact ? "h-14" : "h-56",
      )}
      data-testid="artifact-chart-skeleton"
    />
  );
}

export function ArtifactChart({
  spec,
  items,
  compact = false,
  labels,
  className,
}: {
  spec: ChartSpec;
  items: readonly ArtifactItem[];
  compact?: boolean;
  labels: PresetLabels;
  className?: string;
}) {
  return (
    // The chart is broken only for this run; the rest of the side panel works as usual — the artifact area is the delivery surface and must not be a single point of failure.
    <ScopedErrorBoundary
      resetKeys={[spec, compact]}
      scope="workflow-artifact-chart"
      variant={compact ? "compact" : "inline"}
    >
      <Suspense fallback={<ChartSkeleton compact={compact} />}>
        <ArtifactChartView
          className={className}
          compact={compact}
          items={items}
          labels={labels}
          spec={spec}
        />
      </Suspense>
    </ScopedErrorBoundary>
  );
}
