// Flint prefix checkpoints (ledger row 2161, specs/orvlet-engine-flint-prefix-checkpoints-row-2161.md):
// the engine's answer to `flintCheckpoints` and the change a user can make in Settings.
import { z } from "zod";

export const ORVLET_FLINT_CHECKPOINTS_MAX = 64;
export const ORVLET_FLINT_CHECKPOINTS_MAX_CAP_BYTES = 64 * 1024 ** 3;

export const orvletEngineFlintCheckpointsSchema = z
  .object({
    count: z.number().int().min(0),
    bytes: z.number().int().min(0),
    capBytes: z.number().int().min(0),
    maximumCheckpoints: z.number().int().min(1).max(ORVLET_FLINT_CHECKPOINTS_MAX),
    hits: z.number().int().min(0),
    misses: z.number().int().min(0),
    enabled: z.boolean().optional(),
    governedBytes: z.number().int().min(0).optional(),
  })
  .strict();
export type OrvletEngineFlintCheckpoints = z.infer<typeof orvletEngineFlintCheckpointsSchema>;

/** The caps Settings may change; absent fields stay as they are. */
export const orvletFlintCheckpointsUpdateSchema = z
  .object({
    enabled: z.boolean().optional(),
    maximumCheckpoints: z.number().int().min(1).max(ORVLET_FLINT_CHECKPOINTS_MAX).optional(),
    memoryCapBytes: z.number().int().min(0).max(ORVLET_FLINT_CHECKPOINTS_MAX_CAP_BYTES).optional(),
    clear: z.boolean().optional(),
  })
  .strict();
export type OrvletFlintCheckpointsUpdate = z.infer<typeof orvletFlintCheckpointsUpdateSchema>;
