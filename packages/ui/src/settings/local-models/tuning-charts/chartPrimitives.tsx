// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Shared SVG geometry, tick, and frame primitives for tuning charts.
// Uses DESIGN.md semantic tokens and text-ui-* typography only.
import type { ReactNode } from "react";

export function niceTicks(minVal: number, maxVal: number, targetCount = 4): number[] {
  const span = Math.max(1e-6, maxVal - minVal);
  const rawStep = span / Math.max(1, targetCount);
  const mag = 10 ** Math.floor(Math.log10(rawStep));
  const norm = rawStep / mag;
  const step = norm <= 1 ? mag : norm <= 2 ? 2 * mag : norm <= 5 ? 5 * mag : 10 * mag;
  const start = Math.ceil(minVal / step) * step;
  const ticks: number[] = [];
  for (let v = start; v <= maxVal + step * 0.001; v += step) {
    ticks.push(Math.round(v * 100) / 100);
  }
  return ticks.length >= 2 ? ticks : [Math.round(minVal * 10) / 10, Math.round(maxVal * 10) / 10];
}

export function ChartCard({
  title,
  subtitle,
  rightMeta,
  legend,
  testId,
  children,
}: {
  readonly title: string;
  readonly subtitle?: string;
  readonly rightMeta?: ReactNode;
  readonly legend?: ReactNode;
  readonly testId: string;
  readonly children: ReactNode;
}) {
  return (
    <figure
      className="flex min-w-0 flex-col justify-between gap-2.5 rounded-xl border border-card-border bg-card p-4"
      data-testid={testId}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h4 className="text-ui-base font-medium text-foreground">{title}</h4>
          {subtitle ? <p className="text-ui-xs text-foreground-subtle">{subtitle}</p> : null}
        </div>
        {rightMeta ? <div className="shrink-0 text-ui-xs tabular-nums text-foreground-subtle">{rightMeta}</div> : null}
      </div>
      <div className="min-w-0">{children}</div>
      {legend ? (
        <figcaption className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-border pt-2 text-ui-xs text-foreground-subtle">
          {legend}
        </figcaption>
      ) : null}
    </figure>
  );
}

export function LegendSwatch({
  color,
  shape = "dot",
  dashed = false,
  label,
}: {
  readonly color: string;
  readonly shape?: "dot" | "ring" | "diamond" | "line" | "bar";
  readonly dashed?: boolean;
  readonly label: string;
}) {
  return (
    <span className="inline-flex items-center gap-1.5">
      {shape === "line" ? (
        <span
          className="inline-block w-3.5"
          style={{ borderTop: `2px ${dashed ? "dashed" : "solid"} ${color}` }}
          aria-hidden="true"
        />
      ) : shape === "ring" ? (
        <span
          className="inline-block size-2.5 rounded-full bg-card"
          style={{ border: `2px solid ${color}` }}
          aria-hidden="true"
        />
      ) : shape === "diamond" ? (
        <span
          className="inline-block size-2.5 rotate-45"
          style={{ backgroundColor: color }}
          aria-hidden="true"
        />
      ) : shape === "bar" ? (
        <span
          className="inline-block h-2.5 w-2.5 rounded-sm"
          style={{ backgroundColor: color }}
          aria-hidden="true"
        />
      ) : (
        <span
          className="inline-block size-2.5 rounded-full"
          style={{ backgroundColor: color }}
          aria-hidden="true"
        />
      )}
      <span>{label}</span>
    </span>
  );
}
