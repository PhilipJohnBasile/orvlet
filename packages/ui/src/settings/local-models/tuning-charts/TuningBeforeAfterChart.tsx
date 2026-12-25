// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Chart 3: Before vs. After Workload Speed Comparison (specs/engine-model-tuning.md).
// Grouped bars comparing Baseline vs. Tuned across measured workloads with exact tok/s, % delta, and speedup.
import type { OrvletEngineTuningProfile } from "@orvlet/shared/orvlet-engine-tuning";
import { ChartCard, LegendSwatch } from "./chartPrimitives.js";
import { buildBeforeAfterRows } from "./tuningChartsModel.js";

const W = 560;
const PAD_L = 122;
const PAD_R = 112;
const PAD_T = 10;
const PAD_B = 12;
const ROW_H = 38;

export function TuningBeforeAfterChart({ profile }: { readonly profile: OrvletEngineTuningProfile }) {
  const rows = buildBeforeAfterRows(profile);
  if (rows.length === 0) return null;

  const height = PAD_T + PAD_B + rows.length * ROW_H;
  const plotW = W - PAD_L - PAD_R;
  const maxRate = Math.max(1, ...rows.flatMap((r) => [r.before ?? 0, r.after ?? 0])) * 1.1;
  const wOf = (val: number) => Math.max(2, (Math.max(0, val) / maxRate) * plotW);

  return (
    <ChartCard
      testId="tuning-before-after-chart"
      title="Before vs. after throughput"
      subtitle="Baseline engine defaults compared against confirmed tuned settings across workloads"
      legend={
        <>
          <LegendSwatch color="var(--color-foreground-subtlest)" shape="bar" label="Baseline" />
          <LegendSwatch color="var(--color-brand)" shape="bar" label="Tuned" />
        </>
      }
    >
      <svg
        viewBox={`0 0 ${W} ${height}`}
        className="h-auto w-full text-foreground-subtle"
        role="img"
        aria-label="Before versus after tokens per second across measured prompt and decode workloads"
      >
        {rows.map((row, idx) => {
          const top = PAD_T + idx * ROW_H;
          const barH = 10;
          const beforeW = row.before != null ? wOf(row.before) : 0;
          const afterW = row.after != null ? wOf(row.after) : 0;
          const deltaText =
            row.deltaPercent != null
              ? `${row.deltaPercent >= 0 ? "+" : ""}${row.deltaPercent.toFixed(1)}%${row.speedup ? ` (${row.speedup.toFixed(2)}×)` : ""}`
              : "—";
          const positive = (row.deltaPercent ?? 0) >= 0;

          return (
            <g key={row.id} data-testid={`tuning-before-after-row-${row.id}`}>
              {idx > 0 ? (
                <line x1={0} y1={top - 2} x2={W} y2={top - 2} stroke="var(--color-border)" opacity={0.5} />
              ) : null}
              <text x={PAD_L - 10} y={top + 20} textAnchor="end" className="fill-foreground text-ui-xs">
                {row.label}
              </text>
              {row.before != null ? (
                <rect x={PAD_L} y={top + 4} width={beforeW} height={barH} rx={3} fill="var(--color-foreground-subtlest)" opacity={0.55}>
                  <title>{`${row.label} baseline: ${row.before.toFixed(1)} tok/s`}</title>
                </rect>
              ) : null}
              {row.after != null ? (
                <rect x={PAD_L} y={top + 17} width={afterW} height={barH} rx={3} fill="var(--color-brand)">
                  <title>{`${row.label} tuned: ${row.after.toFixed(1)} tok/s (${deltaText})`}</title>
                </rect>
              ) : null}
              <text x={PAD_L + Math.max(beforeW, afterW) + 6} y={top + 13} className="fill-foreground-subtle text-ui-2xs font-mono">
                {row.before != null ? row.before.toFixed(1) : "—"}
                {" → "}
                {row.after != null ? row.after.toFixed(1) : "—"}
              </text>
              <text
                x={W - 4}
                y={top + 26}
                textAnchor="end"
                className="text-ui-2xs font-mono font-medium"
                fill={row.deltaPercent == null ? "var(--color-foreground-subtlest)" : positive ? "var(--color-success)" : "var(--color-warning)"}
              >
                {deltaText}
              </text>
            </g>
          );
        })}
      </svg>
    </ChartCard>
  );
}
