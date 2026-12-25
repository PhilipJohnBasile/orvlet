import { z } from "zod";
import { trainingHyperparametersSchema, type TrainingHyperparameters } from "./hyperparameters.js";
import { preparedDatasetIdSchema } from "./preparation.js";

/**
 * Hyperparameter sweeps (row 2810, specs/model-studio-sweep-row2810.md): a bounded grid over learning rate,
 * LoRA rank and batch size, queued one run at a time, compared on the held-out split every run shares,
 * keeping only the winner's adapter unless the user asks to keep all. Pure; Main owns the runs.
 */

export const SWEEP_MAX_CELLS = 8;
export const SWEEP_AXES = ["learningRate", "rank", "batchSize"] as const;
export type SweepAxis = (typeof SWEEP_AXES)[number];

const axisValues = <T extends z.ZodTypeAny>(schema: T) => z.array(schema).min(1).max(SWEEP_MAX_CELLS);
export const sweepGridSchema = z
  .object({
    learningRate: axisValues(z.number().positive().max(0.01)).optional(),
    rank: axisValues(z.number().int().min(1).max(256)).optional(),
    batchSize: axisValues(z.number().int().min(1).max(64)).optional(),
  })
  .strict();
export type SweepGrid = z.infer<typeof sweepGridSchema>;

/** The cells of a grid in a fixed order (learning rate outermost); duplicates within an axis are dropped. */
export function expandSweepGrid(grid: SweepGrid): { learningRate?: number; rank?: number; batchSize?: number }[] {
  let cells: { learningRate?: number; rank?: number; batchSize?: number }[] = [{}];
  for (const axis of SWEEP_AXES) {
    const values = grid[axis];
    if (!values) continue;
    const unique = [...new Set(values)];
    cells = cells.flatMap((cell) => unique.map((value) => ({ ...cell, [axis]: value })));
  }
  return cells;
}

export function sweepGridProblem(grid: SweepGrid): string | undefined {
  const axes = SWEEP_AXES.filter((axis) => grid[axis]);
  if (axes.length === 0) return "Choose at least one setting to sweep.";
  const cells = expandSweepGrid(grid).length;
  if (cells < 2) return "A sweep needs at least two different values to compare.";
  if (cells > SWEEP_MAX_CELLS) return `This grid makes ${cells} runs; a sweep is bounded to ${SWEEP_MAX_CELLS}.`;
  return undefined;
}

export const startSweepRequestSchema = z
  .object({
    op: z.literal("startSweep"),
    model: z.string().min(1).max(2048),
    datasetPath: z.string().min(1).max(4096).startsWith("/").optional(),
    preparedDatasetId: preparedDatasetIdSchema.optional(),
    /** Prefix for the run names (`<name>-1`, `<name>-2`, …). */
    name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/u),
    hyperparameters: trainingHyperparametersSchema,
    grid: sweepGridSchema,
    /** Keep every run's adapter instead of only the winner's. */
    keepAll: z.boolean().default(false),
  })
  .refine((request) => Boolean(request.datasetPath) !== Boolean(request.preparedDatasetId), { path: ["datasetPath"], message: "Choose exactly one dataset source." })
  .refine((request) => sweepGridProblem(request.grid) === undefined, { path: ["grid"], message: `A sweep needs a grid of two to ${SWEEP_MAX_CELLS} runs with at least two different values.` })
  .refine((request) => request.hyperparameters.method === "sft", { path: ["hyperparameters"], message: "Sweeps compare held-out loss, so they run SFT jobs." });
export type StartSweepRequest = z.infer<typeof startSweepRequestSchema>;

export const sweepIdSchema = z.string().uuid();
export const sweepCellStateSchema = z.enum(["pending", "running", "completed", "failed", "stopped"]);

export const sweepCellSchema = z.object({
  index: z.number().int().positive(),
  settings: z.object({ learningRate: z.number().optional(), rank: z.number().optional(), batchSize: z.number().optional() }),
  state: sweepCellStateSchema,
  jobId: z.string().max(128).optional(),
  /** The held-out loss at the run's last evaluation (and the loss at the iteration the run kept). */
  heldOutLoss: z.number().finite().optional(),
  adapterKept: z.boolean().optional(),
  error: z.string().max(500).optional(),
});
export type SweepCell = z.infer<typeof sweepCellSchema>;

export const sweepRecordSchema = z.object({
  id: sweepIdSchema,
  name: z.string().max(80),
  model: z.string().max(2048),
  keepAll: z.boolean(),
  createdAt: z.number(),
  state: z.enum(["running", "completed", "stopped", "interrupted", "failed"]),
  cells: z.array(sweepCellSchema).min(2).max(SWEEP_MAX_CELLS),
  /** Index of the cell with the lowest held-out loss, once at least one run completed. */
  winner: z.number().int().positive().optional(),
  /** The base settings each cell overrides. */
  hyperparameters: trainingHyperparametersSchema,
});
export type SweepRecord = z.infer<typeof sweepRecordSchema>;

export function sweepCellHyperparameters(base: TrainingHyperparameters, settings: SweepCell["settings"]): TrainingHyperparameters {
  return { ...base, ...(settings.learningRate !== undefined ? { learningRate: settings.learningRate } : {}), ...(settings.rank !== undefined ? { rank: settings.rank } : {}), ...(settings.batchSize !== undefined ? { batchSize: settings.batchSize } : {}) };
}

/** The completed cell with the lowest held-out loss; ties go to the earlier cell. */
export function sweepWinner(cells: readonly SweepCell[]): number | undefined {
  let best: SweepCell | undefined;
  for (const cell of cells) {
    if (cell.state !== "completed" || cell.heldOutLoss === undefined || !Number.isFinite(cell.heldOutLoss)) continue;
    if (!best || cell.heldOutLoss < best.heldOutLoss!) best = cell;
  }
  return best?.index;
}

export function newSweepRecord(id: string, request: StartSweepRequest, now: number): SweepRecord {
  const cells = expandSweepGrid(request.grid).map((settings, offset) => ({ index: offset + 1, settings, state: "pending" as const }));
  return { id, name: request.name, model: request.model, keepAll: request.keepAll, createdAt: now, state: "running", cells, hyperparameters: request.hyperparameters };
}

export const sweepRequestSchemas = [
  startSweepRequestSchema,
  z.object({ op: z.literal("stopSweep"), sweepId: sweepIdSchema }),
  z.object({ op: z.literal("listSweeps") }),
] as const;
