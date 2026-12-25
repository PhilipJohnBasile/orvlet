import { z } from "zod";
import { shellFileObservationsSchema } from "./shell-file-observations.js";

// Bash The original file does not enter the protocol; only transmitting the front head with the real cutting/The documents retain the facts.
export const bashOutputDisplaySchema = z
  .object({
    kind: z.literal("bash_output"),
    fileObservations: shellFileObservationsSchema.optional(),
    output: z.string().max(150_000),
    truncated: z.boolean(),
    outputPath: z.string().min(1).max(32_768).optional(),
  })
  .strict();
