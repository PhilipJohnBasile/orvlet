import { z } from "zod";
import { contractInteger } from "../schema-integer.js";
import { lazyToolJsonSchema } from "./json-schema.js";

// GenerateMedia (specs/media-creation-jobs.md): one media creation job on a local route of the
// owning Host (an image, speech or a short video clip), retained under .orvlet/media/<jobId>/.

export const GENERATE_MEDIA_TOOL_NAME = "GenerateMedia";

export const GenerateMediaInputSchema = z
  .object({
    prompt: z.string().trim().min(1).max(4000).describe("What to create. For audio, the exact text to speak."),
    modality: z.enum(["image", "audio", "music", "video", "model3d"]).describe("image, audio (speech), music (an instrumental or song), video (a short clip) or model3d (a 3D Gaussian splat of the object in reference_path)."),
    route_id: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .optional()
      .describe("A local media route id. Omit to use the one local route for the modality."),
    count: contractInteger().min(1).max(4).optional().describe("Images to create (1-4). Default 1."),
    duration_seconds: z.number().positive().max(600).optional().describe("Video length in seconds (within the route's limit). Default 2."),
    size: z
      .string()
      .regex(/^\d{2,4}x\d{2,4}$/u)
      .optional()
      .describe("WIDTHxHEIGHT for an image or video. Omit for the route's default."),
    seed: contractInteger().min(0).max(4_294_967_295).optional().describe("Seed, to reproduce a result."),
    steps: contractInteger().min(1).max(100).optional().describe("Denoising steps for an image. Omit for the model's default."),
    voice: z.string().trim().min(1).max(256).optional().describe("An engine voice id for audio. Omit for the Read aloud voice."),
    reference_path: z
      .string()
      .trim()
      .min(1)
      .max(4096)
      .regex(/\.(png|jpe?g)$/iu, "The reference must be a .png, .jpg or .jpeg file.")
      .optional()
      .describe("Optional workspace image: the first frame of a video, a control image for an image (with control_type), or the object photo a model3d job turns into 3D (required there). Uses Read permission."),
    control_type: z
      .enum(["canny", "lineart", "depth", "pose"])
      .optional()
      .describe("For an image with reference_path: the ControlNet condition the reference carries."),
  })
  .strict()
  .refine((input) => !input.control_type || (input.modality === "image" && Boolean(input.reference_path)), {
    path: ["control_type"],
    message: "control_type needs modality image and reference_path.",
  })
  .refine((input) => input.modality !== "image" || !input.reference_path || Boolean(input.control_type), {
    path: ["reference_path"],
    message: "An image reference needs control_type.",
  });

export type GenerateMediaInput = z.infer<typeof GenerateMediaInputSchema>;
export const GenerateMediaInputJsonSchema = lazyToolJsonSchema(GenerateMediaInputSchema);

export const GenerateMediaOutputSchema = z
  .object({
    status: z.enum(["success", "unavailable", "failed"]),
    jobId: z.string().optional(),
    routeId: z.string().optional(),
    model: z.string().optional(),
    artifacts: z
      .array(z.object({ path: z.string(), mime: z.string(), bytes: contractInteger().nonnegative(), sha256: z.string() }).strict())
      .optional(),
    error: z.string().optional(),
  })
  .strict();

export type GenerateMediaOutput = z.infer<typeof GenerateMediaOutputSchema>;
export const GenerateMediaOutputJsonSchema = lazyToolJsonSchema(GenerateMediaOutputSchema);
