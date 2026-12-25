import { useEffect, useMemo, useSyncExternalStore } from "react";
import { cn } from "@/components/lib/utils.js";
import { currentThemeAppearance } from "@/lib/colorThemes.js";
import type { Theme } from "@/useTheme.js";
import { resolveTheme } from "@/useTheme.js";
import { chartDataTable, type ChartDataTable } from "./chartTable.js";
import { parseChartSpec } from "./chartSpec.js";
import {
  ChartRenderError,
  DARK_CHART_PALETTE,
  LIGHT_CHART_PALETTE,
  renderChartSvg,
  type ChartPalette,
} from "./renderChartSvg.js";
import { prepareSvgForImage, svgDataUrl } from "./svgImage.js";
import type { ExportableSvg } from "./SvgExportActions.js";

function subscribeRootAppearance(onChange: () => void): () => void {
  if (typeof document === "undefined" || typeof MutationObserver === "undefined") return () => {};
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["class", "data-theme-appearance", "data-color-theme", "data-accent", "data-contrast"],
  });
  return () => observer.disconnect();
}

function readRootAppearance(): "light" | "dim" | "dark" {
  return typeof document === "undefined" ? "light" : currentThemeAppearance(document.documentElement);
}

export function chartPaletteForTheme(theme: Theme | undefined): ChartPalette {
  const resolved =
    theme !== undefined
      ? typeof window === "undefined"
        ? "light"
        : resolveTheme(theme)
      : readRootAppearance();
  return resolved !== "light" ? DARK_CHART_PALETTE : LIGHT_CHART_PALETTE;
}

/** A rendered SVG shown as an image: no scripts, no external resources (specs/inline-visualization.md). */
export function SandboxedSvgImage({ svg, title, className }: { svg: string; title: string; className?: string }) {
  const prepared = useMemo(() => {
    try {
      return prepareSvgForImage(svg);
    } catch {
      return null;
    }
  }, [svg]);
  if (!prepared) return null;
  return (
    <img
      alt={title}
      className={cn("block h-auto max-w-full", className)}
      data-testid="sandboxed-svg-image"
      draggable={false}
      height={Math.round(prepared.height)}
      src={svgDataUrl(prepared.svg)}
      width={Math.round(prepared.width)}
    />
  );
}

// ARIA table roles on plain elements: the markdown-table counters of the renderer and its scorer
// look for <table>, and this one is the chart's own hidden text alternative.
function ChartTable({ table }: { table: ChartDataTable }) {
  return (
    <div aria-label={table.caption} aria-colcount={table.headers.length} className="sr-only" data-testid="chart-data-table" role="table">
      <div role="rowgroup">
        <div role="row">
          {table.headers.map((header, index) => (
            <span key={index} role="columnheader">
              {header}
            </span>
          ))}
        </div>
      </div>
      <div role="rowgroup">
        {table.rows.map((row, index) => (
          <div key={index} role="row">
            {row.map((cell, cellIndex) => (
              <span key={cellIndex} role="cell">
                {cell}
              </span>
            ))}
          </div>
        ))}
        {table.truncated ? (
          <div role="row">
            <span role="cell">More rows are not listed.</span>
          </div>
        ) : null}
      </div>
    </div>
  );
}

type ChartRender = { status: "ready"; table: ChartDataTable; display: string; exportable: ExportableSvg } | { status: "error"; message: string | null };

/** Renders the JSON of a `vega-lite` block (Orvlet chart subset); falls back to the source. */
export function ChartBlock({
  source,
  theme,
  className,
  onExportableChange,
}: {
  source: string;
  theme?: Theme;
  className?: string;
  onExportableChange?: (exportable: ExportableSvg | null) => void;
}) {
  const liveAppearance = useSyncExternalStore(subscribeRootAppearance, readRootAppearance, () => "light" as const);
  const render = useMemo<ChartRender>(() => {
    const parsed = parseChartSpec(source.trim());
    if (!parsed.ok) {
      // Invalid JSON is usually a block still streaming; say nothing until it parses.
      return { status: "error", message: parsed.error.includes("not valid JSON") ? null : parsed.error };
    }
    const palette = chartPaletteForTheme(theme);
    try {
      return {
        status: "ready",
        table: chartDataTable(parsed.spec),
        display: renderChartSvg(parsed.spec, { ...palette, background: "none" }),
        exportable: {
          svg: renderChartSvg(parsed.spec, palette),
          background: palette.background,
          ...(parsed.spec.title ? { title: parsed.spec.title } : {}),
        },
      };
    } catch (error) {
      return { status: "error", message: error instanceof ChartRenderError ? error.message : "The chart could not be drawn." };
    }
  }, [source, theme, liveAppearance]);

  useEffect(() => {
    onExportableChange?.(render.status === "ready" ? render.exportable : null);
  }, [onExportableChange, render]);

  if (render.status === "ready") {
    return (
      <div className={cn("w-full overflow-auto bg-card p-3", className)} data-chart-block="">
        <SandboxedSvgImage svg={render.display} title={render.exportable.title ?? "Chart"} />
        <ChartTable table={render.table} />
      </div>
    );
  }
  return (
    <div className={cn("w-full bg-card p-3", className)} data-chart-block="" data-chart-error={render.message ?? ""}>
      {render.message ? (
        <p className="mb-2 text-ui-sm text-foreground-subtle" role="note">
          Chart not rendered: {render.message}
        </p>
      ) : null}
      <pre className="m-0 max-h-80 overflow-auto font-mono text-ui-sm text-foreground">{source}</pre>
    </div>
  );
}
