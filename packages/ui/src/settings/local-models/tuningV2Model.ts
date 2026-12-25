// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure view model for "Tune for this Mac" v2 (specs/engine-model-tuning.md, "Tuner v2 UI"): the speed-versus-quality
// points, the changed-settings table and the "Explain my settings" text. Fields the Engine does not send yet fall
// back to what the candidates already carry, so a v1 profile still renders.
import {
  describeTuningKnobs,
  type OrvletEngineTuningBudget,
  type OrvletEngineTuningChange,
  type OrvletEngineTuningGoal,
  type OrvletEngineTuningHistoryEntry,
  type OrvletEngineTuningProfile,
} from "@orvlet/shared/orvlet-engine-tuning";

export function hasActiveAdoptedSelfTuning(
  history: readonly OrvletEngineTuningHistoryEntry[],
): boolean {
  let activeDepth = 0;
  for (const entry of history) {
    if (entry.verdict === "adopted") activeDepth += 1;
    else if (entry.verdict === "rolledBack") activeDepth = Math.max(0, activeDepth - 1);
  }
  return activeDepth > 0;
}

export const BUDGET_CHOICES: ReadonlyArray<{ value: OrvletEngineTuningBudget; label: string; minutes: string }> = [
  { value: "quick", label: "Quick", minutes: "about 2 minutes" },
  { value: "standard", label: "Standard", minutes: "about 10 minutes" },
  { value: "deep", label: "Deep", minutes: "30 minutes or more" },
];

export const GOAL_LABELS: Readonly<Record<OrvletEngineTuningGoal, string>> = {
  fastest: "Fastest",
  balanced: "Balanced",
  longestContext: "Longest context",
  bestQuality: "Best quality",
};

export interface TuningPoint {
  index: number;
  speed: number;
  /** Quality score when the quality suite ran, else 16K prompt speed (the y axis; see `tuningYAxis`). */
  quality: number;
  onFront: boolean;
  goals: OrvletEngineTuningGoal[];
  label: string;
}

type Candidate = OrvletEngineTuningProfile["candidates"][number];

/** Decode speed used on the chart's x axis: the 16K figure when measured, else the short one. */
export function candidateSpeed(candidate: Candidate): number | null {
  const m = candidate.measurement;
  return m ? (m.longDecodeTokensPerSecond ?? m.shortDecodeTokensPerSecond ?? null) : null;
}

/** The y axis shows quality scores once any candidate has one; until then it shows prompt speed at 16K. */
export function tuningYAxis(profile: OrvletEngineTuningProfile): "quality" | "prefill" {
  return profile.candidates.some((c) => c.qualityScore != null) ? "quality" : "prefill";
}

function candidateY(candidate: Candidate, axis: "quality" | "prefill"): number {
  if (axis === "quality") return candidate.qualityScore ?? 1;
  const m = candidate.measurement;
  return m ? (m.longPrefillTokensPerSecond ?? m.shortPrefillTokensPerSecond ?? 0) : 0;
}

/** Candidate index chosen for each goal: the engine's `perGoal`, else `byGoal` settings matched to candidates. */
export function goalPicks(profile: OrvletEngineTuningProfile): Partial<Record<OrvletEngineTuningGoal, number>> {
  if (profile.perGoal) return profile.perGoal as Partial<Record<OrvletEngineTuningGoal, number>>;
  const picks: Partial<Record<OrvletEngineTuningGoal, number>> = {};
  const same = (a: object, b: object) => JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());
  for (const [goal, knobs] of Object.entries(profile.byGoal ?? {})) {
    const index = profile.candidates.findIndex((c) => c.status !== "rejected" && c.status !== "unsupported" && same(c.knobs, knobs));
    if (index >= 0) picks[goal as OrvletEngineTuningGoal] = index;
  }
  return picks;
}

export function tuningPoints(profile: OrvletEngineTuningProfile): TuningPoint[] {
  const axis = tuningYAxis(profile);
  const picks = goalPicks(profile);
  const usable = profile.candidates
    .map((candidate, index) => ({ candidate, index, speed: candidateSpeed(candidate) }))
    .filter((entry) => (entry.candidate.status === "passed" || entry.candidate.status === "baseline") && entry.speed !== null);
  const front = new Set(profile.pareto ?? computeFront(usable.map((e) => ({ index: e.index, speed: e.speed!, quality: candidateY(e.candidate, axis) }))));
  return usable.map(({ candidate, index, speed }) => ({
    index,
    speed: speed!,
    quality: candidateY(candidate, axis),
    onFront: front.has(index),
    goals: (Object.entries(picks) as Array<[OrvletEngineTuningGoal, number]>).filter(([, chosen]) => chosen === index).map(([goal]) => goal),
    label: candidate.status === "baseline" ? "Default settings" : describeTuningKnobs(candidate.knobs),
  }));
}

function computeFront(points: Array<{ index: number; speed: number; quality: number }>): number[] {
  return points
    .filter((p) => !points.some((o) => o !== p && o.speed >= p.speed && o.quality >= p.quality && (o.speed > p.speed || o.quality > p.quality)))
    .map((p) => p.index);
}

function percent(before: number | null | undefined, after: number | null | undefined): number | null {
  return before && after ? Math.round(((after - before) / before) * 1000) / 10 : null;
}

const KNOB_NAMES: Record<string, string> = {
  prefillChunk: "Prompt chunk size", kvPrecision: "KV cache precision", mtpDepth: "Speculative depth", parallel: "Batch size",
  turboQuant: "TurboQuant KV cache", compiledGraphs: "Compiled graphs", pagedKV: "Paged KV cache", flashAttention: "Flash attention",
  cpuThreads: "CPU threads", mmap: "Memory mapping", mlock: "Locked memory",
};

/** Every setting that differs from the default, with the Engine's reason and gain when sent, else derived. */
export function changedSettings(profile: OrvletEngineTuningProfile): OrvletEngineTuningChange[] {
  if (profile.changes) return profile.changes;
  const gain = percent(profile.baseline.shortDecodeTokensPerSecond, profile.result.shortDecodeTokensPerSecond);
  const baselineKnobs = profile.candidates.find((c) => c.status === "baseline")?.knobs ?? {};
  return (Object.entries(profile.chosen) as Array<[string, unknown]>)
    .filter(([knob, value]) => value !== undefined && value !== (baselineKnobs as Record<string, unknown>)[knob])
    .map(([knob, value]) => ({
      knob: KNOB_NAMES[knob] ?? knob,
      from: String((baselineKnobs as Record<string, unknown>)[knob] ?? "default"),
      to: String(value),
      reason: "Fastest setting that gave the same output as the default on the reference prompts",
      gainPercent: gain,
    }));
}

/** Plain-language lines for the "Explain my settings" panel. */
export function explainSettings(profile: OrvletEngineTuningProfile): string[] {
  const changes = changedSettings(profile);
  const lines: string[] = [];
  const tested = profile.candidates.length;
  const rejected = profile.candidates.filter((c) => c.status === "rejected").length;
  lines.push(`Tuned on ${profile.key.chip} for the ${GOAL_LABELS[profile.goal].toLowerCase()} goal${profile.budget ? ` with a ${profile.budget} search` : ""}; ${tested} settings were measured.`);
  if (changes.length === 0) lines.push("No setting beat the defaults, so the model keeps its default settings.");
  for (const change of changes) {
    const gain = change.gainPercent == null ? "" : ` (${change.gainPercent >= 0 ? "+" : ""}${change.gainPercent}% decode speed)`;
    lines.push(`${change.knob}: ${change.from ?? "default"} → ${change.to}${gain}. ${change.reason ?? ""}`.trim());
  }
  if (rejected > 0) lines.push(`${rejected} faster setting${rejected === 1 ? " was" : "s were"} dropped because the output differed from the default.`);
  if (profile.stale) lines.push(`${profile.staleReasons?.length ? profile.staleReasons.join(" ") : "The engine or the model changed since this was measured."} Tune again to refresh it.`);
  return lines;
}

/** The engine names its search stages (coarse, descent, confirm) without counting them; a counted engine's numbers win. */
const STAGE_ORDER = ["coarse", "descent", "confirm"];
export function stagePosition(progress: { stage?: string | null; stageIndex?: number | null; stageTotal?: number | null }): { index: number; total: number } | null {
  if (progress.stageIndex != null && progress.stageTotal) return { index: progress.stageIndex + 1, total: progress.stageTotal };
  const at = progress.stage ? STAGE_ORDER.indexOf(progress.stage.toLowerCase()) : -1;
  return at >= 0 ? { index: at + 1, total: STAGE_ORDER.length } : null;
}
