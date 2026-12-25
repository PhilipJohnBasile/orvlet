import { z } from "zod";

/**
 * Adapter soup and interpolation sweep (row 2824, specs/model-studio-soup-row2824.md). Pure: request schemas and
 * the sweep-point generator. The merge itself (an exact weighted sum of LoRA updates) is the worker's.
 */
export const SOUP_MAX_ADAPTERS = 4;
export const SOUP_MAX_POINTS = 11;

const adapterId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/u);
const weights = z.array(z.number().min(-1).max(2)).min(2).max(SOUP_MAX_ADAPTERS);

export const soupSweepRequestSchema = z
  .strictObject({
    op: z.literal("soupSweep"),
    adapterIds: z.array(adapterId).min(2).max(SOUP_MAX_ADAPTERS),
    /** Each point is one weight vector, one weight per adapter. */
    points: z.array(weights).min(2).max(SOUP_MAX_POINTS),
    evaluationSetPath: z.string().min(1).max(4096).startsWith("/"),
    evaluationSetVersion: z.string().min(1).max(128),
  })
  .refine((request) => new Set(request.adapterIds).size === request.adapterIds.length, { path: ["adapterIds"], message: "Choose different adapters." })
  .refine((request) => request.points.every((point) => point.length === request.adapterIds.length), { path: ["points"], message: "Every point needs one weight per adapter." });

export const saveSoupRequestSchema = z
  .strictObject({ op: z.literal("saveSoup"), adapterIds: z.array(adapterId).min(2).max(SOUP_MAX_ADAPTERS), weights, name: adapterId })
  .refine((request) => request.adapterIds.length === request.weights.length, { path: ["weights"], message: "One weight per adapter." });

export const soupRequestSchemas = [soupSweepRequestSchema, saveSoupRequestSchema] as const;

export interface SoupPoint {
  readonly weights: readonly number[];
  readonly heldOutLoss?: number;
  readonly error?: string;
}
export interface SoupSweepResult {
  readonly adapterIds: readonly string[];
  readonly evaluationSetSHA256?: string;
  readonly points: readonly SoupPoint[];
  /** Index of the lowest held-out loss. */
  readonly best?: number;
}

/** Evenly spaced mixing points between two adapters: (1, 0) … (0, 1). */
export function interpolationPoints(count: number): number[][] {
  const steps = Math.min(Math.max(2, Math.round(count)), SOUP_MAX_POINTS);
  return Array.from({ length: steps }, (_, index) => {
    const t = Math.round((index / (steps - 1)) * 1000) / 1000;
    return [Math.round((1 - t) * 1000) / 1000, t];
  });
}

export function bestSoupPoint(points: readonly SoupPoint[]): number | undefined {
  let best: number | undefined;
  points.forEach((point, index) => {
    if (point.heldOutLoss !== undefined && Number.isFinite(point.heldOutLoss) && (best === undefined || point.heldOutLoss < points[best]!.heldOutLoss!)) best = index;
  });
  return best;
}
