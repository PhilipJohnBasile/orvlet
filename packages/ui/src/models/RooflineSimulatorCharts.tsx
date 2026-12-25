// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// SVG visualizations for the Apple Silicon Roofline & KV-Cache Bandwidth Simulator
// (row 3282, promoting science-001; specs/roofline-and-concurrency-bench.md).
// Uses DESIGN.md semantic tokens and text-ui-* typography only.
import type { RooflineSimulationResult } from "@orvlet/shared/roofline-simulator";

const ROOFLINE_W = 520;
const ROOFLINE_H = 210;
const PAD_L = 54;
const PAD_R = 20;
const PAD_T = 20;
const PAD_B = 34;

const CURVE_W = 520;
const CURVE_H = 210;

function formatCompactTokens(tokens: number): string {
  return tokens >= 1024 ? `${Math.round(tokens / 1024)}K` : String(tokens);
}

/** Log-log hardware roofline plotting memory-bandwidth slope, FP16 compute ceiling, ridge point, and operating points. */
export function RooflinePhysicsChart({ result }: { readonly result: RooflineSimulationResult }) {
  const plotW = ROOFLINE_W - PAD_L - PAD_R;
  const plotH = ROOFLINE_H - PAD_T - PAD_B;
  const minLogX = Math.log10(0.25);
  const maxLogX = Math.log10(2048);
  const minTflops = 0.05;
  const maxTflops = Math.max(result.chip.fp16Tflops * 2, 10);
  const minLogY = Math.log10(minTflops);
  const maxLogY = Math.log10(maxTflops);

  const clampLog = (val: number, min: number, max: number) => Math.max(min, Math.min(max, Math.log10(Math.max(val, 1e-6))));
  const xOf = (ai: number) => PAD_L + ((clampLog(ai, minLogX, maxLogX) - minLogX) / (maxLogX - minLogX)) * plotW;
  const yOf = (tflops: number) => ROOFLINE_H - PAD_B - ((clampLog(tflops, minLogY, maxLogY) - minLogY) / (maxLogY - minLogY)) * plotH;

  const ridgeX = xOf(result.ridgePointFlopsPerByte);
  const ceilY = yOf(result.chip.fp16Tflops);
  const bwTflopsAtMinX = (0.25 * result.chip.memoryBandwidthGBps) / 1000;
  const roofStartY = yOf(bwTflopsAtMinX);
  const roofPath = `M ${PAD_L.toFixed(1)} ${roofStartY.toFixed(1)} L ${ridgeX.toFixed(1)} ${ceilY.toFixed(1)} L ${(ROOFLINE_W - PAD_R).toFixed(1)} ${ceilY.toFixed(1)}`;

  const decodeAchievedTflops = Math.min(
    result.chip.fp16Tflops,
    (result.decodeArithmeticIntensity * result.chip.memoryBandwidthGBps) / 1000,
  );
  const prefillAchievedTflops = Math.min(
    result.chip.fp16Tflops,
    (result.prefillArithmeticIntensity * result.chip.memoryBandwidthGBps) / 1000,
  );

  const decodeX = xOf(result.decodeArithmeticIntensity);
  const decodeY = yOf(decodeAchievedTflops);
  const prefillX = xOf(result.prefillArithmeticIntensity);
  const prefillY = yOf(prefillAchievedTflops);

  const xTicks = [1, 10, 100, 1000];
  const yTicks = [0.1, 1, 10, 100].filter((tick) => tick <= maxTflops);

  return (
    <div className="min-w-0 overflow-hidden rounded-lg border border-border bg-surface p-3" data-testid="roofline-svg-chart">
      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
        <p className="text-ui-xs font-medium text-foreground">Roofline ceiling (log–log)</p>
        <span className="font-mono text-ui-xs text-foreground-subtle">
          Ridge {result.ridgePointFlopsPerByte.toFixed(1)} FLOPs/B
        </span>
      </div>
      <svg
        viewBox={`0 0 ${ROOFLINE_W} ${ROOFLINE_H}`}
        className="h-auto w-full text-foreground-subtle"
        role="img"
        aria-label={`Theoretical roofline for ${result.chip.name}: ridge point ${result.ridgePointFlopsPerByte.toFixed(1)} FLOPs per byte, decode is ${result.decodeRegime}, prefill is ${result.prefillRegime}`}
      >
        {yTicks.map((tick) => {
          const py = yOf(tick);
          return (
            <g key={tick}>
              <line x1={PAD_L} y1={py} x2={ROOFLINE_W - PAD_R} y2={py} stroke="var(--color-border)" strokeDasharray="3 3" />
              <text x={PAD_L - 8} y={py + 3} textAnchor="end" className="fill-foreground-subtle text-ui-2xs font-mono">
                {tick >= 1 ? `${tick}T` : `${tick}`}
              </text>
            </g>
          );
        })}
        {xTicks.map((tick) => {
          const px = xOf(tick);
          return (
            <g key={tick}>
              <line x1={px} y1={PAD_T} x2={px} y2={ROOFLINE_H - PAD_B} stroke="var(--color-border)" opacity={0.5} />
              <text x={px} y={ROOFLINE_H - PAD_B + 14} textAnchor="middle" className="fill-foreground-subtle text-ui-2xs font-mono">
                {tick}
              </text>
            </g>
          );
        })}

        <line x1={PAD_L} y1={PAD_T} x2={PAD_L} y2={ROOFLINE_H - PAD_B} stroke="var(--color-border-hover)" />
        <line x1={PAD_L} y1={ROOFLINE_H - PAD_B} x2={ROOFLINE_W - PAD_R} y2={ROOFLINE_H - PAD_B} stroke="var(--color-border-hover)" />

        {/* Ridge vertical guide */}
        <line
          x1={ridgeX}
          y1={PAD_T}
          x2={ridgeX}
          y2={ROOFLINE_H - PAD_B}
          stroke="var(--color-foreground-subtlest)"
          strokeDasharray="4 3"
        />

        {/* Hardware roofline envelope */}
        <path d={roofPath} fill="none" stroke="var(--color-foreground)" strokeWidth={2} />

        {/* Decode operating point (diamond) */}
        <g data-testid="roofline-decode-point">
          <polygon
            points={`${decodeX},${decodeY - 6} ${decodeX + 6},${decodeY} ${decodeX},${decodeY + 6} ${decodeX - 6},${decodeY}`}
            fill="var(--color-brand)"
            stroke="var(--color-background)"
            strokeWidth={1.5}
          />
          <title>{`Decode: ${result.decodeArithmeticIntensity.toFixed(2)} FLOPs/B (${result.decodeRegime})`}</title>
        </g>

        {/* Prefill operating point (ring) */}
        <g data-testid="roofline-prefill-point">
          <circle
            cx={prefillX}
            cy={prefillY}
            r={5.5}
            fill="var(--color-card)"
            stroke="var(--color-usage-chart-2)"
            strokeWidth={2.25}
          />
          <title>{`Prefill: ${result.prefillArithmeticIntensity.toFixed(1)} FLOPs/B (${result.prefillRegime})`}</title>
        </g>

        <text x={PAD_L + plotW / 2} y={ROOFLINE_H - 4} textAnchor="middle" className="fill-foreground-subtle text-ui-2xs">
          Arithmetic intensity (FLOPs / byte)
        </text>
        <text
          x={14}
          y={PAD_T + plotH / 2}
          textAnchor="middle"
          transform={`rotate(-90 14 ${PAD_T + plotH / 2})`}
          className="fill-foreground-subtle text-ui-2xs"
        >
          Peak TFLOPS
        </text>
      </svg>
      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-border pt-2 text-ui-xs text-foreground-subtle">
        <span className="inline-flex items-center gap-1.5">
          <span className="inline-block size-2.5 rotate-45 bg-brand" aria-hidden="true" />
          Decode ({result.decodeRegime === "memory-bandwidth-bound" ? "memory-bound" : "compute-bound"})
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="inline-block size-2.5 rounded-full border-2 border-icon-blue bg-card" aria-hidden="true" />
          Prefill ({result.prefillRegime === "compute-bound" ? "compute-bound" : "memory-bound"})
        </span>
      </div>
    </div>
  );
}

/** Plots KV-cache resident memory growth vs usable RAM ceiling and theoretical decode tok/s decay from 4K to 256K. */
export function RooflineKvCurveChart({ result }: { readonly result: RooflineSimulationResult }) {
  const plotW = CURVE_W - PAD_L - PAD_R;
  const plotH = CURVE_H - PAD_T - PAD_B;
  const maxMemGiB = Math.max(
    result.usableBudgetGiB * 1.25,
    ...result.curve.map((point) => point.totalResidentGiB * 1.1),
    8,
  );
  const maxTps = Math.max(10, ...result.curve.map((point) => point.theoreticalDecodeTps * 1.15));

  const xOfIndex = (idx: number) => PAD_L + (idx / Math.max(1, result.curve.length - 1)) * plotW;
  const yMem = (gib: number) => CURVE_H - PAD_B - (Math.min(gib, maxMemGiB) / maxMemGiB) * plotH;
  const yTps = (tps: number) => CURVE_H - PAD_B - (Math.min(tps, maxTps) / maxTps) * plotH;

  const memPath = result.curve
    .map((point, idx) => `${idx === 0 ? "M" : "L"} ${xOfIndex(idx).toFixed(1)} ${yMem(point.totalResidentGiB).toFixed(1)}`)
    .join(" ");
  const tpsPath = result.curve
    .map((point, idx) => `${idx === 0 ? "M" : "L"} ${xOfIndex(idx).toFixed(1)} ${yTps(point.theoreticalDecodeTps).toFixed(1)}`)
    .join(" ");
  const budgetY = yMem(result.usableBudgetGiB);

  const closestIndex = result.curve.reduce(
    (bestIdx, point, idx) =>
      Math.abs(point.contextTokens - result.contextTokens) <
      Math.abs(result.curve[bestIdx]!.contextTokens - result.contextTokens)
        ? idx
        : bestIdx,
    0,
  );
  const selectedX = xOfIndex(closestIndex);

  return (
    <div className="min-w-0 overflow-hidden rounded-lg border border-border bg-surface p-3" data-testid="roofline-kv-curve-chart">
      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
        <p className="text-ui-xs font-medium text-foreground">KV growth &amp; decode decay (4K–256K)</p>
        <span className="font-mono text-ui-xs text-foreground-subtle">
          Budget {result.usableBudgetGiB.toFixed(0)} GiB
        </span>
      </div>
      <svg
        viewBox={`0 0 ${CURVE_W} ${CURVE_H}`}
        className="h-auto w-full text-foreground-subtle"
        role="img"
        aria-label={`KV cache growth and theoretical decode ceiling from 4K to 256K context against ${result.usableBudgetGiB.toFixed(0)} GiB usable RAM`}
      >
        {[0, 0.5, 1].map((frac) => {
          const py = CURVE_H - PAD_B - frac * plotH;
          return (
            <g key={frac}>
              <line x1={PAD_L} y1={py} x2={CURVE_W - PAD_R} y2={py} stroke="var(--color-border)" strokeDasharray="3 3" />
              <text x={PAD_L - 8} y={py + 3} textAnchor="end" className="fill-foreground-subtle text-ui-2xs font-mono">
                {`${Math.round(frac * maxMemGiB)}G`}
              </text>
            </g>
          );
        })}

        {result.curve.map((point, idx) => {
          const px = xOfIndex(idx);
          return (
            <text
              key={point.contextTokens}
              x={px}
              y={CURVE_H - PAD_B + 14}
              textAnchor="middle"
              className="fill-foreground-subtle text-ui-2xs font-mono"
            >
              {formatCompactTokens(point.contextTokens)}
            </text>
          );
        })}

        <line x1={PAD_L} y1={PAD_T} x2={PAD_L} y2={CURVE_H - PAD_B} stroke="var(--color-border-hover)" />
        <line x1={PAD_L} y1={CURVE_H - PAD_B} x2={CURVE_W - PAD_R} y2={CURVE_H - PAD_B} stroke="var(--color-border-hover)" />

        {/* Selected context vertical guide */}
        <line x1={selectedX} y1={PAD_T} x2={selectedX} y2={CURVE_H - PAD_B} stroke="var(--color-brand)" opacity={0.35} />

        {/* Usable unified RAM ceiling */}
        <line
          x1={PAD_L}
          y1={budgetY}
          x2={CURVE_W - PAD_R}
          y2={budgetY}
          stroke="var(--color-destructive)"
          strokeDasharray="5 3"
          strokeWidth={1.5}
        />

        {/* Resident memory growth curve */}
        <path d={memPath} fill="none" stroke="var(--color-usage-chart-1)" strokeWidth={2} />

        {/* Theoretical decode speed decay curve */}
        <path d={tpsPath} fill="none" stroke="var(--color-brand)" strokeWidth={2} strokeDasharray="4 2" />

        {result.curve.map((point, idx) => (
          <circle
            key={point.contextTokens}
            cx={xOfIndex(idx)}
            cy={yMem(point.totalResidentGiB)}
            r={3.5}
            fill={point.fitsMemory ? "var(--color-usage-chart-1)" : "var(--color-destructive)"}
          >
            <title>
              {`${formatCompactTokens(point.contextTokens)}: ${point.totalResidentGiB.toFixed(1)} GiB resident (KV ${point.kvCacheGiB.toFixed(1)} GiB), theoretical ${point.theoreticalDecodeTps.toFixed(1)} tok/s`}
            </title>
          </circle>
        ))}

        <text x={PAD_L + plotW / 2} y={CURVE_H - 4} textAnchor="middle" className="fill-foreground-subtle text-ui-2xs">
          Context length (tokens)
        </text>
        <text
          x={14}
          y={PAD_T + plotH / 2}
          textAnchor="middle"
          transform={`rotate(-90 14 ${PAD_T + plotH / 2})`}
          className="fill-foreground-subtle text-ui-2xs"
        >
          Resident GiB
        </text>
      </svg>
      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-border pt-2 text-ui-xs text-foreground-subtle">
        <span className="inline-flex items-center gap-1.5">
          <span className="inline-block w-3 border-t-2 border-foreground" aria-hidden="true" />
          Resident memory (GiB)
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="inline-block w-3 border-t-2 border-dashed border-brand" aria-hidden="true" />
          Theoretical decode tok/s
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="inline-block w-3 border-t-2 border-dashed border-destructive" aria-hidden="true" />
          Usable RAM budget (75%)
        </span>
      </div>
    </div>
  );
}
