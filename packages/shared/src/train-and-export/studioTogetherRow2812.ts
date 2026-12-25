import { z } from "zod";
import { trainingHyperparametersSchema } from "./hyperparameters.js";

/**
 * Compatible LoRA jobs trained together (row 2812, specs/model-studio-multi-lora-row2812.md). Pure: schemas. Jobs on one
 * base model that share rank, scale, layers, batch size and sequence length train in one batch: one forward pass over
 * all their rows, each job with its own data, Adam state, adapter and cancel. Optionally every job is also run alone
 * through the same trainer and compared, so the equality with the solo run is shown, not assumed.
 */
export const TOGETHER_MAX_JOBS = 4;
const name = z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/u);

export const togetherRequestSchemas = [
  z
    .strictObject({
      op: z.literal("startTogether"),
      model: z.string().min(1).max(2048),
      jobs: z.array(z.strictObject({ name, datasetPath: z.string().min(1).max(4096).startsWith("/"), learningRate: z.number().positive().max(0.01).optional(), seed: z.number().int().min(0).max(4_294_967_295).optional(), iterations: z.number().int().min(1).max(100_000).optional() })).min(2).max(TOGETHER_MAX_JOBS),
      /** The settings every job shares; each job may override learning rate, seed and iterations. */
      hyperparameters: trainingHyperparametersSchema,
      compareSolo: z.boolean().default(false),
    })
    .refine((request) => new Set(request.jobs.map((job) => job.name)).size === request.jobs.length, { path: ["jobs"], message: "Each job needs its own name." })
    .refine((request) => request.hyperparameters.method === "sft" && request.hyperparameters.fineTuneType === "lora" && !request.hyperparameters.sequencePacking, { path: ["hyperparameters"], message: "Training together runs plain LoRA SFT jobs." }),
  z.strictObject({ op: z.literal("stopTogetherJob"), batchId: z.string().uuid(), name }),
  z.strictObject({ op: z.literal("listTogether") }),
] as const;

export type StartTogetherRequest = z.infer<(typeof togetherRequestSchemas)[0]>;

const member = z.object({
  name,
  state: z.enum(["queued", "running", "completed", "stopped", "failed"]),
  iteration: z.number().int().nonnegative(),
  iterations: z.number().int().positive(),
  trainLoss: z.number().nullable().optional(),
  validLoss: z.number().nullable().optional(),
  /** Row 2434: this job's own loss curve, sampled while it trained in the batch. */
  lossCurve: z.array(z.object({ iteration: z.number().int().positive(), loss: z.number().finite() })).max(500).optional(),
  adapterId: z.string().optional(),
  trainExamples: z.number().int().optional(),
});
export const togetherRecordSchema = z.object({
  id: z.string().uuid(),
  at: z.number(),
  model: z.string().max(2048),
  state: z.enum(["running", "completed", "stopped", "failed", "interrupted"]),
  members: z.array(member).min(2).max(TOGETHER_MAX_JOBS),
  loadSeconds: z.number().optional(),
  seconds: z.number().optional(),
  sharedModules: z.number().int().optional(),
  solo: z
    .object({
      ok: z.boolean(),
      weightTolerance: z.number(),
      lossTolerance: z.number(),
      checks: z.array(z.object({ id: z.string(), maxRelativeWeightDifference: z.number(), validLossBatch: z.number().nullable(), validLossSolo: z.number().nullable(), relativeValidLossDifference: z.number().nullable() })),
    })
    .optional(),
  error: z.string().max(1000).optional(),
});
export type TogetherRecord = z.infer<typeof togetherRecordSchema>;

export function describeTogether(record: TogetherRecord): string[] {
  const lines = [`${record.members.length} jobs on ${record.model} trained in one batch${record.seconds !== undefined ? ` in ${record.seconds.toFixed(0)} s` : ""}${record.sharedModules ? `, sharing ${record.sharedModules} base layers` : ""}.`];
  for (const item of record.members) lines.push(`${item.name}: ${item.state}, ${item.iteration}/${item.iterations} steps${item.validLoss != null ? `, held-out loss ${item.validLoss.toFixed(4)}` : ""}${item.adapterId ? `, adapter ${item.adapterId}` : ""}`);
  if (record.solo) {
    for (const check of record.solo.checks) {
      lines.push(`${check.id} against its solo run: adapter weights differ by ${(check.maxRelativeWeightDifference * 100).toExponential(1)}% of the largest weight${check.relativeValidLossDifference != null ? `, held-out loss by ${(check.relativeValidLossDifference * 100).toFixed(2)}%` : ""}`);
    }
    lines.push(record.solo.ok ? `Every result equals its solo run within tolerance (weights ${(record.solo.weightTolerance * 100).toFixed(1)}%, loss ${(record.solo.lossTolerance * 100).toFixed(0)}%).` : "A result differs from its solo run beyond tolerance.");
  }
  if (record.error) lines.push(`Error: ${record.error}`);
  return lines;
}
