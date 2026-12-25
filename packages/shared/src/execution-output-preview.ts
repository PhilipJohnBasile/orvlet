import { z } from "zod";

const OUTPUT_PREVIEW_MAX_CHARACTERS = 4096;
/** Both sides share a limited amount of Bash output content; it does not include replayable transmission recovery. */
export const executionOutputPreviewSchema = z
  .object({
    text: z.string().max(OUTPUT_PREVIEW_MAX_CHARACTERS),
    fullText: z.string().max(OUTPUT_PREVIEW_MAX_CHARACTERS),
    totalLines: z.number().int().nonnegative(),
    totalBytes: z.number().int().nonnegative(),
    linesEstimated: z.boolean(),
  })
  .strict();
export type ExecutionOutputPreview = z.infer<typeof executionOutputPreviewSchema>;
