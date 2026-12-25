// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Row 2926 (specs/speed-quality-frontier-row-2926.md): interactive SVG Pareto frontier scatter and
// step chart for one model family. Uses semantic design tokens and text-ui-* typography only.
import type { KeyboardEvent } from "react";
import {
  computeParetoFrontier,
  engineDisplayName,
  isOrvletVariant,
  isScoredFrontierPoint,
  type FrontierFamily,
  type FrontierPoint,
} from "@orvlet/shared/speed-quality-frontier";

const VIEW_WIDTH = 640;
const VIEW_HEIGHT = 276;
const PAD_LEFT = 64;
const PAD_RIGHT = 28;
const PAD_TOP = 24;
const PLOT_BOTTOM = 186;
const UNMEASURED_BAND_TOP = 202;
const UNMEASURED_BAND_Y = 224;
const AXIS_LABEL_Y = 264;

const COMPETITOR_SERIES_COLORS = [
  "var(--color-usage-chart-1)",
  "var(--color-usage-chart-2)",
  "var(--color-usage-chart-3)",
  "var(--color-usage-chart-4)",
  "var(--color-usage-chart-5)",
  "var(--color-usage-chart-6)",
] as const;

export function competitorColorFor(engine: string, competitorOrder: readonly string[]): string {
  const index = Math.max(0, competitorOrder.indexOf(engine));
  return COMPETITOR_SERIES_COLORS[index % COMPETITOR_SERIES_COLORS.length]!;
}

/** Build a monotone Pareto step polyline (ascending speed, descending quality) for scored competitors. */
export function buildParetoStepPath(
  points: readonly FrontierPoint[],
  xOf: (decodeTps: number) => number,
  yOf: (quality: number) => number,
): string {
  const edge = computeParetoFrontier(points).toSorted((a, b) => a.decodeTps - b.decodeTps);
  if (edge.length < 2) return "";
  const commands: string[] = [];
  edge.forEach((point, idx) => {
    const px = xOf(point.decodeTps).toFixed(1);
    const py = yOf(point.quality ?? 0).toFixed(1);
    if (idx === 0) {
      commands.push(`M ${px} ${py}`);
    } else {
      const prevY = yOf(edge[idx - 1]!.quality ?? 0).toFixed(1);
      commands.push(`L ${px} ${prevY} L ${px} ${py}`);
    }
  });
  return commands.join(" ");
}

function niceSpeedTicks(maxSpeed: number): readonly number[] {
  const rawStep = maxSpeed / 4;
  const magnitude = 10 ** Math.floor(Math.log10(Math.max(1, rawStep)));
  const scaled = rawStep / magnitude;
  const step = scaled <= 1 ? magnitude : scaled <= 2 ? 2 * magnitude : scaled <= 5 ? 5 * magnitude : 10 * magnitude;
  const ticks: number[] = [0];
  for (let value = step; value <= maxSpeed * 1.01; value += step) ticks.push(Math.round(value));
  return ticks;
}

export function SpeedQualityFrontierChart({
  family,
  selectedEngine,
  onSelectEngine,
}: {
  family: FrontierFamily;
  selectedEngine: string | null;
  onSelectEngine: (engine: string) => void;
}) {
  const plotWidth = VIEW_WIDTH - PAD_LEFT - PAD_RIGHT;
  const plotHeight = PLOT_BOTTOM - PAD_TOP;
  const maxMeasured = Math.max(10, ...family.points.map((point) => point.decodeTps));
  const maxX = Math.ceil((maxMeasured * 1.15) / 10) * 10;

  const xOf = (tps: number) => PAD_LEFT + (tps / maxX) * plotWidth;
  const yOf = (quality: number) => PLOT_BOTTOM - quality * plotHeight;

  const competitors = family.points.filter((point) => !isOrvletVariant(point.engine));
  const competitorOrder = competitors.map((point) => point.engine);
  const paretoPath = buildParetoStepPath(competitors, xOf, yOf);
  const fastestCompetitor = competitors.reduce<FrontierPoint | null>(
    (best, point) => (!best || point.decodeTps > best.decodeTps ? point : best),
    null,
  );
  const hasUnscored = family.points.some((point) => !isScoredFrontierPoint(point));
  const speedTicks = niceSpeedTicks(maxX);

  // Offset vertically inside the unmeasured band when two speed-only points sit within 24px horizontally.
  const unmeasuredSlots = new Map<string, number>();
  const unscoredSorted = family.points
    .filter((point) => !isScoredFrontierPoint(point))
    .toSorted((a, b) => a.decodeTps - b.decodeTps);
  const placedXs: { x: number; row: number }[] = [];
  for (const point of unscoredSorted) {
    const px = xOf(point.decodeTps);
    let row = 0;
    while (placedXs.some((prev) => prev.row === row && Math.abs(prev.x - px) < 22)) row = (row + 1) % 3;
    placedXs.push({ x: px, row });
    unmeasuredSlots.set(point.engine, UNMEASURED_BAND_Y + (row === 0 ? 0 : row === 1 ? -11 : 11));
  }

  const handlePointKeyDown = (event: KeyboardEvent<SVGGElement>, index: number) => {
    const ordered = family.points;
    if (ordered.length === 0) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      onSelectEngine(ordered[index]!.engine);
    } else if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      event.preventDefault();
      onSelectEngine(ordered[(index + 1) % ordered.length]!.engine);
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      event.preventDefault();
      onSelectEngine(ordered[(index - 1 + ordered.length) % ordered.length]!.engine);
    }
  };

  return (
    <div className="rounded-lg border border-border bg-surface p-3" data-testid="speed-quality-chart">
      <svg
        viewBox={`0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`}
        className="h-auto w-full text-foreground-subtle"
        role="img"
        aria-label={`${family.displayName}: decode tokens per second versus quality score across engines`}
      >
        {/* Horizontal quality gridlines */}
        {[0, 0.5, 1].map((q) => (
          <g key={q}>
            <line
              x1={PAD_LEFT}
              y1={yOf(q)}
              x2={VIEW_WIDTH - PAD_RIGHT}
              y2={yOf(q)}
              stroke="var(--color-border)"
              strokeDasharray={q === 0 ? undefined : "3 3"}
            />
            <text
              x={PAD_LEFT - 10}
              y={yOf(q) + 3}
              textAnchor="end"
              className="fill-foreground-subtle text-ui-2xs font-mono"
            >
              {`${Math.round(q * 100)}%`}
            </text>
          </g>
        ))}

        {/* Vertical speed ticks */}
        {speedTicks.map((tick) => {
          const tx = xOf(tick);
          return (
            <g key={tick}>
              <line x1={tx} y1={PAD_TOP} x2={tx} y2={PLOT_BOTTOM} stroke="var(--color-border)" opacity={0.45} />
              <text x={tx} y={AXIS_LABEL_Y - 14} textAnchor="middle" className="fill-foreground-subtle text-ui-2xs font-mono">
                {tick}
              </text>
            </g>
          );
        })}

        {/* Primary axes */}
        <line x1={PAD_LEFT} y1={PAD_TOP} x2={PAD_LEFT} y2={PLOT_BOTTOM} stroke="var(--color-border-hover)" />
        <line x1={PAD_LEFT} y1={PLOT_BOTTOM} x2={VIEW_WIDTH - PAD_RIGHT} y2={PLOT_BOTTOM} stroke="var(--color-border-hover)" />

        {/* Unmeasured quality band so speed-only points are never plotted inside 0%-100% quality */}
        {hasUnscored ? (
          <g data-testid="speed-quality-unmeasured-band">
            <rect
              x={PAD_LEFT}
              y={UNMEASURED_BAND_TOP}
              width={plotWidth}
              height={40}
              rx={4}
              fill="var(--color-card)"
              stroke="var(--color-border)"
              strokeDasharray="3 3"
            />
            <text x={PAD_LEFT - 10} y={UNMEASURED_BAND_Y + 3} textAnchor="end" className="fill-foreground-subtlest text-ui-2xs">
              No score
            </text>
          </g>
        ) : null}

        {/* Axis titles */}
        <text x={PAD_LEFT + plotWidth / 2} y={AXIS_LABEL_Y} textAnchor="middle" className="fill-foreground-subtle text-ui-2xs">
          Decode speed (tokens per second)
        </text>
        <text
          x={14}
          y={PAD_TOP + plotHeight / 2}
          textAnchor="middle"
          transform={`rotate(-90 14 ${PAD_TOP + plotHeight / 2})`}
          className="fill-foreground-subtle text-ui-2xs"
        >
          Quality score
        </text>

        {/* Fastest competitor vertical reference */}
        {fastestCompetitor ? (
          <line
            x1={xOf(fastestCompetitor.decodeTps)}
            y1={PAD_TOP}
            x2={xOf(fastestCompetitor.decodeTps)}
            y2={hasUnscored ? UNMEASURED_BAND_TOP + 40 : PLOT_BOTTOM}
            stroke="var(--color-foreground-subtlest)"
            strokeDasharray="4 4"
            opacity={0.7}
          />
        ) : null}

        {/* Competitor 2D Pareto step frontier */}
        {paretoPath ? (
          <path
            d={paretoPath}
            fill="none"
            stroke="var(--color-foreground)"
            strokeWidth={1.75}
            strokeDasharray="5 3"
            opacity={0.75}
            data-testid="speed-quality-pareto-line"
          />
        ) : null}

        {/* Interactive focusable engine points */}
        {family.points.map((point, index) => {
          const scored = isScoredFrontierPoint(point);
          const px = xOf(point.decodeTps);
          const py = scored ? yOf(point.quality) : (unmeasuredSlots.get(point.engine) ?? UNMEASURED_BAND_Y);
          const isOrvlet = isOrvletVariant(point.engine);
          const selected = selectedEngine === point.engine;
          const color = isOrvlet ? "var(--color-brand)" : competitorColorFor(point.engine, competitorOrder);
          const label = engineDisplayName(point.engine);
          const qualityText = scored ? `${Math.round(point.quality * 100)}% quality` : "quality unmeasured";

          return (
            <g
              key={point.engine}
              role="button"
              tabIndex={0}
              aria-label={`${label}: ${point.decodeTps} tokens per second, ${qualityText}`}
              aria-pressed={selected}
              data-testid="speed-quality-point"
              data-engine={point.engine}
              data-scored={scored ? "true" : "false"}
              className="cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              onClick={() => onSelectEngine(point.engine)}
              onMouseEnter={() => onSelectEngine(point.engine)}
              onFocus={() => onSelectEngine(point.engine)}
              onKeyDown={(event) => handlePointKeyDown(event, index)}
            >
              {selected ? (
                <circle cx={px} cy={py} r={10} fill="none" stroke="var(--color-ring)" strokeWidth={2} />
              ) : null}
              {isOrvlet ? (
                <polygon
                  points={`${px},${py - 6.5} ${px + 6.5},${py} ${px},${py + 6.5} ${px - 6.5},${py}`}
                  fill={color}
                  stroke="var(--color-background)"
                  strokeWidth={1.5}
                />
              ) : (
                <circle
                  cx={px}
                  cy={py}
                  r={5.5}
                  fill="var(--color-card)"
                  stroke={color}
                  strokeWidth={2.25}
                />
              )}
              <title>{`${label}: ${point.decodeTps} tok/s, ${qualityText}`}</title>
            </g>
          );
        })}
      </svg>

      {/* Calm legend */}
      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-border pt-2 text-ui-xs text-foreground-subtle">
        <span className="inline-flex items-center gap-1.5">
          <span className="inline-block size-2.5 rotate-45 bg-brand" aria-hidden="true" />
          Orvlet variant (diamond)
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="inline-block size-2.5 rounded-full border-2 border-foreground bg-card" aria-hidden="true" />
          Competing engine (ring)
        </span>
        {paretoPath ? (
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block w-4 border-t border-dashed border-foreground" aria-hidden="true" />
            Competitor Pareto frontier
          </span>
        ) : null}
        {hasUnscored ? (
          <span className="text-foreground-subtlest">
            Lower band holds same-Mac speed receipts whose quality suite has not run yet.
          </span>
        ) : null}
      </div>
    </div>
  );
}
