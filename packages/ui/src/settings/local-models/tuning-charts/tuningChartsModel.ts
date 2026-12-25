// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure view-models for the Auto-tune Lab interactive explainability charts (specs/engine-model-tuning.md).
// Handles both rich v2 profiles and sparse v1 profiles gracefully without fabricating measurements.
import {
  describeTuningKnobs,
  type OrvletEngineTuningGoal,
  type OrvletEngineTuningProfile,
} from "@orvlet/shared/orvlet-engine-tuning";
import { candidateSpeed, changedSettings, goalPicks, tuningPoints } from "../tuningV2Model.js";

const GIB = 1024 ** 3;

export function formatContextShort(tokens: number): string {
  if (tokens >= 1024) return `${Math.round(tokens / 1024)}K`;
  return String(tokens);
}

export function formatGiB(bytes: number): string {
  return `${(bytes / GIB).toFixed(2)} GiB`;
}

export function percentDelta(before: number | null | undefined, after: number | null | undefined): number | null {
  if (before == null || after == null || before <= 0) return null;
  return Math.round(((after - before) / before) * 1000) / 10;
}

function sameKnobs(a: object, b: object): boolean {
  return JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());
}

// ── Chart 1: Outcome Decision Waterfall ──

export interface WaterfallStep {
  readonly id: string;
  readonly label: string;
  readonly detail: string;
  readonly kind: "baseline" | "gain" | "loss" | "bridge" | "final";
  readonly start: number;
  readonly end: number;
  readonly deltaSpeed: number;
  readonly gainPercent: number | null;
}

export interface WaterfallModel {
  readonly metricLabel: string;
  readonly steps: readonly WaterfallStep[];
  readonly maxSpeed: number;
  readonly baselineSpeed: number;
  readonly finalSpeed: number;
  readonly totalDeltaPercent: number | null;
  readonly speedupMultiplier: number | null;
  readonly noiseBandPercent: number | null;
  readonly significant: boolean | null;
}

export function buildWaterfallModel(profile: OrvletEngineTuningProfile): WaterfallModel | null {
  const hasLong = profile.baseline.longDecodeTokensPerSecond != null && profile.result.longDecodeTokensPerSecond != null;
  const baselineSpeed = hasLong
    ? profile.baseline.longDecodeTokensPerSecond!
    : (profile.baseline.shortDecodeTokensPerSecond ?? profile.baseline.longPrefillTokensPerSecond ?? profile.baseline.shortPrefillTokensPerSecond ?? null);
  const finalSpeed = hasLong
    ? profile.result.longDecodeTokensPerSecond!
    : (profile.result.shortDecodeTokensPerSecond ?? profile.result.longPrefillTokensPerSecond ?? profile.result.shortPrefillTokensPerSecond ?? null);
  if (baselineSpeed == null || finalSpeed == null || baselineSpeed <= 0) return null;

  const metricLabel = hasLong
    ? "16K decode (tok/s)"
    : profile.baseline.shortDecodeTokensPerSecond != null
      ? "512 decode (tok/s)"
      : "Prompt speed (tok/s)";

  const changes = changedSettings(profile);
  const steps: WaterfallStep[] = [
    {
      id: "baseline",
      label: "Baseline (defaults)",
      detail: "Unmodified engine defaults",
      kind: "baseline",
      start: 0,
      end: baselineSpeed,
      deltaSpeed: baselineSpeed,
      gainPercent: null,
    },
  ];

  let cursor = baselineSpeed;
  for (const [index, change] of changes.entries()) {
    const delta = change.gainPercent != null ? (baselineSpeed * change.gainPercent) / 100 : 0;
    const next = Math.max(0, cursor + delta);
    steps.push({
      id: `change-${index}-${change.knob}`,
      label: `${change.knob}: ${change.to}`,
      detail: change.reason ?? `Changed from ${change.from ?? "default"} to ${change.to}`,
      kind: delta < 0 ? "loss" : "gain",
      start: cursor,
      end: next,
      deltaSpeed: next - cursor,
      gainPercent: change.gainPercent ?? null,
    });
    cursor = next;
  }

  const residual = finalSpeed - cursor;
  if (changes.length > 0 && Math.abs(residual) >= 0.15) {
    steps.push({
      id: "bridge",
      label: changes.every((c) => c.gainPercent == null) ? "Combined profile delta" : "Interaction & confirmation",
      detail: "Net measured difference on confirmed A/B verification",
      kind: residual < 0 ? "loss" : "bridge",
      start: cursor,
      end: finalSpeed,
      deltaSpeed: residual,
      gainPercent: percentDelta(cursor, finalSpeed),
    });
  }

  steps.push({
    id: "final",
    label: "Final confirmed",
    detail: describeTuningKnobs(profile.chosen),
    kind: "final",
    start: 0,
    end: finalSpeed,
    deltaSpeed: finalSpeed,
    gainPercent: percentDelta(baselineSpeed, finalSpeed),
  });

  const maxVal = Math.max(baselineSpeed, finalSpeed, ...steps.map((s) => Math.max(s.start, s.end)));
  return {
    metricLabel,
    steps,
    maxSpeed: maxVal * 1.12,
    baselineSpeed,
    finalSpeed,
    totalDeltaPercent: percentDelta(baselineSpeed, finalSpeed),
    speedupMultiplier: baselineSpeed > 0 ? Math.round((finalSpeed / baselineSpeed) * 100) / 100 : null,
    noiseBandPercent: profile.noiseBand != null ? Math.round(profile.noiseBand * 1000) / 10 : null,
    significant: profile.significant ?? null,
  };
}

// ── Chart 3: Before vs. After Workload Comparison ──

export interface BeforeAfterWorkloadRow {
  readonly id: string;
  readonly label: string;
  readonly before: number | null;
  readonly after: number | null;
  readonly deltaPercent: number | null;
  readonly speedup: number | null;
}

export function buildBeforeAfterRows(profile: OrvletEngineTuningProfile): BeforeAfterWorkloadRow[] {
  const b = profile.baseline;
  const r = profile.result;
  const defs: Array<{ id: string; label: string; before: number | null | undefined; after: number | null | undefined }> = [
    { id: "shortPrefill", label: "512 / 1K prompt", before: b.shortPrefillTokensPerSecond, after: r.shortPrefillTokensPerSecond },
    { id: "shortDecode", label: "512 / 1K decode", before: b.shortDecodeTokensPerSecond, after: r.shortDecodeTokensPerSecond },
    { id: "longPrefill", label: "16K prompt", before: b.longPrefillTokensPerSecond, after: r.longPrefillTokensPerSecond },
    { id: "longDecode", label: "16K decode", before: b.longDecodeTokensPerSecond, after: r.longDecodeTokensPerSecond },
    { id: "editDecode", label: "Code edit decode", before: b.editDecodeTokensPerSecond, after: r.editDecodeTokensPerSecond },
    { id: "chatDecode", label: "Open chat decode", before: b.chatDecodeTokensPerSecond, after: r.chatDecodeTokensPerSecond },
  ];
  return defs
    .filter((item) => item.before != null || item.after != null)
    .map((item) => ({
      id: item.id,
      label: item.label,
      before: item.before ?? null,
      after: item.after ?? null,
      deltaPercent: percentDelta(item.before, item.after),
      speedup: item.before && item.after && item.before > 0 ? Math.round((item.after / item.before) * 100) / 100 : null,
    }));
}

// ── Chart 4: Context Scaling & TTFT Curve ──

export interface ContextScalingPoint {
  readonly context: number;
  readonly label: string;
  readonly beforeDecode: number | null;
  readonly afterDecode: number | null;
  readonly beforePrefill: number | null;
  readonly afterPrefill: number | null;
  readonly beforeTtftMs: number | null;
  readonly afterTtftMs: number | null;
}

export interface ContextScalingModel {
  readonly points: readonly ContextScalingPoint[];
  readonly hasTtft: boolean;
  readonly isFallbackTwoPoint: boolean;
  readonly skippedContexts: readonly number[];
}

export function buildContextScalingModel(profile: OrvletEngineTuningProfile): ContextScalingModel {
  const bPoints = profile.baseline.points ?? [];
  const rPoints = profile.result.points ?? [];
  const skippedContexts = profile.skippedContexts ?? [];

  if (bPoints.length > 0 || rPoints.length > 0) {
    const byContext = new Map<number, ContextScalingPoint>();
    for (const p of bPoints) {
      byContext.set(p.context, {
        context: p.context,
        label: formatContextShort(p.context),
        beforeDecode: p.decodeTokensPerSecond ?? null,
        afterDecode: null,
        beforePrefill: p.prefillTokensPerSecond ?? null,
        afterPrefill: null,
        beforeTtftMs: p.firstTokenMs ?? null,
        afterTtftMs: null,
      });
    }
    for (const p of rPoints) {
      const existing = byContext.get(p.context);
      byContext.set(p.context, {
        context: p.context,
        label: formatContextShort(p.context),
        beforeDecode: existing?.beforeDecode ?? null,
        afterDecode: p.decodeTokensPerSecond ?? null,
        beforePrefill: existing?.beforePrefill ?? null,
        afterPrefill: p.prefillTokensPerSecond ?? null,
        beforeTtftMs: existing?.beforeTtftMs ?? null,
        afterTtftMs: p.firstTokenMs ?? null,
      });
    }
    const points = [...byContext.values()].sort((a, b) => a.context - b.context);
    return {
      points,
      hasTtft: points.some((p) => p.beforeTtftMs != null || p.afterTtftMs != null),
      isFallbackTwoPoint: false,
      skippedContexts,
    };
  }

  const points: ContextScalingPoint[] = [];
  if (profile.baseline.shortDecodeTokensPerSecond != null || profile.result.shortDecodeTokensPerSecond != null) {
    points.push({
      context: 512,
      label: "512",
      beforeDecode: profile.baseline.shortDecodeTokensPerSecond ?? null,
      afterDecode: profile.result.shortDecodeTokensPerSecond ?? null,
      beforePrefill: profile.baseline.shortPrefillTokensPerSecond ?? null,
      afterPrefill: profile.result.shortPrefillTokensPerSecond ?? null,
      beforeTtftMs: null,
      afterTtftMs: null,
    });
  }
  if (profile.baseline.longDecodeTokensPerSecond != null || profile.result.longDecodeTokensPerSecond != null) {
    points.push({
      context: 16_384,
      label: "16K",
      beforeDecode: profile.baseline.longDecodeTokensPerSecond ?? null,
      afterDecode: profile.result.longDecodeTokensPerSecond ?? null,
      beforePrefill: profile.baseline.longPrefillTokensPerSecond ?? null,
      afterPrefill: profile.result.longPrefillTokensPerSecond ?? null,
      beforeTtftMs: null,
      afterTtftMs: null,
    });
  }
  return { points, hasTtft: false, isFallbackTwoPoint: true, skippedContexts };
}

// ── Chart 5: Memory vs. Throughput Trade-off ──

export interface MemorySpeedPoint {
  readonly index: number;
  readonly label: string;
  readonly memoryGiB: number;
  readonly decodeSpeed: number;
  readonly status: OrvletEngineTuningProfile["candidates"][number]["status"];
  readonly isChosen: boolean;
  readonly onFront: boolean;
  readonly goals: readonly OrvletEngineTuningGoal[];
}

export interface MemorySpeedModel {
  readonly points: readonly MemorySpeedPoint[];
  readonly baselineMemoryGiB: number | null;
  readonly chosenMemoryGiB: number | null;
  readonly memoryDeltaGiB: number | null;
  readonly memoryDeltaPercent: number | null;
}

export function buildMemorySpeedModel(profile: OrvletEngineTuningProfile): MemorySpeedModel {
  const frontSet = new Set(tuningPoints(profile).filter((p) => p.onFront).map((p) => p.index));
  const picks = goalPicks(profile);
  const points: MemorySpeedPoint[] = [];

  profile.candidates.forEach((candidate, index) => {
    const bytes = candidate.peakMemoryBytes ?? candidate.measurement?.peakMemoryBytes;
    const speed = candidateSpeed(candidate);
    if (bytes == null || bytes <= 0 || speed == null || candidate.status === "unsupported") return;
    const goals = (Object.entries(picks) as Array<[OrvletEngineTuningGoal, number]>)
      .filter(([, picked]) => picked === index)
      .map(([goal]) => goal);
    points.push({
      index,
      label: candidate.status === "baseline" ? "Baseline (defaults)" : describeTuningKnobs(candidate.knobs),
      memoryGiB: bytes / GIB,
      decodeSpeed: speed,
      status: candidate.status,
      isChosen: candidate.status !== "rejected" && sameKnobs(candidate.knobs, profile.chosen),
      onFront: frontSet.has(index),
      goals,
    });
  });

  if (points.length === 0) {
    const bMem = profile.baseline.peakMemoryBytes;
    const bSpd = profile.baseline.longDecodeTokensPerSecond ?? profile.baseline.shortDecodeTokensPerSecond;
    if (bMem && bMem > 0 && bSpd != null) {
      points.push({ index: -1, label: "Baseline (defaults)", memoryGiB: bMem / GIB, decodeSpeed: bSpd, status: "baseline", isChosen: false, onFront: false, goals: [] });
    }
    const rMem = profile.result.peakMemoryBytes;
    const rSpd = profile.result.longDecodeTokensPerSecond ?? profile.result.shortDecodeTokensPerSecond;
    if (rMem && rMem > 0 && rSpd != null) {
      points.push({ index: -2, label: describeTuningKnobs(profile.chosen), memoryGiB: rMem / GIB, decodeSpeed: rSpd, status: "passed", isChosen: true, onFront: true, goals: [profile.goal] });
    }
  }

  const baselinePt = points.find((p) => p.status === "baseline");
  const chosenPt = points.find((p) => p.isChosen);
  const baselineMemoryGiB = baselinePt?.memoryGiB ?? (profile.baseline.peakMemoryBytes ? profile.baseline.peakMemoryBytes / GIB : null);
  const chosenMemoryGiB = chosenPt?.memoryGiB ?? (profile.result.peakMemoryBytes ? profile.result.peakMemoryBytes / GIB : null);
  const memoryDeltaGiB = baselineMemoryGiB != null && chosenMemoryGiB != null ? chosenMemoryGiB - baselineMemoryGiB : null;
  const memoryDeltaPercent = percentDelta(baselineMemoryGiB, chosenMemoryGiB);

  return { points, baselineMemoryGiB, chosenMemoryGiB, memoryDeltaGiB, memoryDeltaPercent };
}

// ── Chart 6: Search Funnel, Guard Audit & Candidate Ledger ──

export interface StageFunnelCounts {
  readonly stage: string;
  readonly baseline: number;
  readonly passed: number;
  readonly rejected: number;
  readonly unsupported: number;
  readonly total: number;
}

export interface CandidateLedgerRow {
  readonly index: number;
  readonly label: string;
  readonly status: OrvletEngineTuningProfile["candidates"][number]["status"];
  readonly stageLabel: string;
  readonly prefillTps: number | null;
  readonly decodeTps: number | null;
  readonly peakMemoryGiB: number | null;
  readonly firstTokenMs: number | null;
  readonly qualityScore: number | null;
  readonly reason: string | null;
  readonly isChosen: boolean;
  readonly onFront: boolean;
  readonly goals: readonly OrvletEngineTuningGoal[];
}

export interface SearchAuditModel {
  readonly stages: readonly StageFunnelCounts[];
  readonly totals: StageFunnelCounts;
  readonly rows: readonly CandidateLedgerRow[];
}

function normalizeStageLabel(raw: string | undefined, index: number, hasAnyStage: boolean): string {
  if (!raw) return hasAnyStage ? (index === 0 ? "Coarse" : "Search") : "Search";
  const lower = raw.toLowerCase();
  if (lower === "coarse") return "Coarse";
  if (lower === "descent") return "Descent";
  if (lower === "confirm") return "Confirm";
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

export function buildSearchAuditModel(profile: OrvletEngineTuningProfile): SearchAuditModel {
  const hasAnyStage = profile.candidates.some((c) => Boolean(c.stage));
  const frontSet = new Set(tuningPoints(profile).filter((p) => p.onFront).map((p) => p.index));
  const picks = goalPicks(profile);
  const stageMap = new Map<string, { baseline: number; passed: number; rejected: number; unsupported: number }>();

  const rows: CandidateLedgerRow[] = profile.candidates.map((candidate, index) => {
    const stageLabel = normalizeStageLabel(candidate.stage, index, hasAnyStage);
    const bucket = stageMap.get(stageLabel) ?? { baseline: 0, passed: 0, rejected: 0, unsupported: 0 };
    bucket[candidate.status] += 1;
    stageMap.set(stageLabel, bucket);

    const m = candidate.measurement;
    const prefillTps = m ? (m.longPrefillTokensPerSecond ?? m.shortPrefillTokensPerSecond ?? null) : null;
    const decodeTps = candidateSpeed(candidate);
    const peakBytes = candidate.peakMemoryBytes ?? m?.peakMemoryBytes ?? null;
    const ttft = candidate.firstTokenMs ?? m?.points?.find((p) => p.firstTokenMs != null)?.firstTokenMs ?? null;
    const goals = (Object.entries(picks) as Array<[OrvletEngineTuningGoal, number]>)
      .filter(([, picked]) => picked === index)
      .map(([goal]) => goal);

    return {
      index,
      label: candidate.status === "baseline" ? "Baseline (defaults)" : describeTuningKnobs(candidate.knobs),
      status: candidate.status,
      stageLabel,
      prefillTps,
      decodeTps,
      peakMemoryGiB: peakBytes != null && peakBytes > 0 ? peakBytes / GIB : null,
      firstTokenMs: ttft,
      qualityScore: candidate.qualityScore ?? null,
      reason: candidate.reason ?? null,
      isChosen: candidate.status !== "rejected" && candidate.status !== "unsupported" && sameKnobs(candidate.knobs, profile.chosen),
      onFront: frontSet.has(index),
      goals,
    };
  });

  const stageOrder = ["Coarse", "Descent", "Confirm", "Search"];
  const stages: StageFunnelCounts[] = [...stageMap.entries()]
    .sort(([a], [b]) => {
      const ia = stageOrder.indexOf(a);
      const ib = stageOrder.indexOf(b);
      return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    })
    .map(([stage, c]) => ({ stage, ...c, total: c.baseline + c.passed + c.rejected + c.unsupported }));

  const totals = stages.reduce<StageFunnelCounts>(
    (acc, s) => ({
      stage: "All stages",
      baseline: acc.baseline + s.baseline,
      passed: acc.passed + s.passed,
      rejected: acc.rejected + s.rejected,
      unsupported: acc.unsupported + s.unsupported,
      total: acc.total + s.total,
    }),
    { stage: "All stages", baseline: 0, passed: 0, rejected: 0, unsupported: 0, total: 0 },
  );

  return { stages, totals, rows };
}
