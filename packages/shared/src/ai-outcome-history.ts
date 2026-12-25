// What this Mac has learned about each AI (specs/multi-ai-chat.md, "Suggest the right AI for a turn", row 3233): one small
// record per finished run (which AI, what kind of request, whether it finished, how long). Local only, counts and a request
// class, never message text.
import { z } from "zod";
import { aiAttributionSchema } from "./ai-participants.js";
import type { AiSuggestionCandidate } from "./ai-suggestion.js";

export const AI_OUTCOME_HISTORY_FILE_NAME = "ai-run-outcomes.jsonl";
export const AI_OUTCOME_HISTORY_MAX_RECORDS = 2000;

export const aiOutcomeRecordSchema = z
  .object({
    at: z.number().int().nonnegative(),
    aiId: z.string().min(1).max(64),
    title: z.string().min(1).max(160),
    location: aiAttributionSchema.shape.location,
    /** From the local request classifier (`coding`, `writing`, …); never the text itself. */
    taskClass: z.string().min(1).max(40),
    ok: z.boolean(),
    durationMs: z.number().nonnegative(),
    totalTokens: z.number().nonnegative().optional(),
    /** The run's priced cost in US dollars, when the usage store could price it; absent is unknown, never free (row 3233). */
    costUsd: z.number().nonnegative().optional(),
    /** The model a built-in run used, so each local model can be a candidate of its own (row 3233). */
    model: z.object({ providerId: z.string().min(1).max(160), modelId: z.string().min(1).max(400) }).strict().optional(),
  })
  .strict();
export type AiOutcomeRecord = z.infer<typeof aiOutcomeRecordSchema>;

export function parseAiOutcomeLines(text: string): AiOutcomeRecord[] {
  const records: AiOutcomeRecord[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = aiOutcomeRecordSchema.safeParse(JSON.parse(line));
      if (parsed.success) records.push(parsed.data);
    } catch {
      // A line cut by a crash is skipped.
    }
  }
  return records;
}

const meanOf = (runs: readonly AiOutcomeRecord[]) => {
  const priced = runs.flatMap((run) => (run.costUsd === undefined ? [] : [run.costUsd]));
  return {
    samples: runs.length,
    successes: runs.filter((run) => run.ok).length,
    meanLatencyMs: runs.reduce((sum, run) => sum + run.durationMs, 0) / runs.length,
    // Only priced runs count; with none priced the cost stays unknown, never free.
    ...(priced.length > 0 ? { meanCostUsd: priced.reduce((sum, cost) => sum + cost, 0) / priced.length } : {}),
  };
};

/** The id of a local model as a candidate of its own: `model:<providerId>/<modelId>`. */
export const aiModelCandidateId = (model: { providerId: string; modelId: string }): string => `model:${model.providerId}/${model.modelId}`;

/**
 * Past runs of every AI for one kind of request, as suggestion candidates. Each local model the built-in agent ran on is also a
 * candidate of its own, so what this Mac has learned about one model can be weighed (and its memory fit checked) separately.
 */
export function candidatesFromOutcomes(records: readonly AiOutcomeRecord[], taskClass: string): AiSuggestionCandidate[] {
  const byAi = new Map<string, { title: string; location: AiOutcomeRecord["location"]; runs: AiOutcomeRecord[]; model?: { providerId: string; modelId: string } }>();
  const add = (id: string, record: AiOutcomeRecord, title: string, model?: { providerId: string; modelId: string }) => {
    const entry = byAi.get(id) ?? { title, location: record.location, runs: [], ...(model ? { model } : {}) };
    entry.title = title;
    entry.runs.push(record);
    byAi.set(id, entry);
  };
  for (const record of records) {
    if (record.taskClass !== taskClass) continue;
    add(record.aiId, record, record.title);
    if (record.model && record.location === "local") add(aiModelCandidateId(record.model), record, record.model.modelId.split("/").at(-1) ?? record.model.modelId, record.model);
  }
  return [...byAi.entries()].map(([id, entry]) => ({
    ai: {
      runner: id === "orvlet" || id.startsWith("model:") ? ("orvlet" as const) : ("external" as const),
      id,
      integration: id.startsWith("model:") ? "orvlet" : id,
      title: entry.title,
      location: entry.location,
      ...(entry.model ? { providerId: entry.model.providerId, modelId: entry.model.modelId } : {}),
    },
    outcomes: meanOf(entry.runs),
  }));
}
