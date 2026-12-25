import { z } from "zod";
import { contractInteger } from "../schema-integer.js";
import { lazyToolJsonSchema } from "./json-schema.js";

// GenerateImage (specs/orvlet-engine-images.md): generates or edits an image with the Orvlet Engine
// on this Mac and saves a new PNG in the workspace.

export const GENERATE_IMAGE_TOOL_NAME = "GenerateImage";

export const GenerateImageInputSchema = z
  .object({
    prompt: z
      .string()
      .trim()
      .min(1)
      .max(4000)
      .describe("What the image shows: subject, setting, style, lighting, composition."),
    path: z
      .string()
      .trim()
      .min(1)
      .max(4096)
      .regex(/\.png$/iu, "The path must end in .png.")
      .describe("Where to save the PNG, relative to the working folder or absolute inside the workspace. Must not exist yet."),
    source_path: z
      .string()
      .trim()
      .min(1)
      .max(4096)
      .regex(/\.png$/iu, "The source path must end in .png.")
      .optional()
      .describe("Optional PNG source image to edit. It is read but never changed and uses Read permission."),
    source_artifact: z
      .string()
      .trim()
      .min(1)
      .max(4096)
      .regex(/^orvlet-artifact:\/\//u, "The source artifact must be an orvlet-artifact:// address.")
      .optional()
      .describe("Optional PNG image already in this conversation (a pasted or attached image), named by the artifact address shown beside it. Use it instead of source_path. It is read but never changed."),
    background: z
      .enum(["opaque", "transparent"])
      .optional()
      .describe("`transparent` saves the subject on a transparent background (PNG with alpha): the image is made on a plain background that is then removed. Default opaque."),
    mask_path: z
      .string()
      .trim()
      .min(1)
      .max(4096)
      .regex(/\.png$/iu, "The mask path must end in .png.")
      .optional()
      .describe("Optional PNG mask; white areas are edited and black areas preserved. It uses Read permission and requires source_path."),
    size: z
      .string()
      .regex(/^\d{3,4}x\d{3,4}$/u)
      .optional()
      .describe("WIDTHxHEIGHT, each side 256–2048 (multiples of 16 for FLUX). Omit for the model's native size."),
    steps: contractInteger().min(1).max(100).optional().describe("Denoising steps. Omit for the model's default."),
    seed: contractInteger().min(0).max(4_294_967_295).optional().describe("Seed, to reproduce an image."),
    strength: z.number().gt(0).max(1).optional().describe("How much to change a source image, from just above 0 to 1. Default 0.75."),
    control_path: z
      .string()
      .trim()
      .min(1)
      .max(4096)
      .regex(/\.png$/iu, "The control path must end in .png.")
      .optional()
      .describe("Optional PNG that conditions the image structure with a local ControlNet: a reference photo for canny (edges are extracted), white-on-black line art for lineart, a depth map (near is white) for depth, or an OpenPose skeleton (coloured limbs on black) for pose. It uses Read permission."),
    control_type: z.enum(["canny", "lineart", "depth", "pose"]).optional().describe("The condition in control_path. Required with control_path."),
    control_model: z
      .string()
      .trim()
      .min(1)
      .max(2048)
      .optional()
      .describe("Optional local ControlNet model id. Omit to use the one local ControlNet for control_type that fits the image model."),
    control_scale: z.number().min(0).max(2).optional().describe("How strongly the control image steers the result, 0 to 2. Default 1."),
  })
  .strict()
  .refine((input) => Boolean(input.control_path) === Boolean(input.control_type), {
    path: ["control_type"],
    message: "control_path and control_type go together.",
  })
  .refine((input) => (input.control_model === undefined && input.control_scale === undefined) || Boolean(input.control_path), {
    path: ["control_path"],
    message: "control_model and control_scale require control_path.",
  })
  .refine((input) => !input.control_path || (!input.source_path && !input.source_artifact), {
    path: ["control_path"],
    message: "control_path cannot be combined with source_path.",
  })
  .refine((input) => !(input.source_path && input.source_artifact), {
    path: ["source_artifact"],
    message: "Use source_path or source_artifact, not both.",
  })
  .refine((input) => !input.mask_path || Boolean(input.source_path || input.source_artifact), {
    path: ["mask_path"],
    message: "mask_path requires source_path.",
  })
  .refine((input) => input.strength === undefined || Boolean(input.source_path || input.source_artifact), {
    path: ["strength"],
    message: "strength requires source_path.",
  });

export type GenerateImageInput = z.infer<typeof GenerateImageInputSchema>;

export const GenerateImageInputJsonSchema = lazyToolJsonSchema(GenerateImageInputSchema);

export const GenerateImageOutputSchema = z
  .object({
    status: z.enum(["success", "unavailable", "failed"]),
    filePath: z.string(),
    /** Absolute path of the written file (for the transcript preview). */
    absolutePath: z.string().optional(),
    width: contractInteger().positive().optional(),
    height: contractInteger().positive().optional(),
    seed: contractInteger().nonnegative().optional(),
    steps: contractInteger().positive().optional(),
    model: z.string().optional(),
    seconds: z.number().nonnegative().optional(),
    bytes: contractInteger().nonnegative().optional(),
    /** Present when the saved PNG has a transparent background. */
    background: z.literal("transparent").optional(),
    control: z
      .object({ model: z.string(), type: z.enum(["canny", "lineart", "depth", "pose"]), scale: z.number() })
      .strict()
      .optional(),
    /** The Host's retained conditioning manifest: the validated request with its ordered assets. */
    conditioningManifest: z.string().optional(),
    error: z.string().optional(),
  })
  .strict();

export type GenerateImageOutput = z.infer<typeof GenerateImageOutputSchema>;

export const GenerateImageOutputJsonSchema = lazyToolJsonSchema(GenerateImageOutputSchema);
