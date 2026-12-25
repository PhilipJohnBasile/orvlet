import { z } from "zod";
import { toToolJsonSchema } from "./json-schema.js";

// PreviewMockup (specs/mockup-preview.md): shows self-contained HTML mockups of a proposed UI change in the
// chat, before and after side by side, from files in a git-ignored scratch folder.

export { MOCKUP_MAX_BYTES, MOCKUP_SCRATCH_DIR, PREVIEW_MOCKUP_TOOL_NAME } from "@orvlet/shared/mockup-preview";

const pathSchema = z.string().trim().min(1).max(1_024);

export const PreviewMockupInputSchema = z
  .object({
    title: z.string().trim().min(1).max(120).optional().describe("Short name of the proposed change."),
    before: pathSchema
      .optional()
      .describe("The current design as a self-contained HTML file under .orvlet/mockups/. Omit when there is no existing screen."),
    after: pathSchema.describe("The proposed design as a self-contained HTML file under .orvlet/mockups/."),
  })
  .strict();
export type PreviewMockupInput = z.infer<typeof PreviewMockupInputSchema>;
export const PreviewMockupInputJsonSchema = toToolJsonSchema(PreviewMockupInputSchema);

export const PreviewMockupOutputSchema = z
  .object({
    status: z.enum(["success", "failed"]),
    error: z.string().optional(),
    title: z.string().optional(),
    before: z.string().optional(),
    after: z.string().optional(),
    beforeBytes: z.number().int().nonnegative().optional(),
    afterBytes: z.number().int().nonnegative().optional(),
  })
  .strict();
export type PreviewMockupOutput = z.infer<typeof PreviewMockupOutputSchema>;
export const PreviewMockupOutputJsonSchema = toToolJsonSchema(PreviewMockupOutputSchema);
