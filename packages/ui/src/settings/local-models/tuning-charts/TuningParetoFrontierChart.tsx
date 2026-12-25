// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Chart 2: Interactive Pareto Frontier (specs/engine-model-tuning.md).
// Full-width responsive SVG with gridlines, ticks, goal badges, click/keyboard selection, and per-goal Apply.
import { useState, type KeyboardEvent } from "react";
import {
  describeTuningKnobs,
  type OrvletEngineTuningGoal,
  type OrvletEngineTuningProfile,
} from "@orvlet/shared/orvlet-engine-tuning";
import { Button } from "@/components/ui/button.js";
import { GOAL_LABELS, goalPicks, tuningPoints, tuningYAxis } from "../tuningV2Model.js";
import { ChartCard, LegendSwatch, niceTicks } from "./chartPrimitives.js";

const W = 580;
const H = 248;
const PAD_L = 58;
const PAD_R = 26;
const PAD_T = 22;
const PAD_B = 42;

export function TuningParetoFrontierChart({
  profile,
  selectedIndex,
  onPick,
  onApply,
  disabled = false,
  showApplyRow = false,
}: {
  readonly profile: OrvletEngineTuningProfile;
  readonly selectedIndex?: number | null;
  readonly onPick?: (index: number) => void;
  readonly onApply?: (goal: OrvletEngineTuningGoal) => void;
  readonly disabled?: boolean;
  readonly showApplyRow?: boolean;
}) {
  const [localSelected, setLocalSelected] = useState<number | null>(null);
  const activeIndex = selectedIndex !== undefined ? selectedIndex : localSelected;
  const select = (index: number) => {
    setLocalSelected(index);
    onPick?.(index);
  };

  const points = tuningPoints(profile);
  if (points.length < 2) return null;

  const yAxisMode = tuningYAxis(profile);
  const speeds = points.map((p) => p.speed);
  const qualities = points.map((p) => p.quality);
  const minSpeed = Math.max(0, Math.min(...speeds) * 0.88);
  const maxSpeed = Math.max(...speeds) * 1.08;
  const rawMinQ = Math.min(...qualities);
  const rawMaxQ = Math.max(...qualities);
  const qPad = Math.max((rawMaxQ - rawMinQ) * 0.14, yAxisMode === "quality" ? 0.05 : 20);
  const minQ = yAxisMode === "quality" ? Math.max(0, rawMinQ - qPad) : Math.max(0, rawMinQ - qPad);
  const maxQ = yAxisMode === "quality" ? Math.min(1.02, rawMaxQ + qPad) : rawMaxQ + qPad;

  const plotW = W - PAD_L - PAD_R;
  const plotH = H - PAD_T - PAD_B;
  const xOf = (s: number) => PAD_L + ((s - minSpeed) / Math.max(1e-6, maxSpeed - minSpeed)) * plotW;
  const yOf = (q: number) => H - PAD_B - ((q - minQ) / Math.max(1e-6, maxQ - minQ)) * plotH;

  const xTicks = niceTicks(minSpeed, maxSpeed, 4);
  const yTicks = niceTicks(minQ, maxQ, 3);
  const front = points.filter((p) => p.onFront).sort((a, b) => a.speed - b.speed);
  const picks = Object.entries(goalPicks(profile)) as Array<[OrvletEngineTuningGoal, number]>;
  const distinctPicks = new Set(picks.map(([, idx]) => idx)).size;
  const selectedCandidate = activeIndex != null ? profile.candidates[activeIndex] : undefined;
  const selectedPoint = activeIndex != null ? points.find((p) => p.index === activeIndex) : undefined;

  const onPointKeyDown = (event: KeyboardEvent<SVGGElement>, listIndex: number) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      select(points[listIndex]!.index);
    } else if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      event.preventDefault();
      select(points[(listIndex + 1) % points.length]!.index);
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      event.preventDefault();
      select(points[(listIndex - 1 + points.length) % points.length]!.index);
    }
  };

  return (
    <ChartCard
      testId="orvlet-engine-tuning-chart"
      title="Pareto frontier (speed vs. trade-off)"
      subtitle={
        yAxisMode === "quality"
          ? "Click any candidate to inspect its settings and quality score"
          : "Click any candidate to inspect its settings and 16K prompt speed"
      }
      legend={
        <>
          <LegendSwatch color="var(--color-brand)" shape="dot" label="Pareto front / goal pick" />
          <LegendSwatch color="var(--color-usage-chart-1)" shape="ring" label="Passing candidate" />
          <LegendSwatch color="var(--color-foreground-subtle)" shape="diamond" label="Baseline" />
          <LegendSwatch color="var(--color-brand)" shape="line" label="Frontier curve" />
        </>
      }
    >
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="h-auto w-full text-foreground-subtle"
        role="img"
        aria-label="Generation speed versus quality or prompt speed for each setting tried"
      >
        {yTicks.map((tick) => {
          const py = yOf(tick);
          return (
            <g key={tick}>
              <line x1={PAD_L} y1={py} x2={W - PAD_R} y2={py} stroke="var(--color-border)" strokeDasharray="3 3" />
              <text x={PAD_L - 8} y={py + 3} textAnchor="end" className="fill-foreground-subtle text-ui-2xs font-mono">
                {yAxisMode === "quality" ? `${Math.round(tick * 100)}%` : Math.round(tick)}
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
          {yAxisMode === "quality" ? "Quality score" : "16K prompt (tok/s)"}
        </text>

        {front.length > 1 ? (
          <polyline
            fill="none"
            stroke="var(--color-brand)"
            strokeWidth={2}
            opacity={0.85}
            points={front.map((p) => `${xOf(p.speed).toFixed(1)},${yOf(p.quality).toFixed(1)}`).join(" ")}
          />
        ) : null}

        {points.map((p, listIndex) => {
          const cx = xOf(p.speed);
          const cy = yOf(p.quality);
          const candidate = profile.candidates[p.index];
          const isBaseline = candidate?.status === "baseline";
          const isSelected = activeIndex === p.index;
          const color = p.goals.length > 0 || p.onFront ? "var(--color-brand)" : "var(--color-usage-chart-1)";

          return (
            <g
              key={p.index}
              role="button"
              tabIndex={0}
              aria-label={`${p.label}: ${p.speed.toFixed(1)} tokens per second`}
              aria-pressed={isSelected}
              data-testid="orvlet-engine-tuning-point"
              data-on-front={p.onFront}
              data-goals={p.goals.join(",")}
              className="cursor-pointer outline-none"
              onClick={() => select(p.index)}
              onKeyDown={(event) => onPointKeyDown(event, listIndex)}
            >
              <title>
                {`${p.label}: ${p.speed.toFixed(1)} tok/s, ${yAxisMode === "quality" ? "quality" : "prompt"} ${p.quality.toFixed(2)}${p.goals.length ? ` · chosen for ${p.goals.map((g) => GOAL_LABELS[g].toLowerCase()).join(", ")}` : ""}`}
              </title>
              {isSelected ? (
                <circle cx={cx} cy={cy} r={10} fill="none" stroke="var(--color-ring)" strokeWidth={2} />
              ) : null}
              {isBaseline ? (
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
                  r={p.goals.length ? 6 : 4.5}
                  fill={p.onFront ? color : "var(--color-card)"}
                  stroke={color}
                  strokeWidth={2}
                />
              )}
              {p.goals.length ? (
                <text
                  x={cx > W - PAD_R - 70 ? cx - 9 : cx + 9}
                  y={cy + 3}
                  textAnchor={cx > W - PAD_R - 70 ? "end" : "start"}
                  className="fill-foreground text-ui-2xs font-medium"
                >
                  {p.goals.map((g) => GOAL_LABELS[g]).join(" / ")}
                </text>
              ) : null}
            </g>
          );
        })}
      </svg>

      {selectedPoint && selectedCandidate ? (
        <div
          className="rounded-lg border border-border bg-surface px-3 py-2 text-ui-xs text-foreground-subtle"
          data-testid="tuning-pareto-inspector"
        >
          <span className="font-medium text-foreground">{selectedPoint.label}</span>
          {` · ${selectedPoint.speed.toFixed(1)} tok/s decode`}
          {selectedCandidate.measurement?.longPrefillTokensPerSecond != null
            ? ` · ${selectedCandidate.measurement.longPrefillTokensPerSecond.toFixed(1)} tok/s 16K prompt`
            : ""}
          {selectedCandidate.peakMemoryBytes
            ? ` · ${(selectedCandidate.peakMemoryBytes / 1024 ** 3).toFixed(2)} GiB peak`
            : ""}
          {selectedCandidate.stage ? ` · ${selectedCandidate.stage} stage` : ""}
          {selectedPoint.goals.length
            ? ` · goal pick: ${selectedPoint.goals.map((g) => GOAL_LABELS[g]).join(", ")}`
            : ""}
        </div>
      ) : null}

      {showApplyRow && onApply && distinctPicks > 1 ? (
        <div className="flex flex-wrap items-center gap-2 pt-1" data-testid="tuning-pareto-apply-row">
          <span className="text-ui-xs text-foreground-subtle">Apply goal preset:</span>
          {picks.map(([goal, idx]) => {
            const candidate = profile.candidates[idx];
            return (
              <Button
                key={goal}
                type="button"
                variant={goal === profile.goal ? "secondary" : "outline"}
                size="xs"
                disabled={disabled || goal === profile.goal}
                title={candidate ? describeTuningKnobs(candidate.knobs) : undefined}
                onClick={() => onApply(goal)}
              >
                {goal === profile.goal ? `${GOAL_LABELS[goal]} (applied)` : GOAL_LABELS[goal]}
              </Button>
            );
          })}
        </div>
      ) : null}
    </ChartCard>
  );
}
