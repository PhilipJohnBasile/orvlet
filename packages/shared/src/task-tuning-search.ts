// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Row 2927 (specs/task-knob-tuning.md): turns one engine `qualitySearch` reply into the task preset to save
// and the per-knob effects Settings shows. Pure; the Host runs the search and stores the preset.
import { z } from "zod";
import {
  chooseTaskPreset, knobEffectsForChangedKnobs, mean, noiseBand, TASK_SUITE_CATEGORIES,
  type BaselineResult, type CandidateResult, type ChosenPreset, type TaskKind, type TaskKnobs, type TaskPreset,
} from "./task-tuning.js";

const engineEntrySchema = z.object({
  config: z.record(z.string(), z.unknown()),
  rates: z.array(z.number().min(0).max(1)),
  seconds: z.number().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  peakMemoryBytes: z.number().nonnegative(),
  total: z.number().int().positive().optional(),
  rejected: z.boolean().optional(),
}).passthrough();
export type QualitySearchEntry = z.infer<typeof engineEntrySchema>;

/** The engine's `qualitySearch` reply (EngineModelHost+QualitySearch.swift). */
export const qualitySearchResultSchema = z.object({
  model: z.string(),
  category: z.string(),
  total: z.number().int().positive(),
  report: z.object({
    baseline: engineEntrySchema,
    baselineConfig: z.record(z.string(), z.unknown()),
    noiseBand: z.number(),
    tolerance: z.number(),
    entries: z.array(engineEntrySchema),
    combined: engineEntrySchema.optional(),
    timedOut: z.boolean().optional(),
    rejected: z.array(z.string()),
  }).passthrough(),
}).passthrough();
export type QualitySearchResult = z.infer<typeof qualitySearchResultSchema>;

const KNOB_KEYS = [
  "temperature", "topP", "topK", "minP", "repetitionPenalty", "presencePenalty", "maxTokens", "maxImageTokens",
  "thinking", "thinkingBudget", "contextLength", "kvPrecision", "kvSizeTokens", "promptCacheRetention",
  "draftDepth", "draftWidth",
] as const;

/** The engine config's optional knobs under the preset schema's names. */
export function knobsOfEngineConfig(config: Record<string, unknown>): TaskKnobs {
  const out: Record<string, unknown> = {};
  for (const key of KNOB_KEYS) if (config[key] !== undefined && config[key] !== null) out[key] = config[key];
  return out as TaskKnobs;
}

/** Only the knobs in `config` that differ from `baselineConfig` (unchanged model-card defaults are excluded). */
export function changedKnobsOfEngineConfig(config: Record<string, unknown>, baselineConfig: Record<string, unknown>): TaskKnobs {
  const base = knobsOfEngineConfig(baselineConfig);
  const current = knobsOfEngineConfig(config);
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(current)) {
    if (!Object.is(value, base[key as keyof TaskKnobs])) out[key] = value;
  }
  return out as TaskKnobs;
}

const speed = (entry: QualitySearchEntry) => (entry.seconds > 0 ? entry.outputTokens / entry.seconds : 0);
const rate = (entry: QualitySearchEntry) => (entry.rates.length === 0 ? 0 : mean(entry.rates));

/** One measured candidate as Settings lists it: the knobs it changed and what each run measured. */
export interface KnobEffect {
  readonly knobs: TaskKnobs;
  readonly passRate: number;
  readonly tokensPerSecond: number;
  readonly peakMemoryBytes: number;
}

export interface TaskTuneOutcome {
  readonly task: TaskKind;
  readonly category: string;
  readonly suiteTasks: number;
  readonly noiseBand: number;
  readonly timedOut: boolean;
  readonly baseline: KnobEffect;
  readonly candidates: readonly KnobEffect[];
  readonly confirmed?: KnobEffect;
  readonly chosen: ChosenPreset;
  /** The preset to save, or undefined when the model card's defaults stay best. */
  readonly preset?: TaskPreset;
}

/** Decides one task's preset from the engine's staged search, with the same rule as the runner script. */
export function taskTuneOutcome(task: TaskKind, raw: unknown, meta: {
  modelKey: string; engineVersion: string; modelSignature: string; budgetSeconds: number; now?: number;
}): TaskTuneOutcome {
  const search = qualitySearchResultSchema.parse(raw);
  const report = search.report;
  const baseline: BaselineResult = { passRates: report.baseline.rates, tokensPerSecond: speed(report.baseline), peakMemoryBytes: report.baseline.peakMemoryBytes };
  const noise = noiseBand(baseline.passRates, search.total);
  const changed = (config: Record<string, unknown>) => changedKnobsOfEngineConfig(config, report.baselineConfig);
  const confirmed: CandidateResult | undefined = report.combined
    ? { id: "combined", changes: changed(report.combined.config), passRates: report.combined.rates, tokensPerSecond: speed(report.combined), peakMemoryBytes: report.combined.peakMemoryBytes }
    : undefined;
  const chosen = chooseTaskPreset(confirmed, baseline, noise);
  const baselineEffect: KnobEffect = { knobs: knobsOfEngineConfig(report.baseline.config), passRate: rate(report.baseline), tokensPerSecond: speed(report.baseline), peakMemoryBytes: report.baseline.peakMemoryBytes };
  const changedEffect = (entry: QualitySearchEntry): KnobEffect => ({ knobs: changed(entry.config), passRate: rate(entry), tokensPerSecond: speed(entry), peakMemoryBytes: entry.peakMemoryBytes });
  const knobEntries = report.entries.filter((entry) => Object.keys(changed(entry.config)).length > 0);
  const sweeps = knobEntries.map((entry) => ({ knobs: changed(entry.config), passRate: rate(entry), tokensPerSecond: speed(entry) }));
  const combinedScore = confirmed ? { passRate: mean(confirmed.passRates), tokensPerSecond: confirmed.tokensPerSecond } : undefined;
  const knobEffects = knobEffectsForChangedKnobs(chosen.knobs, sweeps, combinedScore);
  const preset: TaskPreset | undefined = chosen.reason === "defaults" || !confirmed
    ? undefined
    : {
        version: 1, modelKey: meta.modelKey, task, knobs: chosen.knobs, reason: chosen.reason,
        baselinePassRate: mean(baseline.passRates), presetPassRate: mean(confirmed.passRates),
        baselineTokensPerSecond: baseline.tokensPerSecond, presetTokensPerSecond: confirmed.tokensPerSecond,
        budgetSeconds: meta.budgetSeconds, engineVersion: meta.engineVersion, modelSignature: meta.modelSignature,
        createdAt: meta.now ?? Date.now(),
        ...(knobEffects.length > 0 ? { knobEffects } : {}),
      };
  return {
    task, category: TASK_SUITE_CATEGORIES[task], suiteTasks: search.total, noiseBand: noise, timedOut: report.timedOut ?? false,
    baseline: baselineEffect, candidates: knobEntries.map(changedEffect),
    ...(report.combined ? { confirmed: changedEffect(report.combined) } : {}), chosen, ...(preset ? { preset } : {}),
  };
}
