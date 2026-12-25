// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Chart 1: Outcome Decision Waterfall (specs/engine-model-tuning.md).
// Visualizes Baseline -> per-lever steps -> Final confirmed tok/s with noise-band significance callout.
import type { OrvletEngineTuningProfile } from "@orvlet/shared/orvlet-engine-tuning";
import { ChartCard, LegendSwatch, niceTicks } from "./chartPrimitives.js";
import { buildWaterfallModel, type WaterfallStep } from "./tuningChartsModel.js";

const W = 560;
const PAD_L = 160;
const PAD_R = 76;
const PAD_T = 18;
const PAD_B = 34;
const ROW_H = 34;

function stepColor(kind: WaterfallStep["kind"]): string {
  switch (kind) {
    case "baseline":
      return "var(--color-foreground-subtle)";
    case "gain":
      return "var(--color-success)";
    case "bridge":
      return "var(--color-usage-chart-1)";
    case "loss":
      return "var(--color-warning)";
    case "final":
      return "var(--color-brand)";
  }
}

function truncateLabel(text: string, max = 24): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function TuningGainWaterfallChart({ profile }: { readonly profile: OrvletEngineTuningProfile }) {
  const model = buildWaterfallModel(profile);
  if (!model) return null;

  const height = PAD_T + PAD_B + model.steps.length * ROW_H;
  const plotW = W - PAD_L - PAD_R;
  const xOf = (speed: number) => PAD_L + (Math.max(0, speed) / model.maxSpeed) * plotW;
  const ticks = niceTicks(0, model.maxSpeed, 4);

  const badgeText =
    model.totalDeltaPercent == null
      ? null
      : `${model.totalDeltaPercent >= 0 ? "+" : ""}${model.totalDeltaPercent.toFixed(1)}%${model.speedupMultiplier ? ` (${model.speedupMultiplier.toFixed(2)}×)` : ""}`;

  return (
    <ChartCard
      testId="tuning-waterfall-chart"
      title="Outcome decision waterfall"
      subtitle={`How each tuned lever moved ${model.metricLabel} from baseline to final confirmed`}
      rightMeta={
        <span className="inline-flex items-center gap-2 font-mono">
          {badgeText ? (
            <span className={model.totalDeltaPercent != null && model.totalDeltaPercent >= 0 ? "text-success" : "text-warning"}>
              {badgeText}
            </span>
          ) : null}
          {model.noiseBandPercent != null ? (
            <span className="rounded-md border border-border bg-surface px-1.5 py-0.5 text-foreground-subtle">
              {`±${model.noiseBandPercent.toFixed(1)}% noise`}
              {model.significant === true ? " · significant" : model.significant === false ? " · within noise" : ""}
            </span>
          ) : null}
        </span>
      }
      legend={
        <>
          <LegendSwatch color="var(--color-foreground-subtle)" shape="bar" label="Baseline" />
          <LegendSwatch color="var(--color-success)" shape="bar" label="Lever gain" />
          <LegendSwatch color="var(--color-brand)" shape="bar" label="Final confirmed" />
        </>
      }
    >
      <svg
        viewBox={`0 0 ${W} ${height}`}
        className="h-auto w-full text-foreground-subtle"
        role="img"
        aria-label={`Outcome waterfall from ${model.baselineSpeed.toFixed(1)} to ${model.finalSpeed.toFixed(1)} ${model.metricLabel}`}
      >
        {ticks.map((tick) => {
          const tx = xOf(tick);
          return (
            <g key={tick}>
              <line x1={tx} y1={PAD_T} x2={tx} y2={height - PAD_B} stroke="var(--color-border)" strokeDasharray="3 3" />
              <text x={tx} y={height - PAD_B + 14} textAnchor="middle" className="fill-foreground-subtle text-ui-2xs font-mono">
                {Math.round(tick)}
              </text>
            </g>
          );
        })}

        <line x1={PAD_L} y1={PAD_T} x2={PAD_L} y2={height - PAD_B} stroke="var(--color-border-hover)" />
        <line x1={PAD_L} y1={height - PAD_B} x2={W - PAD_R} y2={height - PAD_B} stroke="var(--color-border-hover)" />

        {/* Baseline reference guide */}
        <line
          x1={xOf(model.baselineSpeed)}
          y1={PAD_T}
          x2={xOf(model.baselineSpeed)}
          y2={height - PAD_B}
          stroke="var(--color-foreground-subtlest)"
          strokeDasharray="4 3"
          opacity={0.7}
        />

        {model.steps.map((step, index) => {
          const y = PAD_T + index * ROW_H + 6;
          const barH = ROW_H - 12;
          const x1 = xOf(Math.min(step.start, step.end));
          const x2 = xOf(Math.max(step.start, step.end));
          const width = Math.max(3, x2 - x1);
          const color = stepColor(step.kind);
          const prevStep = index > 0 ? model.steps[index - 1] : null;
          const connectorX = xOf(step.start);
          const labelRight =
            step.kind === "baseline" || step.kind === "final"
              ? `${step.end.toFixed(1)} tok/s`
              : step.gainPercent != null
                ? `${step.gainPercent >= 0 ? "+" : ""}${step.gainPercent.toFixed(1)}%`
                : "joint";

          return (
            <g key={step.id} data-testid={`tuning-waterfall-step-${step.kind}`}>
              {prevStep && step.kind !== "final" ? (
                <line
                  x1={connectorX}
                  y1={y - 6}
                  x2={connectorX}
                  y2={y}
                  stroke="var(--color-border-hover)"
                  strokeDasharray="2 2"
                />
              ) : null}
              <text
                x={PAD_L - 8}
                y={y + barH / 2 + 4}
                textAnchor="end"
                className={step.kind === "final" ? "fill-foreground text-ui-xs font-medium" : "fill-foreground-subtle text-ui-xs"}
              >
                {truncateLabel(step.label)}
              </text>
              <rect
                x={x1}
                y={y}
                width={width}
                height={barH}
                rx={4}
                fill={color}
                opacity={step.kind === "baseline" ? 0.65 : 0.9}
              >
                <title>{`${step.label}: ${step.detail} (${labelRight})`}</title>
              </rect>
              <text
                x={x2 + 6}
                y={y + barH / 2 + 4}
                className="fill-foreground text-ui-2xs font-mono"
              >
                {labelRight}
              </text>
            </g>
          );
        })}

        <text x={PAD_L + plotW / 2} y={height - 4} textAnchor="middle" className="fill-foreground-subtle text-ui-2xs">
          {model.metricLabel}
        </text>
      </svg>
    </ChartCard>
  );
}
