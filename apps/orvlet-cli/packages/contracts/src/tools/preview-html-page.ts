// ============================================================
// html_preview Tool - offscreen pre-publish verification for visual replies
// (specs/visual-replies.md, WS-1C)
// ============================================================

import {
  HTML_PAGE_MAX_CHARS,
  HTML_PREVIEW_TOOL_NAME,
  VISUAL_REPLY_MAX_HEIGHT,
  VISUAL_REPLY_PREVIEW_DEFAULT_WIDTH,
  VISUAL_REPLY_PREVIEW_MAX_CAPTURE_HEIGHT,
  VISUAL_REPLY_PREVIEW_MAX_WIDTH,
  VISUAL_REPLY_PREVIEW_MIN_WIDTH,
  visualReplyAppearanceSchema,
  visualReplyConsoleMessageSchema,
} from "@orvlet/shared/visual-replies";
import { z } from "zod";
import { contractInteger } from "../schema-integer.js";
import { lazyToolJsonSchema } from "./json-schema.js";

export {
  HTML_PREVIEW_TOOL_NAME,
  VISUAL_REPLY_PREVIEW_DEFAULT_WIDTH,
  VISUAL_REPLY_PREVIEW_MAX_CAPTURE_HEIGHT,
  VISUAL_REPLY_PREVIEW_MAX_WIDTH,
  VISUAL_REPLY_PREVIEW_MIN_WIDTH,
};

export const PreviewHtmlPageBaseInputSchema = z
  .object({
    html: z
      .string()
      .min(1)
      .max(HTML_PAGE_MAX_CHARS)
      .optional()
      .describe(
        "Self-contained inline HTML document to verify before publishing. Pass exactly one of html or path.",
      ),
    path: z
      .string()
      .min(1)
      .max(4096)
      .optional()
      .describe(
        "Absolute path to a local .html file to verify. Pass exactly one of html or path. Allowed only in full-access turns; supervised turns must pass inline html.",
      ),
    width: contractInteger()
      .min(VISUAL_REPLY_PREVIEW_MIN_WIDTH)
      .max(VISUAL_REPLY_PREVIEW_MAX_WIDTH)
      .optional()
      .describe(
        `Viewport width in CSS pixels (${VISUAL_REPLY_PREVIEW_MIN_WIDTH} to ${VISUAL_REPLY_PREVIEW_MAX_WIDTH}, default ${VISUAL_REPLY_PREVIEW_DEFAULT_WIDTH}). Use ~390 for mobile.`,
      ),
    appearance: visualReplyAppearanceSchema
      .optional()
      .describe('Theme appearance for preview: "dark" (default) or "light".'),
  })
  .strict();

export const PreviewHtmlPageInputSchema = PreviewHtmlPageBaseInputSchema.superRefine(
  (value, ctx) => {
    const hasHtml = value.html !== undefined;
    const hasPath = value.path !== undefined;
    if (hasHtml === hasPath) {
      ctx.addIssue({
        code: "custom",
        message: "Pass exactly one of html or path.",
        path: hasHtml ? ["path"] : ["html"],
      });
    }
  },
);
export type PreviewHtmlPageInput = z.infer<typeof PreviewHtmlPageInputSchema>;
export const PreviewHtmlPageInputJsonSchema = lazyToolJsonSchema(PreviewHtmlPageBaseInputSchema);

export const PreviewHtmlPageOutputSchema = z
  .object({
    status: z.literal("previewed"),
    width: contractInteger()
      .min(VISUAL_REPLY_PREVIEW_MIN_WIDTH)
      .max(VISUAL_REPLY_PREVIEW_MAX_WIDTH),
    appearance: visualReplyAppearanceSchema,
    contentHeight: contractInteger().min(0).max(VISUAL_REPLY_MAX_HEIGHT),
    capturedHeight: contractInteger().min(1).max(VISUAL_REPLY_PREVIEW_MAX_CAPTURE_HEIGHT),
    screenshotPngBase64: z.string().min(1),
    consoleMessages: z.array(visualReplyConsoleMessageSchema),
    missingImages: z.array(z.string()),
  })
  .strict();
export type PreviewHtmlPageOutput = z.infer<typeof PreviewHtmlPageOutputSchema>;
export const PreviewHtmlPageOutputJsonSchema = lazyToolJsonSchema(PreviewHtmlPageOutputSchema);
