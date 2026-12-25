// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Chart 7: Task-Preset Quality vs. Speed Sweep Chart (specs/task-knob-tuning.md).
// Plots Quality Suite Pass Rate (%) vs. Decode Speed (tok/s) with a shaded statistical noise-band zone.
import { useState } from "react";
import { ChartCard, LegendSwatch, niceTicks } from "./chartPrimitives.js";
import { buildTaskSweepChartModel, type TaskSweepPoint, type TaskTuneResult } from "./taskTuneChartModel.js";

const W = 580;
const H = 236;
const PAD_L = 56;
const PAD_R = 26;
const PAD_T = 20;
const PAD_B = 40;

export function TaskTuneSweepChart({ result }: { readonly result: TaskTuneResult }) {
  const model = buildTaskSweepChartModel(result);
  const [selectedId, setSelectedId] = useState<string | null>(result.confirmed ? "confirmed" : "baseline");
  const activePoint: TaskSweepPoint | undefined =
    model.points.find((p) => p.id === selectedId) ?? model.points[0];

  const plotW = W - PAD_L - PAD_R;
  const plotH = H - PAD_T - PAD_B;
  const xOf = (tps: number) => PAD_L + (Math.max(0, tps) / model.maxSpeed) * plotW;
  const yOf = (passPct: number) =>
    H - PAD_B - ((passPct - model.minPassPercent) / (model.maxPassPercent - model.minPassPercent)) * plotH;

  const xTicks = niceTicks(0, model.maxSpeed, 4);
  const yTicks = niceTicks(model.minPassPercent, model.maxPassPercent, 4);
  const bandTop = yOf(model.noiseCeilingPercent);
  const bandBottom = yOf(model.noiseFloorPercent);

  return (
    <ChartCard
      testId="task-tune-sweep-chart"
      title="Task quality vs. decode speed sweep"
      subtitle={model.decisionHeadline}
      rightMeta={
        <span className="font-mono">
          {`${result.suiteTasks} suite tasks · ±${model.noiseBandPercent.toFixed(1)}% noise · ${Math.round(result.secondsUsed)} s`}
        </span>
      }
      legend={
        <>
          <LegendSwatch color="var(--color-foreground-subtle)" shape="diamond" label="Model card baseline" />
          <LegendSwatch color="var(--color-usage-chart-1)" shape="ring" label="Tested candidate" />
          {result.confirmed ? <LegendSwatch color="var(--color-success)" shape="dot" label="Confirmed winner" /> : null}
          <LegendSwatch color="var(--color-warning)" shape="line" dashed label="Baseline noise floor" />
        </>
      }
    >
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="h-auto w-full text-foreground-subtle"
        role="img"
        aria-label={`Task sweep quality suite pass rate versus decode speed across ${model.points.length} configurations`}
      >
        {/* Shaded statistical noise band around baseline pass rate */}
        <rect
          x={PAD_L}
          y={bandTop}
          width={plotW}
          height={Math.max(2, bandBottom - bandTop)}
          fill="var(--color-surface)"
          stroke="var(--color-border)"
          strokeDasharray="3 3"
          opacity={0.9}
          data-testid="task-tune-noise-band"
        />

        {/* Minimum quality acceptance floor */}
        <line
          x1={PAD_L}
          y1={bandBottom}
          x2={W - PAD_R}
          y2={bandBottom}
          stroke="var(--color-warning)"
          strokeDasharray="4 3"
          opacity={0.85}
        />

        {yTicks.map((tick) => {
          const py = yOf(tick);
          return (
            <g key={tick}>
              <line x1={PAD_L} y1={py} x2={W - PAD_R} y2={py} stroke="var(--color-border)" strokeDasharray="3 3" />
              <text x={PAD_L - 8} y={py + 3} textAnchor="end" className="fill-foreground-subtle text-ui-2xs font-mono">
                {`${Math.round(tick)}%`}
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
                {Math.round(tick)}
              </text>
            </g>
          );
        })}

        <line x1={PAD_L} y1={PAD_T} x2={PAD_L} y2={H - PAD_B} stroke="var(--color-border-hover)" />
        <line x1={PAD_L} y1={H - PAD_B} x2={W - PAD_R} y2={H - PAD_B} stroke="var(--color-border-hover)" />

        {/* Baseline speed vertical reference */}
        <line
          x1={xOf(model.baselineTokensPerSecond)}
          y1={PAD_T}
          x2={xOf(model.baselineTokensPerSecond)}
          y2={H - PAD_B}
          stroke="var(--color-foreground-subtlest)"
          strokeDasharray="4 3"
          opacity={0.6}
        />

        {model.points.map((pt) => {
          const cx = xOf(pt.tokensPerSecond);
          const cy = yOf(pt.passRatePercent);
          const selected = activePoint?.id === pt.id;
          const color =
            pt.kind === "confirmed"
              ? "var(--color-success)"
              : pt.kind === "baseline"
                ? "var(--color-foreground-subtle)"
                : pt.withinNoiseFloor
                  ? "var(--color-usage-chart-1)"
                  : "var(--color-destructive)";

          return (
            <g
              key={pt.id}
              role="button"
              tabIndex={0}
              aria-label={`${pt.label}: ${pt.passRatePercent.toFixed(1)}% pass rate, ${pt.tokensPerSecond.toFixed(1)} tokens per second`}
              data-testid="task-tune-sweep-point"
              data-kind={pt.kind}
              className="cursor-pointer outline-none"
              onClick={() => setSelectedId(pt.id)}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  setSelectedId(pt.id);
                }
              }}
            >
              <title>{`${pt.label}: ${pt.passRatePercent.toFixed(1)}% quality, ${pt.tokensPerSecond.toFixed(1)} tok/s, ${pt.peakMemoryGiB.toFixed(2)} GiB peak`}</title>
              {selected ? <circle cx={cx} cy={cy} r={10} fill="none" stroke="var(--color-ring)" strokeWidth={2} /> : null}
              {pt.kind === "baseline" ? (
                <polygon
                  points={`${cx},${cy - 6} ${cx + 6},${cy} ${cx},${cy + 6} ${cx - 6},${cy}`}
                  fill={color}
                  stroke="var(--color-card)"
                  strokeWidth={1.5}
                />
              ) : (
                <circle
                  cx={cx}
                  cy={cy}
                  r={pt.kind === "confirmed" ? 6.5 : 4.5}
                  fill={pt.kind === "confirmed" ? color : "var(--color-card)"}
                  stroke={color}
                  strokeWidth={2}
                />
              )}
            </g>
          );
        })}

        <text x={PAD_L + plotW / 2} y={H - 6} textAnchor="middle" className="fill-foreground-subtle text-ui-2xs">
          Decode speed (tokens per second)
        </text>
        <text
          x={14}
          y={PAD_T + plotH / 2}
          textAnchor="middle"
          transform={`rotate(-90 14 ${PAD_T + plotH / 2})`}
          className="fill-foreground-subtle text-ui-2xs"
        >
          Suite pass rate (%)
        </text>
      </svg>

      {activePoint ? (
        <div
          className="rounded-lg border border-border bg-surface px-3 py-2 text-ui-xs text-foreground-subtle"
          data-testid="task-tune-sweep-inspector"
        >
          <span className="font-medium text-foreground">{activePoint.label}</span>
          {` · ${activePoint.passRatePercent.toFixed(1)}% quality pass rate · ${activePoint.tokensPerSecond.toFixed(1)} tok/s · ${activePoint.peakMemoryGiB.toFixed(2)} GiB peak`}
          {!activePoint.withinNoiseFloor ? " · below baseline noise floor" : ""}
        </div>
      ) : null}
    </ChartCard>
  );
}
