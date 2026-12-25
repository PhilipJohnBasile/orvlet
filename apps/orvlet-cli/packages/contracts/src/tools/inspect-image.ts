// ============================================================
// InspectImage — iterative, source-bound image inspection (specs/iterative-image-inspection.md,
// parity row 1539). Crops, quarter-turn rotations and integer zooms of an image file, returned as
// real derived pixels with provenance back to the untouched original.
// ============================================================

import { z } from "zod";
import { contractInteger } from "../schema-integer.js";
import { lazyToolJsonSchema } from "./json-schema.js";

export const INSPECT_IMAGE_TOOL_NAME = "InspectImage";
/** Largest side and pixel count of a view sent to a model (stricter than the shared geometry limit). */
export const INSPECT_IMAGE_MAX_VIEW_SIDE = 2048;
export const INSPECT_IMAGE_MAX_VIEW_PIXELS = 4 * 1024 * 1024;
export const INSPECT_IMAGE_MAX_INPUT_BYTES = 20 * 1024 * 1024;
/** Per-turn budget of one session. */
export const INSPECT_IMAGE_MAX_PASSES_PER_TURN = 12;
export const INSPECT_IMAGE_MAX_PIXELS_PER_TURN = 48 * 1024 * 1024;

// A flat operation object keeps the schema simple for small local models; the handler checks that
// each op carries exactly the fields it needs.
export const InspectImageOperationSchema = z
  .object({
    op: z.enum(["crop", "rotate", "zoom"]).describe("crop, rotate (clockwise quarter turns) or zoom (nearest-neighbour)."),
    x: contractInteger().optional().describe("crop: left edge in pixels of the current view."),
    y: contractInteger().optional().describe("crop: top edge in pixels of the current view."),
    width: contractInteger().optional().describe("crop: width in pixels."),
    height: contractInteger().optional().describe("crop: height in pixels."),
    quarter_turns: contractInteger().optional().describe("rotate: 1, 2 or 3 clockwise quarter turns."),
    factor: contractInteger().optional().describe("zoom: integer factor from 2 to 8."),
  })
  .strict();

export type InspectImageOperation = z.infer<typeof InspectImageOperationSchema>;

/** The short text form small models use (the Compact profile offers only this form). */
export const INSPECT_IMAGE_TEXT_OPERATION = /^\s*(crop\s+\d+\s+\d+\s+\d+\s+\d+|rotate\s+\d+|zoom\s+\d+)\s*$/iu;
export const INSPECT_IMAGE_TEXT_SEQUENCE = /^\s*((crop\s+\d+\s+\d+\s+\d+\s+\d+|rotate\s+\d+|zoom\s+\d+)\s*([;,\n]\s*|$)){0,8}$/iu;
export const InspectImageTextOperationSchema = z
  .string()
  .regex(INSPECT_IMAGE_TEXT_OPERATION, "Use 'crop X Y W H', 'rotate N' or 'zoom F'.")
  .describe("'crop X Y W H', 'rotate N' (clockwise quarter turns) or 'zoom F'.");

export const InspectImageInputSchema = z
  .object({
    file_path: z.string().min(1).describe("Absolute path of the image file to inspect."),
    operations: z
      .union([
        z.array(z.union([InspectImageOperationSchema, InspectImageTextOperationSchema])).max(8),
        // One string of text operations separated by ";" (the Compact contract): no nested strings.
        z.string().max(400).regex(INSPECT_IMAGE_TEXT_SEQUENCE, "Use 'crop X Y W H; rotate N; zoom F'."),
      ])
      .optional()
      .describe("Steps applied in order, each in the coordinates of the view produced by the previous step. Omit to see the whole image with its size."),
    expected_source_sha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/u)
      .optional()
      .describe("source.sha256 of an earlier view of this file; the call is refused if the file changed since."),
  })
  .strict();

export type InspectImageInput = z.infer<typeof InspectImageInputSchema>;

export const InspectImageInputJsonSchema = lazyToolJsonSchema(InspectImageInputSchema);

const BoxSchema = z.strictObject({
  x: contractInteger(),
  y: contractInteger(),
  width: contractInteger(),
  height: contractInteger(),
});

const PointSchema = z.strictObject({ x: contractInteger(), y: contractInteger() });

export const InspectImageSourceSchema = z.strictObject({
  path: z.string(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  revision: z.string(),
  width: contractInteger().positive(),
  height: contractInteger().positive(),
});

export const InspectImageOutputSchema = z
  .object({
    status: z.enum(["success", "refused", "source_changed", "source_missing", "unsupported", "budget_exhausted"]),
    reason: z.string().optional(),
    source: InspectImageSourceSchema.optional(),
    view: z
      .strictObject({
        width: contractInteger().positive(),
        height: contractInteger().positive(),
        operations: z.array(InspectImageOperationSchema),
        viewKey: z.string().regex(/^[a-f0-9]{64}$/u),
        sourceBox: BoxSchema,
        corners: z.strictObject({ topLeft: PointSchema, topRight: PointSchema, bottomLeft: PointSchema, bottomRight: PointSchema }),
      })
      .optional(),
    budget: z.strictObject({
      passesUsed: contractInteger().nonnegative(),
      maxPasses: contractInteger().positive(),
      pixelsUsed: contractInteger().nonnegative(),
      maxPixels: contractInteger().positive(),
    }),
    image: z.strictObject({ mimeType: z.literal("image/png"), base64: z.string() }).optional(),
  })
  .strict();

export type InspectImageOutput = z.infer<typeof InspectImageOutputSchema>;

export const InspectImageOutputJsonSchema = lazyToolJsonSchema(InspectImageOutputSchema);
