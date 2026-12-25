// ============================================================
// publish_html_page / html_render Tool - a self-contained HTML page shown in the task
// (specs/visual-replies.md, row 3187, WS-1C)
// ============================================================

import {
  HTML_PAGE_IMAGES_MAX_TOTAL_BYTES,
  HTML_PAGE_IMAGE_MAX_BYTES,
  HTML_PAGE_MAX_CHARS,
  HTML_PAGE_MAX_TOTAL_BYTES,
  HTML_RENDER_TOOL_NAME,
  PUBLISH_HTML_PAGE_TOOL_NAME,
  VISUAL_REPLY_DEFAULT_HEIGHT,
  VISUAL_REPLY_LAYOUT_GUIDE,
  VISUAL_REPLY_MAX_HEIGHT,
  VISUAL_REPLY_MAX_TITLE_LENGTH,
  VISUAL_REPLY_MIN_HEIGHT,
  visualReplyPlacementSchema,
} from "@orvlet/shared/visual-replies";
import { z } from "zod";
import { contractInteger } from "../schema-integer.js";
import { lazyToolJsonSchema } from "./json-schema.js";

export {
  HTML_PAGE_IMAGES_MAX_TOTAL_BYTES,
  HTML_PAGE_IMAGE_MAX_BYTES,
  HTML_PAGE_MAX_CHARS,
  HTML_PAGE_MAX_TOTAL_BYTES,
  HTML_RENDER_TOOL_NAME,
  PUBLISH_HTML_PAGE_TOOL_NAME,
  VISUAL_REPLY_DEFAULT_HEIGHT,
  VISUAL_REPLY_LAYOUT_GUIDE,
  VISUAL_REPLY_MAX_HEIGHT,
  VISUAL_REPLY_MAX_TITLE_LENGTH,
  VISUAL_REPLY_MIN_HEIGHT,
};

export const PublishHtmlPageBaseInputSchema = z
  .object({
    title: z
      .string()
      .trim()
      .min(1)
      .max(VISUAL_REPLY_MAX_TITLE_LENGTH)
      .describe("Short title identifying the visual reply page."),
    html: z
      .string()
      .min(1)
      .max(HTML_PAGE_MAX_CHARS)
      .optional()
      .describe(
        "Self-contained inline HTML document (chart, diagram, table, mockup). Pass exactly one of html or path. No network is available to it; local project images are embedded when published.",
      ),
    path: z
      .string()
      .min(1)
      .max(4096)
      .optional()
      .describe(
        "Absolute path to a local .html file. Pass exactly one of html or path. Allowed only in full-access turns; supervised turns must pass inline html.",
      ),
    height: contractInteger()
      .min(VISUAL_REPLY_MIN_HEIGHT)
      .max(VISUAL_REPLY_MAX_HEIGHT)
      .optional()
      .describe(
        `Initial frame height in CSS pixels (${VISUAL_REPLY_MIN_HEIGHT} to ${VISUAL_REPLY_MAX_HEIGHT}). Use contentHeight from html_preview.`,
      ),
    placement: visualReplyPlacementSchema
      .optional()
      .describe(
        'Where to show the page: "inline" (default, above your final reply with pop-out to side pane) or "pane" (open in the artifact side pane).',
      ),
  })
  .strict();

export const PublishHtmlPageInputSchema = PublishHtmlPageBaseInputSchema.superRefine(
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
export type PublishHtmlPageInput = z.infer<typeof PublishHtmlPageInputSchema>;
export const PublishHtmlPageInputJsonSchema = lazyToolJsonSchema(PublishHtmlPageBaseInputSchema);

export const PublishHtmlPageOutputSchema = z
  .object({
    status: z.literal("published"),
    title: z.string(),
    /** The page with its local images embedded as data URIs; this is what the task stores and shows. */
    html: z.string(),
    bytes: contractInteger().nonnegative(),
    embeddedImages: contractInteger().nonnegative(),
    /** Image references that were not embedded, with the reason. */
    skippedImages: z.array(z.object({ src: z.string(), reason: z.string() })),
    /** Unique unresolved local image paths for agent diagnostics. */
    missingImages: z.array(z.string()).optional(),
    /** Clamped initial frame height in CSS pixels, typically from html_preview's contentHeight. */
    height: contractInteger().min(VISUAL_REPLY_MIN_HEIGHT).max(VISUAL_REPLY_MAX_HEIGHT).optional(),
    /** Inline above-reply (default) or side pane. */
    placement: visualReplyPlacementSchema.optional(),
  })
  .strict();
export type PublishHtmlPageOutput = z.infer<typeof PublishHtmlPageOutputSchema>;
export const PublishHtmlPageOutputJsonSchema = lazyToolJsonSchema(PublishHtmlPageOutputSchema);
