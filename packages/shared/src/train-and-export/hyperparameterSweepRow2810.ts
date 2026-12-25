/**
 * Hyperparameter sweeps (specs/train-hyperparameter-sweeps-row-2810.md): a bounded grid over the
 * learning rate, LoRA rank and batch size, run one fine-tune at a time and ranked on the held-out
 * validation split. Pure rules shared by Main and the UI.
 */
import { z } from "zod";
import { preparedDatasetIdSchema } from "./preparation.js";
import { trainingHyperparametersSchema, type TrainingHyperparameters } from "./hyperparameters.js";

export const SWEEP_MAX_RUNS = 12;
export const SWEEP_MAX_VALUES_PER_AXIS = 6;

export const sweepAxesSchema = z
  .object({
    learningRate: z.array(z.number().positive().max(0.01)).min(1).max(SWEEP_MAX_VALUES_PER_AXIS).optional(),
    rank: z.array(z.number().int().min(1).max(256)).min(1).max(SWEEP_MAX_VALUES_PER_AXIS).optional(),
    batchSize: z.array(z.number().int().min(1).max(64)).min(1).max(SWEEP_MAX_VALUES_PER_AXIS).optional(),
  })
  .strict();
export type SweepAxes = z.infer<typeof sweepAxesSchema>;

export interface SweepSettings {
  readonly learningRate: number;
  readonly rank: number;
  readonly batchSize: number;
}

/** Distinct values per axis (duplicates collapse), falling back to the base hyperparameters. */
export function expandSweepGrid(base: Pick<TrainingHyperparameters, "learningRate" | "rank" | "batchSize">, axes: SweepAxes): SweepSettings[] {
  const unique = <T>(values: readonly T[] | undefined, fallback: T): T[] => [...new Set(values?.length ? values : [fallback])];
  const rates = unique(axes.learningRate, base.learningRate);
  const ranks = unique(axes.rank, base.rank);
  const batches = unique(axes.batchSize, base.batchSize);
  const grid: SweepSettings[] = [];
  for (const learningRate of rates) for (const rank of ranks) for (const batchSize of batches) grid.push({ learningRate, rank, batchSize });
  return grid;
}

/** Refuses a sweep that varies nothing or exceeds the run bound; returns the grid otherwise. */
export function planSweep(base: TrainingHyperparameters, axes: SweepAxes): SweepSettings[] {
  const grid = expandSweepGrid(base, axes);
  if (grid.length < 2) throw new Error("A sweep needs at least two different settings to compare.");
  if (grid.length > SWEEP_MAX_RUNS) throw new Error(`This sweep would run ${grid.length} fine-tunes; at most ${SWEEP_MAX_RUNS} are allowed. Remove some values.`);
  if (base.method !== "sft" && base.method !== undefined) throw new Error("Sweeps compare held-out loss, so they support supervised fine-tuning only.");
  for (const settings of grid) {
    const checked = trainingHyperparametersSchema.safeParse(sweepRunHyperparameters(base, settings));
    if (!checked.success) throw new Error(`Run with learning rate ${settings.learningRate}, rank ${settings.rank}, batch ${settings.batchSize} is not valid: ${checked.error.issues[0]?.message ?? "invalid settings"}`);
  }
  return grid;
}

/** The base hyperparameters with one grid point applied; everything else (seed, iterations) is shared. */
export function sweepRunHyperparameters(base: TrainingHyperparameters, settings: SweepSettings): TrainingHyperparameters {
  return { ...base, learningRate: settings.learningRate, rank: settings.rank, batchSize: settings.batchSize };
}

export const sweepRunStateSchema = z.enum(["pending", "running", "completed", "failed", "stopped", "skipped"]);
export type SweepRunState = z.infer<typeof sweepRunStateSchema>;

export const sweepRunSchema = z.object({
  index: z.number().int().nonnegative(),
  settings: z.object({ learningRate: z.number(), rank: z.number().int(), batchSize: z.number().int() }),
  state: sweepRunStateSchema,
  jobId: z.string().optional(),
  adapterId: z.string().optional(),
  /** Final held-out loss, its iteration, and the number of held-out examples it was measured on. */
  validLoss: z.number().finite().nullable().optional(),
  validIteration: z.number().int().optional(),
  validExamples: z.number().int().nonnegative().optional(),
  note: z.string().max(500).optional(),
  /** True when the adapter folder was deleted because another run won. */
  adapterRemoved: z.boolean().optional(),
});
export type SweepRun = z.infer<typeof sweepRunSchema>;

export const sweepStateSchema = z.enum(["running", "completed", "cancelled", "failed", "interrupted"]);
export type SweepState = z.infer<typeof sweepStateSchema>;

export const sweepRecordSchema = z.object({
  format: z.literal("orvlet.hyperparameter-sweep"),
  version: z.literal(1),
  id: z.string().min(1).max(80),
  name: z.string().min(1).max(80),
  baseModel: z.string().min(1).max(2048),
  datasetSHA256: z.string().regex(/^[0-9a-f]{64}$/u).optional(),
  keepAll: z.boolean(),
  state: sweepStateSchema,
  createdAt: z.number(),
  updatedAt: z.number(),
  runs: z.array(sweepRunSchema).min(2).max(SWEEP_MAX_RUNS),
  winnerIndex: z.number().int().nonnegative().optional(),
  detail: z.string().max(1000).optional(),
});
export type SweepRecord = z.infer<typeof sweepRecordSchema>;

export interface SweepRanking {
  readonly winnerIndex: number | undefined;
  /** Run indexes that were not compared, with the reason. */
  readonly excluded: readonly { readonly index: number; readonly reason: string }[];
}

/**
 * Picks the lowest final held-out loss among completed runs that were measured on the same held-out
 * set (same non-zero example count) at their last iteration. Ties keep the earlier run.
 */
export function rankSweepRuns(runs: readonly SweepRun[], iterations: number): SweepRanking {
  const excluded: { index: number; reason: string }[] = [];
  const candidates: SweepRun[] = [];
  for (const run of runs) {
    if (run.state !== "completed") { excluded.push({ index: run.index, reason: `The run ${run.state === "pending" ? "did not start" : run.state}.` }); continue; }
    if (run.validLoss === null || run.validLoss === undefined || !(run.validExamples && run.validExamples > 0)) {
      excluded.push({ index: run.index, reason: "No held-out loss was measured (the dataset is too small for a held-out split at this batch size)." }); continue;
    }
    if (run.validIteration !== iterations) { excluded.push({ index: run.index, reason: `Held-out loss was last measured at iteration ${run.validIteration ?? "none"}, not the final iteration ${iterations}.` }); continue; }
    candidates.push(run);
  }
  const expected = candidates[0]?.validExamples;
  const comparable = candidates.filter((run) => {
    if (run.validExamples === expected) return true;
    excluded.push({ index: run.index, reason: `Measured on ${run.validExamples} held-out examples, not ${expected}; the sets differ.` });
    return false;
  });
  let winner: SweepRun | undefined;
  for (const run of comparable) if (!winner || run.validLoss! < winner.validLoss!) winner = run;
  return { winnerIndex: winner?.index, excluded };
}

/** Renderer to Main requests (spread into the Train request union). */
export const sweepRequestSchemas = [
  z.object({
    op: z.literal("startSweep"),
    model: z.string().min(1).max(2048),
    datasetPath: z.string().min(1).max(4096).startsWith("/").optional(),
    preparedDatasetId: preparedDatasetIdSchema.optional(),
    name: z.string().min(1).max(80).regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]*$/u, "Use letters, digits, spaces, '.', '_' and '-'."),
    hyperparameters: trainingHyperparametersSchema,
    axes: sweepAxesSchema,
    keepAll: z.boolean().optional(),
  }).strict(),
  z.object({ op: z.literal("cancelSweep"), sweepId: z.string().min(1).max(80) }).strict(),
] as const;

/** Row 2809: the background option of `startTraining` (specs/train-background-yield-row-2809.md). */
export const backgroundRequestFields = {
  /** Run only while the Mac is idle; pause when the user is active, hot or on battery. */
  background: z.boolean().optional(),
};

/** Train state fields added by this row. */
export interface SweepStateFields {
  /** Row 2810: hyperparameter sweeps, newest first (absent in states from older builds). */
  readonly sweeps?: readonly SweepRecord[];
}
export interface SweepResultFields {
  /** Row 2810: the sweep a startSweep request created. */
  readonly sweepId?: string;
}
