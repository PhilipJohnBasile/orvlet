// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure view-model for TaskTuneSweepChart (specs/task-knob-tuning.md).
import type { OrvletEngineTuningView } from "@orvlet/shared/orvlet-engine-tuning";

const KNOB_LABEL: Record<string, string> = {
  temperature: "temperature", topP: "top-p", topK: "top-k", minP: "min-p", repetitionPenalty: "repetition penalty",
  presencePenalty: "presence penalty", maxTokens: "max output tokens", maxImageTokens: "max image tokens",
  thinking: "reasoning", thinkingBudget: "reasoning budget",
  contextLength: "context length", kvPrecision: "KV precision", kvSizeTokens: "KV-cache size",
  promptCacheRetention: "prompt-cache retention", draftDepth: "draft depth", draftWidth: "draft tree width",
};

export function describeTaskKnobs(knobs: Record<string, unknown>): string {
  const parts = Object.entries(knobs).filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${KNOB_LABEL[key] ?? key} ${typeof value === "boolean" ? (value ? "on" : "off") : String(value)}`);
  return parts.length > 0 ? parts.join(", ") : "model card defaults";
}

const GIB = 1024 ** 3;

export type TaskTuneResult = NonNullable<OrvletEngineTuningView["taskTune"]>;

export interface TaskSweepPoint {
  readonly id: string;
  readonly kind: "baseline" | "candidate" | "confirmed";
  readonly label: string;
  readonly passRatePercent: number;
  readonly tokensPerSecond: number;
  readonly peakMemoryGiB: number;
  readonly withinNoiseFloor: boolean;
}

export interface TaskSweepChartModel {
  readonly points: readonly TaskSweepPoint[];
  readonly baselinePassRatePercent: number;
  readonly baselineTokensPerSecond: number;
  readonly noiseBandPercent: number;
  readonly noiseFloorPercent: number;
  readonly noiseCeilingPercent: number;
  readonly minPassPercent: number;
  readonly maxPassPercent: number;
  readonly maxSpeed: number;
  readonly decisionHeadline: string;
}

export function buildTaskSweepChartModel(result: TaskTuneResult): TaskSweepChartModel {
  const baselinePassRatePercent = Math.round(result.baseline.passRate * 1000) / 10;
  const noiseBandPercent = Math.round(result.noiseBand * 1000) / 10;
  const noiseFloorPercent = Math.max(0, baselinePassRatePercent - noiseBandPercent);
  const noiseCeilingPercent = Math.min(100, baselinePassRatePercent + noiseBandPercent);

  const points: TaskSweepPoint[] = [
    {
      id: "baseline",
      kind: "baseline",
      label: "Model card baseline",
      passRatePercent: baselinePassRatePercent,
      tokensPerSecond: result.baseline.tokensPerSecond,
      peakMemoryGiB: result.baseline.peakMemoryBytes / GIB,
      withinNoiseFloor: true,
    },
    ...result.candidates.map((candidate, index) => {
      const passRatePercent = Math.round(candidate.passRate * 1000) / 10;
      return {
        id: `candidate-${index}`,
        kind: "candidate" as const,
        label: describeTaskKnobs(candidate.knobs),
        passRatePercent,
        tokensPerSecond: candidate.tokensPerSecond,
        peakMemoryGiB: candidate.peakMemoryBytes / GIB,
        withinNoiseFloor: passRatePercent >= noiseFloorPercent - 0.05,
      };
    }),
  ];

  if (result.confirmed) {
    const passRatePercent = Math.round(result.confirmed.passRate * 1000) / 10;
    points.push({
      id: "confirmed",
      kind: "confirmed",
      label: `Confirmed: ${describeTaskKnobs(result.confirmed.knobs)}`,
      passRatePercent,
      tokensPerSecond: result.confirmed.tokensPerSecond,
      peakMemoryGiB: result.confirmed.peakMemoryBytes / GIB,
      withinNoiseFloor: passRatePercent >= noiseFloorPercent - 0.05,
    });
  }

  const allPass = points.map((p) => p.passRatePercent);
  const rawMinPass = Math.min(noiseFloorPercent, ...allPass);
  const rawMaxPass = Math.max(noiseCeilingPercent, ...allPass);
  const minPassPercent = Math.max(0, Math.floor((rawMinPass - 5) / 10) * 10);
  const maxPassPercent = Math.min(100, Math.ceil((rawMaxPass + 5) / 10) * 10);
  const maxSpeed = Math.max(10, ...points.map((p) => p.tokensPerSecond)) * 1.15;

  const decisionHeadline =
    result.reason === "quality"
      ? `Saved preset: higher quality pass rate beyond the ${noiseBandPercent.toFixed(1)}% noise band.`
      : result.reason === "speed"
        ? `Saved preset: faster decode at equal quality (within the ${noiseBandPercent.toFixed(1)}% noise band).`
        : "Kept model-card defaults: no candidate beat the baseline beyond noise and speed thresholds.";

  return {
    points,
    baselinePassRatePercent,
    baselineTokensPerSecond: result.baseline.tokensPerSecond,
    noiseBandPercent,
    noiseFloorPercent,
    noiseCeilingPercent,
    minPassPercent,
    maxPassPercent: maxPassPercent === minPassPercent ? Math.min(100, minPassPercent + 10) : maxPassPercent,
    maxSpeed,
    decisionHeadline,
  };
}
