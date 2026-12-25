// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Chart 4: Context Scaling & First-Token Latency (TTFT) Curve (specs/engine-model-tuning.md).
// Plots Baseline vs. Tuned decode speed and (when recorded) TTFT ms across probe contexts (512/1K -> 16K -> 64K).
import type { OrvletEngineTuningProfile } from "@orvlet/shared/orvlet-engine-tuning";
import { ChartCard, LegendSwatch, niceTicks } from "./chartPrimitives.js";
import { buildContextScalingModel, formatContextShort } from "./tuningChartsModel.js";

const W = 560;
const H = 228;
const PAD_L = 56;
const PAD_R = 54;
const PAD_T = 20;
const PAD_B = 40;

export function TuningContextScalingChart({ profile }: { readonly profile: OrvletEngineTuningProfile }) {
  const model = buildContextScalingModel(profile);
  if (model.points.length === 0) return null;

  const plotW = W - PAD_L - PAD_R;
  const plotH = H - PAD_T - PAD_B;
  const xOf = (idx: number) =>
    model.points.length === 1 ? PAD_L + plotW / 2 : PAD_L + (idx / (model.points.length - 1)) * plotW;

  const decodeVals = model.points.flatMap((p) => [p.beforeDecode ?? 0, p.afterDecode ?? 0]);
  const maxDecode = Math.max(10, ...decodeVals) * 1.15;
  const yDecode = (v: number) => H - PAD_B - (Math.max(0, v) / maxDecode) * plotH;
  const decodeTicks = niceTicks(0, maxDecode, 3);

  const ttftVals = model.points.flatMap((p) => [p.beforeTtftMs ?? 0, p.afterTtftMs ?? 0]);
  const maxTtft = Math.max(10, ...ttftVals) * 1.15;
  const yTtft = (ms: number) => H - PAD_B - (Math.max(0, ms) / maxTtft) * plotH;

  const buildPath = (pick: (p: (typeof model.points)[number]) => number | null, yFn: (v: number) => number) => {
    const cmds: string[] = [];
    model.points.forEach((pt, idx) => {
      const val = pick(pt);
      if (val == null) return;
      cmds.push(`${cmds.length === 0 ? "M" : "L"} ${xOf(idx).toFixed(1)} ${yFn(val).toFixed(1)}`);
    });
    return cmds.join(" ");
  };

  const beforeDecodePath = buildPath((p) => p.beforeDecode, yDecode);
  const afterDecodePath = buildPath((p) => p.afterDecode, yDecode);
  const afterTtftPath = model.hasTtft ? buildPath((p) => p.afterTtftMs, yTtft) : "";

  return (
    <ChartCard
      testId="tuning-context-scaling-chart"
      title="Context scaling & TTFT"
      subtitle={
        model.isFallbackTwoPoint
          ? "Two-point scaling (512 → 16K); run a deeper search for 64K and TTFT telemetry"
          : "Decode throughput and first-token latency across tested context lengths"
      }
      rightMeta={
        model.skippedContexts.length > 0 ? (
          <span>{`Skipped: ${model.skippedContexts.map(formatContextShort).join(", ")}`}</span>
        ) : null
      }
      legend={
        <>
          <LegendSwatch color="var(--color-foreground-subtle)" shape="line" dashed label="Baseline decode (tok/s)" />
          <LegendSwatch color="var(--color-brand)" shape="line" label="Tuned decode (tok/s)" />
          {model.hasTtft ? (
            <LegendSwatch color="var(--color-usage-chart-3)" shape="line" dashed label="Tuned TTFT (ms)" />
          ) : null}
        </>
      }
    >
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="h-auto w-full text-foreground-subtle"
        role="img"
        aria-label="Context length scaling curve comparing baseline and tuned decode speed"
      >
        {decodeTicks.map((tick) => {
          const py = yDecode(tick);
          return (
            <g key={tick}>
              <line x1={PAD_L} y1={py} x2={W - PAD_R} y2={py} stroke="var(--color-border)" strokeDasharray="3 3" />
              <text x={PAD_L - 8} y={py + 3} textAnchor="end" className="fill-foreground-subtle text-ui-2xs font-mono">
                {Math.round(tick)}
              </text>
            </g>
          );
        })}

        {model.points.map((pt, idx) => {
          const px = xOf(idx);
          return (
            <g key={pt.context}>
              <line x1={px} y1={PAD_T} x2={px} y2={H - PAD_B} stroke="var(--color-border)" opacity={0.45} />
              <text x={px} y={H - PAD_B + 15} textAnchor="middle" className="fill-foreground text-ui-2xs font-mono">
                {pt.label}
              </text>
            </g>
          );
        })}

        <line x1={PAD_L} y1={PAD_T} x2={PAD_L} y2={H - PAD_B} stroke="var(--color-border-hover)" />
        <line x1={PAD_L} y1={H - PAD_B} x2={W - PAD_R} y2={H - PAD_B} stroke="var(--color-border-hover)" />

        {beforeDecodePath ? (
          <path d={beforeDecodePath} fill="none" stroke="var(--color-foreground-subtle)" strokeWidth={1.75} strokeDasharray="4 3" />
        ) : null}
        {afterDecodePath ? (
          <path d={afterDecodePath} fill="none" stroke="var(--color-brand)" strokeWidth={2.25} />
        ) : null}
        {afterTtftPath ? (
          <path d={afterTtftPath} fill="none" stroke="var(--color-usage-chart-3)" strokeWidth={1.75} strokeDasharray="3 3" />
        ) : null}

        {model.points.map((pt, idx) => {
          const px = xOf(idx);
          return (
            <g key={pt.context}>
              {pt.beforeDecode != null ? (
                <circle cx={px} cy={yDecode(pt.beforeDecode)} r={3.5} fill="var(--color-card)" stroke="var(--color-foreground-subtle)" strokeWidth={1.75}>
                  <title>{`${pt.label} baseline decode: ${pt.beforeDecode.toFixed(1)} tok/s`}</title>
                </circle>
              ) : null}
              {pt.afterDecode != null ? (
                <circle cx={px} cy={yDecode(pt.afterDecode)} r={4.5} fill="var(--color-brand)" stroke="var(--color-card)" strokeWidth={1.5}>
                  <title>{`${pt.label} tuned decode: ${pt.afterDecode.toFixed(1)} tok/s`}</title>
                </circle>
              ) : null}
              {model.hasTtft && pt.afterTtftMs != null ? (
                <rect
                  x={px - 3}
                  y={yTtft(pt.afterTtftMs) - 3}
                  width={6}
                  height={6}
                  rx={1}
                  fill="var(--color-usage-chart-3)"
                >
                  <title>{`${pt.label} tuned TTFT: ${Math.round(pt.afterTtftMs)} ms`}</title>
                </rect>
              ) : null}
            </g>
          );
        })}

        <text x={PAD_L + plotW / 2} y={H - 6} textAnchor="middle" className="fill-foreground-subtle text-ui-2xs">
          Probe context length (tokens)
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
        {model.hasTtft ? (
          <text
            x={W - 12}
            y={PAD_T + plotH / 2}
            textAnchor="middle"
            transform={`rotate(90 ${W - 12} ${PAD_T + plotH / 2})`}
            className="fill-foreground-subtle text-ui-2xs"
          >
            TTFT (ms)
          </text>
        ) : null}
      </svg>
    </ChartCard>
  );
}
