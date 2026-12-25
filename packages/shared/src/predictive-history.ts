/**
 * Outcome history for predictive routing (row 1595,
 * specs/predictive-router-and-harness-rows1594-1596.md): verified local outcomes of real routed
 * first turns, aggregated per exact qualified revision. Pure: no I/O, clock or randomness.
 * Persistence belongs to the Personal provider-config document, next to the routing setting.
 */
import { z } from "zod";
import { adaptiveModelKey, type AdaptiveModelRef } from "./adaptive-routing.js";

const modelRefSchema = z
  .object({
    providerId: z.string().trim().min(1).max(200),
    modelId: z.string().trim().min(1).max(400),
  })
  .strict();

export const PREDICTIVE_OUTCOME_HISTORY_MAX_ENTRIES = 64;
export const PREDICTIVE_HISTORY_DEFAULT_WEIGHT = 1;
export const PREDICTIVE_HISTORY_DEFAULT_MIN_SAMPLES = 3;

export const predictiveOutcomeHistoryEntrySchema = z
  .object({
    model: modelRefSchema,
    /** The exact qualified revision these outcomes were observed on. */
    revision: z.string().trim().min(1).max(200),
    ok: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    latencySamples: z.number().int().nonnegative(),
    latencyTotalMs: z.number().nonnegative(),
    lastAt: z.number().int().nonnegative(),
  })
  .strict();
export type PredictiveOutcomeHistoryEntry = z.infer<typeof predictiveOutcomeHistoryEntrySchema>;

export const predictiveOutcomeHistorySchema = z
  .object({
    version: z.literal(1),
    entries: z.array(predictiveOutcomeHistoryEntrySchema).max(PREDICTIVE_OUTCOME_HISTORY_MAX_ENTRIES),
  })
  .strict();
export type PredictiveOutcomeHistory = z.infer<typeof predictiveOutcomeHistorySchema>;

export function emptyPredictiveOutcomeHistory(): PredictiveOutcomeHistory {
  return { version: 1, entries: [] };
}

/** One observed outcome of a real routed turn; ids and numbers only. */
export interface PredictiveOutcomeRecord {
  model: AdaptiveModelRef;
  revision: string;
  outcome: "ok" | "failed";
  latencyMs?: number;
  at: number;
}

function historyEntryOrder(
  left: PredictiveOutcomeHistoryEntry,
  right: PredictiveOutcomeHistoryEntry,
): number {
  if (left.lastAt !== right.lastAt) return left.lastAt - right.lastAt;
  const byModel = adaptiveModelKey(left.model).localeCompare(adaptiveModelKey(right.model));
  return byModel !== 0 ? byModel : left.revision.localeCompare(right.revision);
}

/**
 * Folds one observed outcome into the history. Bounded: a new revision beyond the entry cap evicts
 * the least recently recorded entry (deterministic ties). Returns a new history; never mutates.
 */
export function recordPredictiveOutcome(
  history: PredictiveOutcomeHistory,
  record: PredictiveOutcomeRecord,
): PredictiveOutcomeHistory {
  const key = adaptiveModelKey(record.model);
  const existing = history.entries.find(
    (entry) => adaptiveModelKey(entry.model) === key && entry.revision === record.revision,
  );
  const latency = record.latencyMs !== undefined && Number.isFinite(record.latencyMs) && record.latencyMs >= 0
    ? record.latencyMs
    : undefined;
  const next: PredictiveOutcomeHistoryEntry = existing
    ? {
        ...existing,
        ok: existing.ok + (record.outcome === "ok" ? 1 : 0),
        failed: existing.failed + (record.outcome === "failed" ? 1 : 0),
        latencySamples: existing.latencySamples + (latency !== undefined ? 1 : 0),
        latencyTotalMs: existing.latencyTotalMs + (latency ?? 0),
        lastAt: record.at,
      }
    : {
        model: { providerId: record.model.providerId, modelId: record.model.modelId },
        revision: record.revision,
        ok: record.outcome === "ok" ? 1 : 0,
        failed: record.outcome === "failed" ? 1 : 0,
        latencySamples: latency !== undefined ? 1 : 0,
        latencyTotalMs: latency ?? 0,
        lastAt: record.at,
      };
  const entries = existing
    ? history.entries.map((entry) => (entry === existing ? next : entry))
    : [...history.entries, next];
  if (entries.length <= PREDICTIVE_OUTCOME_HISTORY_MAX_ENTRIES) return { version: 1, entries };
  const evict = [...entries].sort(historyEntryOrder)[0]!;
  return { version: 1, entries: entries.filter((entry) => entry !== evict) };
}

/** The history entry for one exact qualified revision, or undefined. A stale revision never matches. */
export function predictiveHistoryFor(
  history: PredictiveOutcomeHistory | undefined,
  model: AdaptiveModelRef,
  revision: string,
): PredictiveOutcomeHistoryEntry | undefined {
  if (!history) return undefined;
  const key = adaptiveModelKey(model);
  return history.entries.find(
    (entry) => adaptiveModelKey(entry.model) === key && entry.revision === revision,
  );
}

/** Mean observed latency in ms, or undefined when no latency was ever recorded. */
export function predictiveHistoryMeanLatencyMs(
  entry: PredictiveOutcomeHistoryEntry,
): number | undefined {
  return entry.latencySamples > 0 ? Math.round(entry.latencyTotalMs / entry.latencySamples) : undefined;
}
