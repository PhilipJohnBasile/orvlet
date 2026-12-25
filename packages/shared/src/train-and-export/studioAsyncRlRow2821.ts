import { z } from "zod";

/**
 * Asynchronous reinforcement learning with a resident engine (row 2821, specs/model-studio-async-rl-row2821.md).
 * The Orvlet Engine generates the rollouts of batch k+1 while the trainer updates the LoRA adapter on batch k; each
 * finished update is hot-swapped into later rollouts as a new library adapter, so rollouts are at most one policy
 * version stale. Pure: schemas, the reward, group-relative advantages and the overlap measurement.
 */
export const ASYNC_RL_MAX_BATCHES = 16;
const name = z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/u);

export const asyncRlRequestSchemas = [
  z.strictObject({
    op: z.literal("startAsyncRl"),
    model: z.string().min(1).max(2048),
    /** JSONL of `{prompt, completion}` rows (or `{messages}` with a user and an assistant turn). */
    datasetPath: z.string().min(1).max(4096).startsWith("/"),
    name,
    batches: z.number().int().min(2).max(ASYNC_RL_MAX_BATCHES).default(6),
    promptsPerBatch: z.number().int().min(1).max(8).default(4),
    groupSize: z.number().int().min(2).max(8).default(4),
    learningRate: z.number().positive().max(0.001).default(1e-4),
    rank: z.number().int().min(1).max(64).default(8),
    maxTokens: z.number().int().min(1).max(128).default(16),
    temperature: z.number().min(0.1).max(2).default(1),
    heldOutRows: z.number().int().min(2).max(32).default(8),
    seed: z.number().int().min(0).max(4_294_967_295).default(3),
    /** `false` runs the same schedule one stage at a time (generate, then update), as the baseline to compare against. */
    pipelined: z.boolean().default(true),
    /** Studio S-7: a stored, usable verifier audit whose command scores each rollout (pass is reward 1) instead of the overlap with the reference. */
    verifierAuditId: z.string().regex(/^[0-9a-f]{12}$/u).optional(),
  }),
  z.strictObject({ op: z.literal("stopAsyncRl"), runId: z.string().uuid() }),
  z.strictObject({ op: z.literal("listAsyncRl") }),
] as const;
export type StartAsyncRlRequest = z.infer<(typeof asyncRlRequestSchemas)[0]>;

const interval = z.object({ start: z.number(), end: z.number().optional() });
export const asyncRlRecordSchema = z.object({
  id: z.string().uuid(),
  at: z.number(),
  name,
  model: z.string().max(2048),
  state: z.enum(["running", "completed", "stopped", "failed", "interrupted"]),
  pipelined: z.boolean(),
  totalBatches: z.number().int().positive(),
  /** What scored the rollouts: the overlap with the reference answers, or an audited verifier command (S-7). */
  reward: z.object({ kind: z.enum(["overlap", "verifier"]), auditId: z.string().optional(), falsePositiveRate: z.number().optional(), networkDenied: z.boolean().optional(), verifierErrors: z.number().int().nonnegative().optional() }).optional(),
  rollouts: z.array(
    interval.extend({
      batch: z.number().int().nonnegative(),
      /** The policy version that generated the batch: 0 is the base model, k the adapter after update k. */
      policyVersion: z.number().int().nonnegative(),
      adapterId: z.string().optional(),
      samples: z.number().int().nonnegative(),
      meanReward: z.number().optional(),
    }),
  ),
  updates: z.array(interval.extend({ step: z.number().int().positive(), loss: z.number().nullable().optional(), skipped: z.boolean().optional(), adapterId: z.string().optional() })),
  heldOut: z.object({ rows: z.number().int(), base: z.number().optional(), final: z.number().optional(), finalAdapterId: z.string().optional() }).optional(),
  seconds: z.number().optional(),
  /** Seconds in which a rollout batch and a trainer update were both running. */
  overlapSeconds: z.number().optional(),
  error: z.string().max(1000).optional(),
});
export type AsyncRlRecord = z.infer<typeof asyncRlRecordSchema>;

/** Lower-case words of a completion, punctuation stripped. */
export function rewardTokens(text: string): string[] {
  return text.toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, " ").split(/\s+/u).filter(Boolean);
}

/** Token-overlap F1 between a completion and the reference, in [0, 1]; the rollout reward. */
export function overlapReward(completion: string, reference: string): number {
  const got = rewardTokens(completion);
  const want = rewardTokens(reference);
  if (got.length === 0 || want.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const token of want) counts.set(token, (counts.get(token) ?? 0) + 1);
  let hits = 0;
  for (const token of got) {
    const left = counts.get(token) ?? 0;
    if (left > 0) {
      hits += 1;
      counts.set(token, left - 1);
    }
  }
  if (hits === 0) return 0;
  const precision = hits / got.length;
  const recall = hits / want.length;
  return (2 * precision * recall) / (precision + recall);
}

/** Group-relative advantages: each reward minus the mean of its prompt's group. */
export function groupAdvantages(groups: readonly (readonly number[])[]): number[][] {
  return groups.map((group) => {
    const mean = group.reduce((sum, value) => sum + value, 0) / Math.max(group.length, 1);
    return group.map((value) => value - mean);
  });
}

/** Total seconds in which at least one rollout interval and one update interval overlap. */
export function overlapSeconds(record: Pick<AsyncRlRecord, "rollouts" | "updates">): number {
  const spans = (items: readonly { start: number; end?: number }[]) => items.filter((item) => item.end !== undefined).map((item) => [item.start, item.end!] as const);
  const updates = spans(record.updates);
  let total = 0;
  for (const [rolloutStart, rolloutEnd] of spans(record.rollouts)) {
    const clipped = updates
      .map(([start, end]) => [Math.max(start, rolloutStart), Math.min(end, rolloutEnd)] as const)
      .filter(([start, end]) => end > start)
      .sort((a, b) => a[0] - b[0]);
    let cursor = -Infinity;
    for (const [start, end] of clipped) {
      const from = Math.max(start, cursor);
      if (end > from) total += end - from;
      cursor = Math.max(cursor, end);
    }
  }
  return total / 1000;
}

export function describeAsyncRl(record: AsyncRlRecord): string[] {
  const lines = [`${record.name}: ${record.state}, ${record.pipelined ? "rollouts overlap training" : "one stage at a time"}, ${record.rollouts.filter((r) => r.end).length}/${record.totalBatches} rollout batches and ${record.updates.filter((u) => u.end).length} updates.`];
  if (record.reward?.kind === "verifier") lines.push(`Reward: audited verifier ${record.reward.auditId ?? ""} (false-positive rate ${((record.reward.falsePositiveRate ?? 0) * 100).toFixed(1)}%), pass is 1 and fail is 0${record.reward.networkDenied === false ? "; the operating system could not deny the verifier network access" : ""}${record.reward.verifierErrors ? `; ${record.reward.verifierErrors} verifier errors (timeouts or crashes) were counted as fails` : ""}.`);
  else lines.push("Reward: word overlap with the reference answers.");
  for (const batch of record.rollouts.filter((r) => r.end)) lines.push(`Batch ${batch.batch + 1}: generated by policy v${batch.policyVersion}${batch.adapterId ? ` (${batch.adapterId})` : " (base model)"}, mean reward ${batch.meanReward?.toFixed(3) ?? "n/a"} over ${batch.samples} rollouts.`);
  if (record.overlapSeconds !== undefined) lines.push(record.pipelined ? `Generation and training ran at the same time for ${record.overlapSeconds.toFixed(1)} s.` : "No overlap by design.");
  if (record.heldOut?.base !== undefined && record.heldOut.final !== undefined) lines.push(`Held-out reward (${record.heldOut.rows} rows): base ${record.heldOut.base.toFixed(3)}, after training ${record.heldOut.final.toFixed(3)}.`);
  if (record.heldOut?.base !== undefined && record.heldOut.final !== undefined && record.heldOut.final < record.heldOut.base - 1e-9) lines.push("Warning: the held-out reward fell below the base model's, so this adapter is worse than the base model on the held-out rows. Do not use it; try a lower learning rate or fewer batches.");
  if (record.seconds !== undefined) lines.push(`Total ${record.seconds.toFixed(0)} s.`);
  if (record.error) lines.push(`Error: ${record.error}`);
  return lines;
}
