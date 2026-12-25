// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Chart 5: Memory vs. Throughput Trade-off (specs/engine-model-tuning.md).
// Plots Peak Memory (GiB) on X vs. Decode Speed (tok/s) on Y so KV quantization / paged KV RAM savings are clear.
import type { OrvletEngineTuningProfile } from "@orvlet/shared/orvlet-engine-tuning";
import { ChartCard, LegendSwatch, niceTicks } from "./chartPrimitives.js";
import { buildMemorySpeedModel } from "./tuningChartsModel.js";

const W = 560;
const H = 228;
const PAD_L = 56;
const PAD_R = 24;
const PAD_T = 20;
const PAD_B = 40;

export function TuningMemorySpeedChart({
  profile,
  selectedIndex,
  onPick,
}: {
  readonly profile: OrvletEngineTuningProfile;
  readonly selectedIndex?: number | null;
  readonly onPick?: (index: number) => void;
}) {
  const model = buildMemorySpeedModel(profile);

  if (model.points.length === 0) {
    return (
      <ChartCard
        testId="tuning-memory-speed-chart"
        title="Memory vs. throughput"
        subtitle="Peak memory telemetry was not recorded on this profile"
      >
        <p className="rounded-lg border border-border bg-surface px-3 py-4 text-ui-sm text-foreground-subtle">
          Re-tune with the current Orvlet Engine to capture per-candidate peak MLX memory alongside decode speed.
        </p>
      </ChartCard>
    );
  }

  const mems = model.points.map((p) => p.memoryGiB);
  const spds = model.points.map((p) => p.decodeSpeed);
  const minMem = Math.max(0, Math.min(...mems) * 0.85);
  const maxMem = Math.max(...mems) * 1.12;
  const minSpd = Math.max(0, Math.min(...spds) * 0.85);
  const maxSpd = Math.max(...spds) * 1.12;

  const plotW = W - PAD_L - PAD_R;
  const plotH = H - PAD_T - PAD_B;
  const xOf = (gib: number) => PAD_L + ((gib - minMem) / Math.max(1e-6, maxMem - minMem)) * plotW;
  const yOf = (tps: number) => H - PAD_B - ((tps - minSpd) / Math.max(1e-6, maxSpd - minSpd)) * plotH;

  const xTicks = niceTicks(minMem, maxMem, 4);
  const yTicks = niceTicks(minSpd, maxSpd, 3);

  const deltaLabel =
    model.memoryDeltaGiB != null && model.memoryDeltaPercent != null
      ? `${model.memoryDeltaGiB >= 0 ? "+" : ""}${model.memoryDeltaGiB.toFixed(2)} GiB (${model.memoryDeltaPercent >= 0 ? "+" : ""}${model.memoryDeltaPercent.toFixed(1)}%)`
      : null;

  return (
    <ChartCard
      testId="tuning-memory-speed-chart"
      title="Memory vs. throughput"
      subtitle="Lower peak memory (left) with higher decode speed (top) expands context headroom"
      rightMeta={
        deltaLabel ? (
          <span className={model.memoryDeltaGiB! <= 0 ? "font-mono text-success" : "font-mono text-foreground-subtle"}>
            {deltaLabel}
          </span>
        ) : null
      }
      legend={
        <>
          <LegendSwatch color="var(--color-brand)" shape="dot" label="Chosen setting" />
          <LegendSwatch color="var(--color-foreground-subtle)" shape="diamond" label="Baseline" />
          <LegendSwatch color="var(--color-usage-chart-2)" shape="ring" label="Other candidate" />
        </>
      }
    >
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="h-auto w-full text-foreground-subtle"
        role="img"
        aria-label="Peak memory in GiB versus decode tokens per second across candidates"
      >
        {yTicks.map((tick) => {
          const py = yOf(tick);
          return (
            <g key={tick}>
              <line x1={PAD_L} y1={py} x2={W - PAD_R} y2={py} stroke="var(--color-border)" strokeDasharray="3 3" />
              <text x={PAD_L - 8} y={py + 3} textAnchor="end" className="fill-foreground-subtle text-ui-2xs font-mono">
                {Math.round(tick)}
              </text>
            </g>
          );
        })}
        {xTicks.map((tick) => {
          const px = xOf(tick);
          return (
            <g key={tick}>
              <line x1={px} y1={PAD_T} x2={px} y2={H - PAD_B} stroke="var(--color-border)" opacity={0.45} />
              <text x={px} y={H - PAD_B + 14} textAnchor="middle" className="fill-foreground-subtle text-ui-2xs font-mono">
                {tick.toFixed(1)}
              </text>
            </g>
          );
        })}

        <line x1={PAD_L} y1={PAD_T} x2={PAD_L} y2={H - PAD_B} stroke="var(--color-border-hover)" />
        <line x1={PAD_L} y1={H - PAD_B} x2={W - PAD_R} y2={H - PAD_B} stroke="var(--color-border-hover)" />

        {model.points.map((pt) => {
          const cx = xOf(pt.memoryGiB);
          const cy = yOf(pt.decodeSpeed);
          const isSelected = selectedIndex === pt.index;
          const color = pt.isChosen
            ? "var(--color-brand)"
            : pt.status === "rejected"
              ? "var(--color-warning)"
              : "var(--color-usage-chart-2)";

          return (
            <g
              key={`${pt.index}-${pt.label}`}
              className={pt.index >= 0 && onPick ? "cursor-pointer" : undefined}
              onClick={() => {
                if (pt.index >= 0) onPick?.(pt.index);
              }}
            >
              <title>{`${pt.label}: ${pt.memoryGiB.toFixed(2)} GiB peak, ${pt.decodeSpeed.toFixed(1)} tok/s`}</title>
              {isSelected ? <circle cx={cx} cy={cy} r={10} fill="none" stroke="var(--color-ring)" strokeWidth={2} /> : null}
              {pt.status === "baseline" ? (
                <polygon
                  points={`${cx},${cy - 6} ${cx + 6},${cy} ${cx},${cy + 6} ${cx - 6},${cy}`}
                  fill="var(--color-foreground-subtle)"
                  stroke="var(--color-card)"
                  strokeWidth={1.5}
                />
              ) : (
                <circle
                  cx={cx}
                  cy={cy}
                  r={pt.isChosen ? 6 : 4.5}
                  fill={pt.isChosen ? color : "var(--color-card)"}
                  stroke={color}
                  strokeWidth={2}
                />
              )}
            </g>
          );
        })}

        <text x={PAD_L + plotW / 2} y={H - 6} textAnchor="middle" className="fill-foreground-subtle text-ui-2xs">
          Peak memory (GiB)
        </text>
        <text
          x={14}
          y={PAD_T + plotH / 2}
          textAnchor="middle"
          transform={`rotate(-90 14 ${PAD_T + plotH / 2})`}
          className="fill-foreground-subtle text-ui-2xs"
        >
          Decode (tok/s)
        </text>
      </svg>
    </ChartCard>
  );
}
