/**
 * Continued pretraining on raw text with replay mixing (row 2801, specs/train-continued-pretraining-row2801.md).
 * The job's data directory holds raw text files; the worker packs them into fixed-length sequences, mixes in a
 * configurable share of replayed general text and reports held-out loss on both sets.
 */
import { z } from "zod";

/** Replay never exceeds half of the training blocks: beyond that the job is no longer about the new domain. */
export const MAX_REPLAY_SHARE = 0.5;

export const continuedPretrainingSchema = z
  .object({
    /** Fraction of the training sequences that are replayed general text (0 means domain text only). */
    replayShare: z.number().finite().min(0).max(MAX_REPLAY_SHARE).default(0.2),
    /** A UTF-8 text file or JSONL of {"text": ...} rows. Required when `replayShare` is above zero. */
    replayFile: z.string().min(1).max(4096).optional(),
    /** Fraction of the packed sequences held out of training, for each of the domain and replay sets. */
    heldOutShare: z.number().finite().min(0.05).max(0.5).default(0.1),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.replayShare > 0 && !value.replayFile) {
      context.addIssue({ code: "custom", path: ["replayFile"], message: "Choose a replay file or set the replay share to 0." });
    }
  });
export type ContinuedPretraining = z.infer<typeof continuedPretrainingSchema>;

const loss = z.number().finite().nullable();

/** What the worker reports on completion: held-out loss before and after, on both sets. */
export const continuedPretrainingReportSchema = z.object({
  blockLength: z.number().int().min(2),
  domainTrainBlocks: z.number().int().nonnegative(),
  replayTrainBlocks: z.number().int().nonnegative(),
  requestedReplayShare: z.number().min(0).max(MAX_REPLAY_SHARE),
  actualReplayShare: z.number().min(0).max(1),
  domainHeldOutBlocks: z.number().int().nonnegative(),
  replayHeldOutBlocks: z.number().int().nonnegative(),
  domainLossBefore: loss,
  domainLossAfter: loss,
  replayLossBefore: loss,
  replayLossAfter: loss,
  /** After minus before; positive replay change means general-text forgetting. */
  domainLossChange: loss,
  replayLossChange: loss,
});
export type ContinuedPretrainingReport = z.infer<typeof continuedPretrainingReportSchema>;
