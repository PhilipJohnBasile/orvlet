import { z } from "zod";

const identity = z.string().min(1).max(200).refine((value) => value.trim() === value && !/\p{Cc}/u.test(value));

/** Content-free reference; only its owning session store may resolve the snapshot. */
export const pipelineScratchpadCheckpointSchema = z.object({
  version: z.literal(1),
  ownerSessionId: identity,
  snapshotId: identity.nullable(),
  revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
}).strict().refine((value) => value.snapshotId !== null || value.revision === 0);

export type PipelineScratchpadCheckpoint = z.infer<typeof pipelineScratchpadCheckpointSchema>;

export function parsePipelineScratchpadCheckpoint(value: unknown, ownerSessionId: string): PipelineScratchpadCheckpoint {
  const parsed = pipelineScratchpadCheckpointSchema.safeParse(value);
  if (!parsed.success || parsed.data.ownerSessionId !== ownerSessionId) {
    throw new Error("The scratchpad checkpoint is invalid or belongs to another pipeline.");
  }
  return parsed.data;
}

export function validatePipelineScratchpadBoundary(time: number): void {
  if (time === Number.NEGATIVE_INFINITY || time === Number.POSITIVE_INFINITY) return;
  if (!Number.isSafeInteger(time) || time < 0) throw new Error("The scratchpad checkpoint time is invalid.");
}
