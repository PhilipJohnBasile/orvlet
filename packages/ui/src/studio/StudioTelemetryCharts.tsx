/**
 * Pure vector SVG telemetry charts for Studio and Training & Lab:
 *   - `LossCurveChart`: real recorded train + validation loss trajectories (never synthesized)
 *   - `BaselineComparisonChart`: 4-bar held-out loss comparison (Uniform, Unigram, Untrained, Trained)
 *   - `LrScheduleSparkline`: exact analytical warmup + cosine decay curve for Scratch Architect
 */
import { lrSchedulePoints } from "./scratchArchitectModel.js";

export interface LossPoint {
  readonly step: number;
  readonly loss: number;
}

export function LossCurveChart({
  trainPoints,
  validationPoints,
  bestPoint,
  compact = false,
}: {
  trainPoints: readonly LossPoint[];
  validationPoints: readonly LossPoint[];
  bestPoint?: LossPoint;
  compact?: boolean;
}) {
  const all = [...trainPoints, ...validationPoints].filter((p) => Number.isFinite(p.loss));
  if (all.length < 2) return null;

  const width = compact ? 280 : 440;
  const height = compact ? 92 : 144;
  const padLeft = 36;
  const padRight = 10;
  const padTop = 10;
  const padBottom = 22;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const minStep = Math.min(...all.map((p) => p.step));
  const maxStep = Math.max(...all.map((p) => p.step));
  const stepSpan = Math.max(1, maxStep - minStep);

  const rawMinLoss = Math.min(...all.map((p) => p.loss));
  const rawMaxLoss = Math.max(...all.map((p) => p.loss));
  const lossPad = Math.max((rawMaxLoss - rawMinLoss) * 0.08, 0.05);
  const minLoss = Math.max(0, rawMinLoss - lossPad);
  const maxLoss = rawMaxLoss + lossPad;
  const lossSpan = Math.max(1e-6, maxLoss - minLoss);

  const x = (step: number) => padLeft + ((step - minStep) / stepSpan) * plotW;
  const y = (loss: number) => padTop + (1 - (loss - minLoss) / lossSpan) * plotH;
  const toPath = (points: readonly LossPoint[]) =>
    points.map((p, idx) => `${idx === 0 ? "M" : "L"}${x(p.step).toFixed(1)},${y(p.loss).toFixed(1)}`).join(" ");

  const midLoss = (minLoss + maxLoss) / 2;

  return (
    <div className="space-y-1.5" data-testid="studio-loss-chart">
      <div className="flex flex-wrap items-center justify-between gap-2 text-ui-xs">
        <span className="font-medium text-foreground">Loss trajectory</span>
        <div className="flex items-center gap-3 text-foreground-subtle">
          {trainPoints.length >= 2 ? (
            <span className="inline-flex items-center gap-1.5">
              <span className="h-0.5 w-3 rounded-full bg-primary" />
              Train
            </span>
          ) : null}
          {validationPoints.length >= 1 ? (
            <span className="inline-flex items-center gap-1.5">
              <span className="h-0.5 w-3 rounded-full bg-[var(--color-success)]" />
              Validation
            </span>
          ) : null}
        </div>
      </div>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="w-full overflow-visible rounded-lg border border-border bg-surface"
        role="img"
        aria-label={`Training and validation loss from step ${minStep} to ${maxStep}`}
      >
        {[minLoss, midLoss, maxLoss].map((tick) => {
          const ty = y(tick);
          return (
            <g key={tick.toFixed(4)}>
              <line
                x1={padLeft}
                x2={width - padRight}
                y1={ty}
                y2={ty}
                stroke="var(--color-border)"
                strokeDasharray="2 3"
                strokeWidth="1"
              />
              <text
                x={padLeft - 5}
                y={ty + 3}
                textAnchor="end"
                className="fill-foreground-subtlest font-mono text-ui-2xs"
              >
                {tick.toFixed(2)}
              </text>
            </g>
          );
        })}
        <text
          x={padLeft}
          y={height - 6}
          textAnchor="start"
          className="fill-foreground-subtlest font-mono text-ui-2xs"
        >
          step {minStep}
        </text>
        <text
          x={width - padRight}
          y={height - 6}
          textAnchor="end"
          className="fill-foreground-subtlest font-mono text-ui-2xs"
        >
          step {maxStep}
        </text>
        {trainPoints.length >= 2 ? (
          <path
            d={toPath(trainPoints)}
            fill="none"
            stroke="var(--color-primary)"
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        ) : null}
        {validationPoints.length >= 2 ? (
          <path
            d={toPath(validationPoints)}
            fill="none"
            stroke="var(--color-success)"
            strokeWidth="1.75"
            strokeDasharray="4 2.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        ) : null}
        {validationPoints.map((pt) => (
          <circle
            key={`val-${pt.step}`}
            cx={x(pt.step)}
            cy={y(pt.loss)}
            r={bestPoint && bestPoint.step === pt.step ? 3.5 : 2.25}
            fill="var(--color-success)"
            stroke="var(--color-surface)"
            strokeWidth="1"
          />
        ))}
      </svg>
    </div>
  );
}

export function BaselineComparisonChart({
  uniformLoss,
  unigramLoss,
  untrainedLoss,
  trainedLoss,
}: {
  uniformLoss: number;
  unigramLoss: number;
  untrainedLoss: number;
  trainedLoss: number;
}) {
  const rows = [
    { id: "uniform", label: "Uniform baseline", value: uniformLoss, accent: false },
    { id: "unigram", label: "Unigram baseline", value: unigramLoss, accent: false },
    { id: "untrained", label: "Untrained model", value: untrainedLoss, accent: false },
    { id: "trained", label: "Trained model", value: trainedLoss, accent: true },
  ];
  const maxVal = Math.max(...rows.map((r) => r.value), 0.001);
  const improvement = untrainedLoss - trainedLoss;

  return (
    <div className="space-y-2 rounded-lg border border-border bg-surface p-3" data-testid="studio-baseline-chart">
      <div className="flex flex-wrap items-center justify-between gap-2 text-ui-xs">
        <span className="font-medium text-foreground">Held-out loss vs. baselines (lower is better)</span>
        <span className="font-mono tabular-nums text-[var(--color-success)]">
          {improvement >= 0 ? `−${improvement.toFixed(3)}` : `+${Math.abs(improvement).toFixed(3)}`} vs untrained
        </span>
      </div>
      <div className="space-y-1.5">
        {rows.map((row) => {
          const pct = Math.max(4, Math.min(100, (row.value / maxVal) * 100));
          return (
            <div key={row.id} className="grid grid-cols-[120px_minmax(0,1fr)_52px] items-center gap-2 text-ui-xs">
              <span className={row.accent ? "font-medium text-foreground" : "text-foreground-subtle"}>
                {row.label}
              </span>
              <div className="h-2 overflow-hidden rounded-full bg-background">
                <div
                  className={`h-full rounded-full ${row.accent ? "bg-[var(--color-success)]" : "bg-foreground-subtlest/55"}`}
                  style={{ width: `${pct.toFixed(1)}%` }}
                />
              </div>
              <span className={`text-right font-mono tabular-nums ${row.accent ? "font-medium text-foreground" : "text-foreground-subtle"}`}>
                {row.value.toFixed(3)}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function LrScheduleSparkline({
  steps,
  warmupSteps,
  peakLr,
  evalEvery,
}: {
  steps: number;
  warmupSteps: number;
  peakLr: number;
  evalEvery: number;
}) {
  const safeSteps = Math.max(1, steps);
  const safeLr = Math.max(1e-6, peakLr);
  const points = lrSchedulePoints(safeSteps, warmupSteps, safeLr, 44);
  const width = 264;
  const height = 54;
  const padX = 6;
  const padY = 6;
  const plotW = width - padX * 2;
  const plotH = height - padY * 2;

  const x = (step: number) => padX + (step / safeSteps) * plotW;
  const y = (lr: number) => padY + (1 - lr / (safeLr * 1.08)) * plotH;
  const d = points
    .map((pt, idx) => `${idx === 0 ? "M" : "L"}${x(pt.step).toFixed(1)},${y(pt.lr).toFixed(1)}`)
    .join(" ");
  const evalCount = Math.min(16, Math.floor(safeSteps / Math.max(1, evalEvery)));

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2 text-ui-sm">
        <span className="truncate font-medium text-foreground">LR schedule</span>
        <span className="shrink-0 whitespace-nowrap font-mono text-ui-xs tabular-nums text-foreground-subtle">
          {safeLr.toExponential(1)} → {(safeLr * 0.1).toExponential(1)}
        </span>
      </div>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="w-full rounded-lg border border-border bg-surface"
        role="img"
        aria-label={`Learning rate warmup over ${warmupSteps} steps then cosine decay over ${safeSteps} steps`}
      >
        {warmupSteps > 0 && warmupSteps < safeSteps ? (
          <line
            x1={x(warmupSteps)}
            x2={x(warmupSteps)}
            y1={padY}
            y2={height - padY}
            stroke="var(--color-border-hover)"
            strokeDasharray="2 2"
          />
        ) : null}
        {Array.from({ length: evalCount }, (_, idx) => {
          const step = (idx + 1) * Math.max(1, evalEvery);
          if (step > safeSteps) return null;
          return (
            <line
              key={step}
              x1={x(step)}
              x2={x(step)}
              y1={height - padY - 3}
              y2={height - padY}
              stroke="var(--color-foreground-subtle)"
              strokeWidth="1"
            />
          );
        })}
        <path
          d={d}
          fill="none"
          stroke="var(--color-primary)"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
      <div className="flex items-center justify-between gap-2 font-mono text-ui-xs tabular-nums text-foreground-subtle">
        <span>step 0</span>
        {warmupSteps > 0 && warmupSteps < safeSteps ? <span>warmup {warmupSteps}</span> : null}
        <span>step {safeSteps}</span>
      </div>
    </div>
  );
}
