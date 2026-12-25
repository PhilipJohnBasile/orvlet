/** Small-data fine-tune guard (row 2735): checkpoint cadence, overfit onset, best-validation checkpoint. */
export const MAX_CHECKPOINT_INTERVAL = 25;
export interface ValPoint { iteration: number; valLoss: number }
export interface OverfitReport { bestIteration: number; bestValLoss: number; finalIteration: number; finalValLoss: number; overfit: boolean; recommendedCheckpoint: number }

export function validateCheckpointInterval(every: number): { ok: boolean; reason?: string } {
  return Number.isInteger(every) && every >= 1 && every <= MAX_CHECKPOINT_INTERVAL ? { ok: true }
    : { ok: false, reason: `Checkpoint interval must be 1 to ${MAX_CHECKPOINT_INTERVAL} iterations so an early validation minimum is not lost.` };
}

/** `checkpoints` are iterations that were saved; the recommendation is the saved one nearest the validation minimum. */
export function overfitReport(points: readonly ValPoint[], checkpoints: readonly number[]): OverfitReport | null {
  const valid = points.filter((p) => Number.isFinite(p.valLoss));
  if (valid.length === 0 || checkpoints.length === 0) return null;
  const best = valid.reduce((a, b) => (b.valLoss < a.valLoss ? b : a));
  const last = valid.reduce((a, b) => (b.iteration > a.iteration ? b : a));
  const recommended = checkpoints.reduce((a, b) => (Math.abs(b - best.iteration) < Math.abs(a - best.iteration) ? b : a));
  return { bestIteration: best.iteration, bestValLoss: best.valLoss, finalIteration: last.iteration, finalValLoss: last.valLoss, overfit: last.valLoss > best.valLoss, recommendedCheckpoint: recommended };
}
