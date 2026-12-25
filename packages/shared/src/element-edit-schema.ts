// The element edits the EditDocumentElements tool takes (specs/element-feedback.md, "Applying
// edits"). Runtime-validated; browser-safe, so tool contracts and the interface can use it.
import { z } from "zod";
import { ELEMENT_CELL_REFERENCE_PATTERN, ELEMENT_FEEDBACK_QUOTE_MAX_CHARS, ELEMENT_FEEDBACK_VALUE_MAX_CHARS } from "./element-feedback.js";
import { MARKUP_ELEMENT_ID_PATTERN } from "./element-feedback-markup.js";
import { ELEMENT_CELL_FINGERPRINT_PATTERN } from "./element-feedback-cell.js";

export const ELEMENT_EDIT_MAX_EDITS = 50;

const fraction = z.number().min(0).max(1);

export const elementEditSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("text"),
      /** The exact text to replace, as in the feedback item. */
      quote: z.string().min(1).max(ELEMENT_FEEDBACK_QUOTE_MAX_CHARS),
      /** Its offset in the (extracted) text: "Text at character N" is start N - 1. */
      start: z.number().int().min(0),
      /** Optional context from the anchor; when given, the quote is located like the comment is. */
      prefix: z.string().max(64).optional(),
      suffix: z.string().max(64).optional(),
      occurrences: z.number().int().min(1).max(1_000).optional(),
      new_text: z.string().max(ELEMENT_FEEDBACK_QUOTE_MAX_CHARS * 4),
    })
    .strict(),
  z
    .object({
      type: z.literal("cell"),
      sheet: z.string().min(1).max(256),
      cell: z.string().regex(ELEMENT_CELL_REFERENCE_PATTERN),
      /** The value the cell must hold now (refused when it differs). */
      value: z.string().max(ELEMENT_FEEDBACK_VALUE_MAX_CHARS).optional(),
      /** The comment's anchor (from the item's edit target): the cell must still resolve as current. */
      row_key: z.string().min(1).max(ELEMENT_FEEDBACK_VALUE_MAX_CHARS).optional(),
      column_key: z.string().min(1).max(ELEMENT_FEEDBACK_VALUE_MAX_CHARS).optional(),
      row_fingerprint: z.string().regex(ELEMENT_CELL_FINGERPRINT_PATTERN).optional(),
      column_fingerprint: z.string().regex(ELEMENT_CELL_FINGERPRINT_PATTERN).optional(),
      new_value: z.string().min(1).max(ELEMENT_FEEDBACK_VALUE_MAX_CHARS),
    })
    .strict(),
  z
    .object({
      type: z.literal("slideObject"),
      slide_id: z.string().regex(/^[0-9]{1,10}$/u),
      object_id: z.string().regex(/^[0-9]{1,10}$/u),
      text: z.string().max(ELEMENT_FEEDBACK_VALUE_MAX_CHARS).optional(),
      new_text: z.string().min(1).max(ELEMENT_FEEDBACK_VALUE_MAX_CHARS),
    })
    .strict(),
  z
    .object({
      type: z.literal("markupElement"),
      element_id: z.string().regex(MARKUP_ELEMENT_ID_PATTERN),
      text: z.string().max(ELEMENT_FEEDBACK_VALUE_MAX_CHARS).optional(),
      new_text: z.string().max(ELEMENT_FEEDBACK_VALUE_MAX_CHARS),
    })
    .strict(),
  z
    .object({
      type: z.literal("imageRegion"),
      x: fraction,
      y: fraction,
      w: fraction,
      h: fraction,
      fill: z.string().regex(/^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/u),
    })
    .strict()
    .refine((region) => region.w > 0 && region.h > 0 && region.x + region.w <= 1.000001 && region.y + region.h <= 1.000001, {
      message: "The region must have a size and stay inside the image.",
    }),
]);
export type ElementEdit = z.infer<typeof elementEditSchema>;

