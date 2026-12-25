import { memo, useMemo } from "react";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";

export interface TtftDistributionBucket {
  label: string;
  count: number;
  ratio: number;
}

export interface TtftDistributionSummary {
  samples: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
  buckets: TtftDistributionBucket[];
}

export interface TtftSampleRecord {
  timeToFirstTokenMilliseconds?: number | null;
  firstTokenMs?: number | null;
  ttftMs?: number | null;
}

export function computeTtftDistribution(
  recent: ReadonlyArray<TtftSampleRecord>,
): TtftDistributionSummary | null {
  const values = recent
    .map((entry) => entry.timeToFirstTokenMilliseconds ?? entry.firstTokenMs ?? entry.ttftMs)
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0)
    .sort((a, b) => a - b);

  if (values.length === 0) return null;

  const pickPercentile = (p: number): number => {
    const index = Math.min(values.length - 1, Math.max(0, Math.floor((values.length - 1) * p)));
    return Math.round(values[index] ?? 0);
  };

  const bounds: ReadonlyArray<{ label: string; max: number }> = [
    { label: "<150ms", max: 150 },
    { label: "150-400ms", max: 400 },
    { label: "0.4-1s", max: 1000 },
    { label: "1-2.5s", max: 2500 },
    { label: ">2.5s", max: Number.POSITIVE_INFINITY },
  ];

  const counts = bounds.map(() => 0);
  for (const ms of values) {
    const bucketIdx = bounds.findIndex((b) => ms < b.max);
    const idx = bucketIdx >= 0 ? bucketIdx : counts.length - 1;
    counts[idx] = (counts[idx] ?? 0) + 1;
  }

  const maxCount = Math.max(1, ...counts);
  return {
    samples: values.length,
    p50Ms: pickPercentile(0.5),
    p95Ms: pickPercentile(0.95),
    maxMs: Math.round(values.at(-1) ?? 0),
    buckets: bounds.map((bound, idx) => ({
      label: bound.label,
      count: counts[idx] ?? 0,
      ratio: (counts[idx] ?? 0) / maxCount,
    })),
  };
}

function TTFTDistributionCardImpl({
  recent,
}: {
  recent: ReadonlyArray<TtftSampleRecord>;
}) {
  const summary = useMemo(() => computeTtftDistribution(recent), [recent]);

  if (!summary) return null;

  return (
    <SettingsGroupCard>
      <div className="space-y-2.5 p-4" data-testid="engine-ttft-distribution">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <p className="text-ui-base font-medium text-foreground">TTFT distribution</p>
            <p className="text-ui-xs text-foreground-subtle">
              Time-to-first-token latency across the last {summary.samples} local requests
            </p>
          </div>
          <div className="flex items-center gap-3 font-mono text-ui-xs tabular-nums text-foreground-subtle">
            <span>p50 {summary.p50Ms}ms</span>
            <span>p95 {summary.p95Ms}ms</span>
            <span>max {summary.maxMs}ms</span>
          </div>
        </div>
        <div className="grid grid-cols-5 items-end gap-2 pt-1">
          {summary.buckets.map((bucket) => (
            <div key={bucket.label} className="flex flex-col items-center gap-1">
              <div className="flex h-12 w-full items-end rounded-md bg-surface/70 p-1">
                <div
                  className="w-full rounded-sm bg-brand/80 transition-all"
                  style={{ height: `${bucket.count > 0 ? Math.max(12, Math.round(bucket.ratio * 100)) : 0}%` }}
                  title={`${bucket.label}: ${bucket.count} request${bucket.count === 1 ? "" : "s"}`}
                />
              </div>
              <span className="font-mono text-ui-xs tabular-nums text-foreground-subtle">
                {bucket.label}
              </span>
            </div>
          ))}
        </div>
      </div>
    </SettingsGroupCard>
  );
}

export const TTFTDistributionCard = memo(TTFTDistributionCardImpl);
