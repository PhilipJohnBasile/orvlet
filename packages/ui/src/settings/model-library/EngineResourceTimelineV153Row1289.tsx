/**
 * Settings → Model library → Engine resource utilization (specs/engine-resource-utilization-timeline-row1289-v153.md).
 * Samples live only in this mounted tab and are accepted only while an engine generation is active.
 * Every plotted percentage names its counter, scope, confidence and sample time; the Neural Engine
 * has no public counter and is always shown as unavailable.
 */
import { useEffect, useState } from "react";
import type { OrvletEngineResourceUtilization } from "@orvlet/shared/orvlet-engine-monitor";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";

export interface EngineResourceTimelinePoint {
  sampledAt: number;
  cpuPercent: number | null | undefined;
  gpuPercent: number | null | undefined;
  /** Seconds between the two CPU counter reads behind `cpuPercent`. */
  cpuWindowSeconds?: number | null | undefined;
}

const WINDOW_SECONDS = 60;
const MAX_POINTS = 62;
const WIDTH = 520;
const HEIGHT = 144;
const LEFT = 34;
const RIGHT = 8;
const TOP = 10;
const BOTTOM = 22;

/** What each series reads, as the spec documents it. */
export const ENGINE_RESOURCE_SERIES = {
  cpuPercent: {
    name: "CPU",
    counter: "Mach host_processor_info tick deltas",
    scope: "all logical cores, whole Mac",
    confidence: "documented counter",
  },
  gpuPercent: {
    name: "GPU",
    counter: "IORegistry AGXAccelerator Device Utilization %",
    scope: "whole GPU, all processes",
    confidence: "best effort, undocumented property",
  },
} as const;

export function appendEngineResourceSample(
  previous: readonly EngineResourceTimelinePoint[],
  sample: Pick<OrvletEngineResourceUtilization, "sampledAt" | "cpuPercent" | "gpuPercent" | "cpuWindowSeconds"> | null | undefined,
  generating: boolean,
): EngineResourceTimelinePoint[] {
  if (!generating || !sample || !Number.isFinite(sample.sampledAt)) return [...previous];
  const lastAt = previous[previous.length - 1]?.sampledAt;
  if (lastAt !== undefined && sample.sampledAt <= lastAt) return [...previous];
  const cutoff = sample.sampledAt - WINDOW_SECONDS;
  return [
    ...previous.filter((point) => point.sampledAt >= cutoff),
    {
      sampledAt: sample.sampledAt,
      cpuPercent: sample.cpuPercent,
      gpuPercent: sample.gpuPercent,
      cpuWindowSeconds: sample.cpuWindowSeconds,
    },
  ].slice(-MAX_POINTS);
}

function usable(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100;
}

function pointX(sampledAt: number, lastAt: number): number {
  return LEFT + ((sampledAt - (lastAt - WINDOW_SECONDS)) / WINDOW_SECONDS) * (WIDTH - LEFT - RIGHT);
}

function pointY(value: number): number {
  return TOP + (1 - value / 100) * (HEIGHT - TOP - BOTTOM);
}

export function engineResourceTimelinePath(
  points: readonly EngineResourceTimelinePoint[],
  metric: "cpuPercent" | "gpuPercent",
): string {
  if (points.length === 0) return "";
  const lastAt = points[points.length - 1]!.sampledAt;
  let path = "";
  let open = false;
  for (const point of points) {
    const value = point[metric];
    if (!usable(value)) {
      open = false;
      continue;
    }
    path += `${open ? "L" : "M"}${pointX(point.sampledAt, lastAt).toFixed(1)},${pointY(value).toFixed(1)} `;
    open = true;
  }
  return path.trim();
}

function localTime(unixSeconds: number): string {
  return new Date(unixSeconds * 1000).toLocaleTimeString("en-US");
}

/** One plotted point's description: value, local time, counter and confidence. */
export function engineResourcePointTitle(point: EngineResourceTimelinePoint, metric: "cpuPercent" | "gpuPercent"): string {
  const series = ENGINE_RESOURCE_SERIES[metric];
  const value = point[metric];
  const reading = usable(value) ? `${value.toFixed(1)}%` : "not available";
  const window = metric === "cpuPercent" && typeof point.cpuWindowSeconds === "number"
    ? `, over ${point.cpuWindowSeconds.toFixed(1)} s`
    : "";
  return `${series.name} ${reading} at ${localTime(point.sampledAt)} (${series.counter}${window}; ${series.confidence})`;
}

function latestValue(points: readonly EngineResourceTimelinePoint[], metric: "cpuPercent" | "gpuPercent"): number | undefined {
  const value = points[points.length - 1]?.[metric];
  return usable(value) ? value : undefined;
}

function formatPercent(value: number | undefined): string {
  return value === undefined ? "Not available" : `${value.toFixed(1)}%`;
}

export function EngineResourceTimelineV153Row1289({
  sample,
  generating,
}: {
  sample?: OrvletEngineResourceUtilization | null;
  generating: boolean;
}) {
  const [points, setPoints] = useState<EngineResourceTimelinePoint[]>([]);
  const sampledAt = sample?.sampledAt;
  const cpuPercent = sample?.cpuPercent;
  const gpuPercent = sample?.gpuPercent;
  const cpuWindowSeconds = sample?.cpuWindowSeconds;
  useEffect(() => {
    if (generating) setPoints([]);
  }, [generating]);
  useEffect(() => {
    if (!generating || sampledAt === undefined) return;
    setPoints((current) => appendEngineResourceSample(current, { sampledAt, cpuPercent, gpuPercent, cpuWindowSeconds }, true));
  }, [generating, sampledAt, cpuPercent, gpuPercent, cpuWindowSeconds]);

  const cpu = latestValue(points, "cpuPercent");
  const gpu = latestValue(points, "gpuPercent");
  const cpuPath = engineResourceTimelinePath(points, "cpuPercent");
  const gpuPath = engineResourceTimelinePath(points, "gpuPercent");
  const latest = points[points.length - 1];
  const lastAt = latest?.sampledAt ?? 0;
  const timeLabel = generating ? "Current generation" : points.length ? "Last generation" : "Waiting for generation";
  const description = `CPU and GPU utilization for the ${timeLabel.toLowerCase()}. CPU ${formatPercent(cpu)}. GPU ${formatPercent(gpu)}, best effort. Apple Neural Engine utilization unavailable.`;

  return (
    <SettingsGroupCard>
      <section className="space-y-2 px-4 py-3" data-testid="engine-resource-utilization" aria-labelledby="engine-resource-utilization-title">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 id="engine-resource-utilization-title" className="text-ui-base font-medium text-foreground">
            CPU and GPU utilization
          </h3>
          <span className="text-ui-xs text-foreground-subtle" data-testid="engine-resource-utilization-period">
            {timeLabel} · last 60 seconds
          </span>
        </div>
        <p className="text-ui-xs text-foreground-subtle" data-testid="engine-resource-utilization-latest">
          CPU {formatPercent(cpu)} · GPU {formatPercent(gpu)} (best effort)
          {latest ? ` · latest sample ${localTime(latest.sampledAt)}` : ""}
          {latest && typeof latest.cpuWindowSeconds === "number" ? ` · CPU window ${latest.cpuWindowSeconds.toFixed(1)} s` : ""}
        </p>
        <svg
          viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
          className="h-36 w-full overflow-visible text-foreground-subtle"
          role="img"
          aria-label={description}
          data-testid="engine-resource-utilization-chart"
        >
          {[0, 50, 100].map((percent) => {
            const y = pointY(percent);
            return (
              <g key={percent}>
                <line x1={LEFT} x2={WIDTH - RIGHT} y1={y} y2={y} stroke="var(--color-border)" strokeWidth="1" />
                <text x={LEFT - 5} y={y + 3} textAnchor="end" fill="currentColor" className="text-ui-2xs">
                  {percent}%
                </text>
              </g>
            );
          })}
          <text x={LEFT} y={HEIGHT - 4} textAnchor="start" fill="currentColor" className="text-ui-2xs">60s ago</text>
          <text x={WIDTH - RIGHT} y={HEIGHT - 4} textAnchor="end" fill="currentColor" className="text-ui-2xs">now</text>
          <path d={cpuPath} fill="none" stroke="var(--color-brand)" strokeWidth="2" vectorEffect="non-scaling-stroke" />
          <path d={gpuPath} fill="none" stroke="var(--color-icon-blue)" strokeWidth="2" strokeDasharray="4 3" vectorEffect="non-scaling-stroke" />
          {(["cpuPercent", "gpuPercent"] as const).flatMap((metric) =>
            points.flatMap((point) => {
              const value = point[metric];
              if (!usable(value)) return [];
              return [
                <circle
                  key={`${metric}-${point.sampledAt}`}
                  cx={pointX(point.sampledAt, lastAt)}
                  cy={pointY(value)}
                  r={4}
                  fill="transparent"
                  data-testid={`engine-resource-point-${metric === "cpuPercent" ? "cpu" : "gpu"}`}
                >
                  <title>{engineResourcePointTitle(point, metric)}</title>
                </circle>,
              ];
            }),
          )}
        </svg>
        <ul className="space-y-1 text-ui-xs text-foreground-subtle" aria-label="Utilization series">
          <li className="flex items-center gap-1.5" data-testid="engine-resource-cpu-source">
            <span className="h-0.5 w-3 shrink-0 bg-brand" aria-hidden="true" />
            CPU (host-wide): {ENGINE_RESOURCE_SERIES.cpuPercent.counter} across {ENGINE_RESOURCE_SERIES.cpuPercent.scope}; {ENGINE_RESOURCE_SERIES.cpuPercent.confidence}.
          </li>
          <li className="flex items-center gap-1.5" data-testid="engine-resource-gpu-source">
            <span className="h-0.5 w-3 shrink-0 border-t-2 border-dashed border-icon-blue" aria-hidden="true" />
            GPU (best effort): {ENGINE_RESOURCE_SERIES.gpuPercent.counter} for the {ENGINE_RESOURCE_SERIES.gpuPercent.scope}; may be unavailable on this Mac.
          </li>
          <li data-testid="engine-resource-ane-status">
            Apple Neural Engine (ANE): Unavailable. macOS has no public utilization counter for it, so nothing is plotted or inferred.
          </li>
        </ul>
        {points.length === 0 ? (
          <p className="text-ui-xs text-foreground-subtle" data-testid="engine-resource-utilization-empty">
            {generating ? "Waiting for the first utilization sample…" : "Start a generation to collect a timeline."}
          </p>
        ) : null}
      </section>
    </SettingsGroupCard>
  );
}
