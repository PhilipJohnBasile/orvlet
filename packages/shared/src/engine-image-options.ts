/**
 * What the chosen image model accepts, as the Orvlet Engine's catalog reports it, and the checks
 * around one image request (specs/orvlet-engine-images.md, "Options of the chosen model", "Output
 * check" and "Failures"). Pure: no I/O, nothing inferred from a model or family name.
 */
import { z } from "zod";
import { structuredCaptionSchema } from "./engine-image-structured-caption.js";

export const ENGINE_IMAGE_MAX_COUNT = 4;

/** The engine's image file names: the only files the Images panel may read or act on. */
export const ENGINE_IMAGE_ID_PATTERN = /^image-\d{8}-\d{6}-[0-9a-f]{8}\.png$/u;
export const engineImageIdSchema = z.string().regex(ENGINE_IMAGE_ID_PATTERN);

/** `imageOptions` of an image catalog entry; absent from engines that predate it. */
export const engineImageOptionsSchema = z
  .object({
    family: z.string().min(1).max(64),
    familyName: z.string().min(1).max(128),
    nativeWidth: z.number().int().positive().max(4096),
    nativeHeight: z.number().int().positive().max(4096),
    sizeMultiple: z.number().int().positive().max(1024),
    minSide: z.number().int().positive().max(4096),
    maxSide: z.number().int().positive().max(4096),
    maxPixels: z.number().int().positive(),
    maxImages: z.number().int().min(1).max(16),
    defaultSteps: z.number().int().positive(),
    maxSteps: z.number().int().positive(),
    guidance: z.boolean(),
    negativePrompt: z.boolean(),
    editing: z.boolean(),
    editingReason: z.string().max(1024).nullish(),
    control: z.boolean(),
    /**
     * The model draws a real alpha channel (row 2652). Absent unless the engine reports it: Orvlet
     * does not infer it from a model name, and an opaque model's output is never presented as transparent.
     */
    transparency: z.boolean().optional(),
    /** The model takes a JSON caption (row 2653); a description that does not parse is dropped, not the other options. */
    structuredCaption: structuredCaptionSchema.optional().catch(undefined),
  })
  .passthrough();
export type EngineImageOptions = z.infer<typeof engineImageOptionsSchema>;

/** The options of a catalog entry, or undefined when the engine reported none or they do not parse. */
export function readEngineImageOptions(entry: { imageOptions?: unknown } | null | undefined): EngineImageOptions | undefined {
  const parsed = engineImageOptionsSchema.safeParse(entry?.imageOptions);
  return parsed.success ? parsed.data : undefined;
}

/** Why `WIDTHxHEIGHT` is not a size this model makes, or undefined when it is. */
export function engineImageSizeProblem(size: string, options: EngineImageOptions): string | undefined {
  const match = /^(\d{1,5})x(\d{1,5})$/u.exec(size);
  if (!match) return "A size is WIDTHxHEIGHT.";
  const width = Number(match[1]);
  const height = Number(match[2]);
  if ([width, height].some((side) => side < options.minSide || side > options.maxSide)) {
    return `${options.familyName} makes sides from ${options.minSide} to ${options.maxSide} pixels.`;
  }
  if (width % options.sizeMultiple !== 0 || height % options.sizeMultiple !== 0) {
    return `${options.familyName} needs each side to be a multiple of ${options.sizeMultiple} pixels.`;
  }
  if (width * height > options.maxPixels) return `${options.familyName} makes at most ${options.maxPixels} pixels.`;
  return undefined;
}

/** The image counts a request may ask for: 1 to the model's maximum (1 when it reported none). */
export function engineImageCountChoices(options: EngineImageOptions | undefined): number[] {
  const maximum = Math.min(options?.maxImages ?? 1, ENGINE_IMAGE_MAX_COUNT);
  return Array.from({ length: Math.max(1, maximum) }, (_, index) => index + 1);
}

/** Width and height from a PNG's IHDR chunk, or undefined when the bytes are not a PNG. */
export function pngDimensions(bytes: Uint8Array): { width: number; height: number } | undefined {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length < 24 || !signature.every((value, index) => bytes[index] === value)) return undefined;
  // The first chunk must be IHDR: length 13, then "IHDR", then width and height (big-endian).
  if (String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!) !== "IHDR") return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  return width > 0 && height > 0 ? { width, height } : undefined;
}

/**
 * The size an answer must have: the requested size; for an edit without a size, the source's;
 * otherwise the model's native size (when known). Undefined when Orvlet cannot know it in advance.
 */
export function expectedEngineImageSize(input: {
  size?: string | undefined;
  source?: { width: number; height: number } | undefined;
  options?: EngineImageOptions | undefined;
}): { width: number; height: number } | undefined {
  const match = input.size ? /^(\d+)x(\d+)$/u.exec(input.size) : null;
  if (match) return { width: Number(match[1]), height: Number(match[2]) };
  if (input.source) return input.source;
  if (input.options) return { width: input.options.nativeWidth, height: input.options.nativeHeight };
  return undefined;
}

/** Why images do not match what was asked (count or each image's dimensions), or undefined. */
export function engineImageOutputProblem(input: {
  requestedCount: number;
  expected: { width: number; height: number } | undefined;
  reported: { width: number; height: number };
  actual: ReadonlyArray<{ width: number; height: number } | undefined>;
}): string | undefined {
  if (input.actual.length !== input.requestedCount) {
    return `The Orvlet Engine returned ${input.actual.length} of the ${input.requestedCount} images asked for.`;
  }
  const want = input.expected ?? input.reported;
  if (input.reported.width !== want.width || input.reported.height !== want.height) {
    return `The Orvlet Engine reported ${input.reported.width}×${input.reported.height}, not the ${want.width}×${want.height} asked for.`;
  }
  for (const [index, image] of input.actual.entries()) {
    if (!image) return `Image ${index + 1} is not a readable PNG.`;
    if (image.width !== want.width || image.height !== want.height) {
      return `Image ${index + 1} is ${image.width}×${image.height}, not the ${want.width}×${want.height} asked for.`;
    }
  }
  return undefined;
}

/**
 * The kind of an image failure, from the engine's status and code only. The local engine has no
 * account, plans or provider retirements, so none of its answers is ever labeled as one: a model
 * missing from this Mac is `not-on-this-mac`, and a 401/403 is the engine's own token and loopback
 * check (`engine-access`).
 */
export type EngineImageFailureKind =
  | "unsupported"
  | "invalid"
  | "not-chosen"
  | "not-on-this-mac"
  | "engine-access"
  | "busy"
  | "files-changed"
  | "output-mismatch"
  | "failed";

export const ENGINE_IMAGE_FAILURE_LABELS: Readonly<Record<EngineImageFailureKind, string>> = {
  unsupported: "Not supported by this image model",
  invalid: "Invalid request",
  "not-chosen": "No image model chosen",
  "not-on-this-mac": "Image model not on this Mac",
  "engine-access": "Orvlet Engine access check",
  busy: "Orvlet Engine busy or short of memory",
  "files-changed": "Model files changed",
  "output-mismatch": "Output does not match the request",
  failed: "Image generation failed",
};

export function classifyEngineImageFailure(input: { status?: number | undefined; code?: string | undefined; message: string }): EngineImageFailureKind {
  const { status, code, message } = input;
  if (code === "output_mismatch") return "output-mismatch";
  if (status === 404 || code === "model_not_found") return "not-on-this-mac";
  if (status === 401 || status === 403) return "engine-access";
  if (code === "unavailable_capability") return message.startsWith("No image model is chosen") ? "not-chosen" : "unsupported";
  if (code === "provider_changed") return "files-changed";
  if (status === 503 || code === "resource_pressure" || code === "busy_service") return "busy";
  if (status === 400 || status === 413 || code === "invalid_input") return "invalid";
  return "failed";
}

/** "Not supported by this image model: FLUX.2 Klein does not support …". */
export function describeEngineImageFailure(input: { status?: number | undefined; code?: string | undefined; message: string }): string {
  return `${ENGINE_IMAGE_FAILURE_LABELS[classifyEngineImageFailure(input)]}: ${input.message}`;
}
