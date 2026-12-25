import { z } from "zod";
import { lazyToolJsonSchema } from "./json-schema.js";

export const AppControlStartReviewGuidesInputSchema = z
  .object({
    pull_requests: z
      .array(z.number().int().min(1).max(10_000_000))
      .min(1)
      .max(10)
      .describe("Numbers of the pull requests of this project to write review guides for (at most 10)."),
    instructions: z
      .string()
      .trim()
      .min(1)
      .max(4_000)
      .optional()
      .describe("Review-guide instructions that shape the guides, for example 'Focus on API compatibility.'"),
  })
  .strict();
export const AppControlStartReviewGuidesInputJsonSchema = lazyToolJsonSchema(AppControlStartReviewGuidesInputSchema);
