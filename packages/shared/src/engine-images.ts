/**
 * Image generation with the Orvlet Engine (specs/orvlet-engine-images.md): the limits the engine
 * enforces, the Images panel's platform operations (renderer ↔ Main) and the GenerateImage agent
 * tool's Host request (agent ↔ Host). The engine's token never appears in any of these shapes.
 */
import { z } from "zod";
import { orvletWorkspaceRefSchema } from "./orvlet-protocol-legacy-types.js";
import { ENGINE_IMAGE_MAX_COUNT, type EngineImageFailureKind } from "./engine-image-options.js";

export const ENGINE_IMAGE_MAX_PROMPT_CHARS = 4000;
export const ENGINE_IMAGE_MIN_SIDE = 256;
export const ENGINE_IMAGE_MAX_SIDE = 2048;
export const ENGINE_IMAGE_MAX_STEPS = 100;
export const ENGINE_IMAGE_MAX_SEED = 4_294_967_295;
/** A generated PNG, at most (base64 in a Host answer). */
export const ENGINE_IMAGE_MAX_PNG_BYTES = 24 * 1024 * 1024;

/** `WIDTHxHEIGHT`, each side 256–2048 and a multiple of 8 (families narrow the multiple). */
export const engineImageSizeSchema = z
  .string()
  .regex(/^\d{3,4}x\d{3,4}$/u)
  .refine((value) => {
    const [width, height] = value.split("x").map(Number);
    return [width, height].every(
      (side) => side !== undefined && side >= ENGINE_IMAGE_MIN_SIDE && side <= ENGINE_IMAGE_MAX_SIDE && side % 8 === 0,
    );
  }, "Each side must be 256–2048 pixels and a multiple of 8.");

/** The engine's image file names: the only files the Images panel may read or act on. */
export const ENGINE_IMAGE_ID_PATTERN = /^image-\d{8}-\d{6}-[0-9a-f]{8}\.png$/u;
export const engineImageIdSchema = z.string().regex(ENGINE_IMAGE_ID_PATTERN);

export const engineImageSettingsSchema = z
  .object({
    prompt: z.string().trim().min(1).max(ENGINE_IMAGE_MAX_PROMPT_CHARS),
    size: engineImageSizeSchema.optional(),
    steps: z.number().int().min(1).max(ENGINE_IMAGE_MAX_STEPS).optional(),
    seed: z.number().int().min(0).max(ENGINE_IMAGE_MAX_SEED).optional(),
  })
  .strict();
export type EngineImageSettings = z.infer<typeof engineImageSettingsSchema>;

// ── ControlNet conditioning (specs/orvlet-engine-controlnet-row1282-v153.md) ──

export const ENGINE_IMAGE_CONTROL_TYPES = ["canny", "lineart", "depth", "pose"] as const;
export const engineImageControlTypeSchema = z.enum(ENGINE_IMAGE_CONTROL_TYPES);
export type EngineImageControlType = z.infer<typeof engineImageControlTypeSchema>;
export const engineImageControlScaleSchema = z.number().finite().min(0).max(2);
/** A local ControlNet catalog id; absent means the engine's single compatible model for the type. */
export const engineImageControlModelSchema = z.string().trim().min(1).max(2048);
/** What conditioned a generation, as the engine reports it. */
export const engineImageControlUsedSchema = z
  .object({
    model: engineImageControlModelSchema,
    type: engineImageControlTypeSchema,
    scale: engineImageControlScaleSchema,
    /** The map was estimated locally from a photo rather than supplied by the user. */
    estimated: z.boolean().optional(),
  })
  .strict();
export type EngineImageControlUsed = z.infer<typeof engineImageControlUsedSchema>;

// ── Opt-in float16 attention and feed-forward compute (specs/image-fp16-compute-row2631.md) ──

export const ENGINE_IMAGE_COMPUTE_PRECISIONS = ["default", "float16_attention_ffn"] as const;
export const engineImageComputePrecisionSchema = z.enum(ENGINE_IMAGE_COMPUTE_PRECISIONS);
export type EngineImageComputePrecision = z.infer<typeof engineImageComputePrecisionSchema>;
/** Run metadata the engine reports for a float16 run: precision, speed and the pixel difference to the default precision. */
export const engineImageComputePrecisionUsedSchema = z
  .object({
    mode: z.literal("float16_attention_ffn"),
    base_dtype: z.string().max(32),
    compute_dtype: z.literal("float16"),
    layers: z.number().int().nonnegative(),
    layers_changed: z.number().int().nonnegative(),
    changes_numerics: z.boolean(),
    seconds: z.number().finite().nonnegative(),
    reference: z
      .object({
        seconds: z.number().finite().nonnegative(),
        speedup: z.number().finite().nonnegative(),
        /** null when the two images are identical. */
        psnr_db: z.number().finite().nullable(),
        max_abs: z.number().int().min(0).max(255),
        mean_abs: z.number().finite().nonnegative(),
        identical: z.boolean(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type EngineImageComputePrecisionUsed = z.infer<typeof engineImageComputePrecisionUsedSchema>;

// ── Images panel (renderer ↔ Main) ──

export const engineImageGuidanceSchema = z.number().finite().min(0).max(30);
export const engineImageLoRAsSchema = z.array(z.object({
  path: z.string().refine((path) => path.startsWith("/") && !path.includes("\0")
    && new TextEncoder().encode(path).length <= 4096 && /\.safetensors$/iu.test(path),
    "Choose an absolute local .safetensors path of at most 4096 bytes."),
  scale: z.number().finite().min(-4).max(4),
}).strict()).max(4).refine((loras) => new Set(loras.map((lora) => lora.path)).size === loras.length,
  "Choose each image LoRA once.");

const engineImageBase64PngSchema = z.string().min(1).max(Math.ceil((ENGINE_IMAGE_MAX_PNG_BYTES * 4) / 3) + 4);

/**
 * A panel control condition. The PNG stays in Main: `imageId` names bytes Main read after the user
 * chose the file in the platform picker, so the renderer never supplies a path or image bytes.
 */
export const engineImageControlSelectionSchema = z
  .object({
    imageId: z.string().uuid(),
    type: engineImageControlTypeSchema,
    model: engineImageControlModelSchema.optional(),
    scale: engineImageControlScaleSchema.optional(),
    /** The chosen file is an ordinary photo: the local depth hint estimates the map (depth only). */
    estimate: z.boolean().optional(),
  })
  .strict();
export type EngineImageControlSelection = z.infer<typeof engineImageControlSelectionSchema>;

/**
 * Lineage of a canvas edit (specs/orvlet-engine-image-editing.md, "Image workspace"): the gallery
 * image the source came from and what shaped the edit. Main records it with the result; none of it
 * reaches the engine.
 */
export const engineImageEditContextSchema = z
  .object({
    parentImageId: engineImageIdSchema,
    designId: z.string().uuid().optional(),
    regionNote: z.string().trim().max(1000).optional(),
    referenceIds: z.array(engineImageIdSchema).max(4).optional(),
    sketch: z.boolean().optional(),
  })
  .strict();
export type EngineImageEditContext = z.infer<typeof engineImageEditContextSchema>;

/**
 * Reference images for conditioning (row 2691, specs/hdr-image-conversion.md): Main keeps the bytes
 * like a control image, and the engine blends each reference's VAE latent into the starting latent.
 * Offered only for a model whose `editing` is true (the families whose VAE can encode).
 */
export const engineImageReferenceSelectionSchema = z
  .object({
    /** A file chosen in the platform picker (UUID), or one of the engine's gallery images (its file name). */
    imageId: z.union([z.string().uuid(), z.string().regex(ENGINE_IMAGE_ID_PATTERN)]),
    /** How much of the starting latent this reference contributes, 0–2 (default 1). */
    weight: z.number().finite().min(0).max(2).optional(),
  })
  .strict();
export type EngineImageReferenceSelection = z.infer<typeof engineImageReferenceSelectionSchema>;

/** At most four references, each chosen once. */
export const engineImageReferencesSchema = z
  .array(engineImageReferenceSelectionSchema)
  .max(4)
  .refine((references) => new Set(references.map((reference) => reference.imageId)).size === references.length,
    "Choose each reference image once.");

export type EngineImageReferencePickResult =
  | { ok: true; references: Array<{ imageId: string; name: string; width: number; height: number; dataUrl: string }> }
  | { ok: false; message: string; cancelled?: boolean };

/**
 * HDR output (row 2691): after the engine writes its 8-bit PNG, Main converts it to a 16-bit
 * BT.2020/PQ PNG with a cICP chunk (packages/shared/src/hdr-convert.ts) and records the peak.
 */
export const engineImageHdrSchema = z.object({ peakNits: z.number().int().min(203).max(4000) }).strict();
export type EngineImageHdr = z.infer<typeof engineImageHdrSchema>;

export const engineImageGenerateRequestSchema = engineImageSettingsSchema
  .extend({
    requestId: z.string().uuid(),
    /** Images to make (`n`), 1–4; the panel offers only the chosen model's counts. */
    count: z.number().int().min(1).max(ENGINE_IMAGE_MAX_COUNT).optional(),
    guidanceScale: engineImageGuidanceSchema.optional(),
    loras: engineImageLoRAsSchema.optional(),
    /** Base64 PNG composed by the Images panel canvas (specs/orvlet-engine-image-editing.md). */
    sourcePng: engineImageBase64PngSchema.optional(),
    /** Base64 PNG mask of the same size: white changes, black is kept. Requires `sourcePng`. */
    maskPng: engineImageBase64PngSchema.optional(),
    /** Edit strength in (0, 1]; requires `sourcePng`. */
    strength: z.number().gt(0).max(1).optional(),
    control: engineImageControlSelectionSchema.optional(),
    /** Reference images for conditioning (row 2691); cannot be combined with a source, mask or control. */
    references: engineImageReferencesSchema.optional(),
    /** Convert the generated PNG to HDR (row 2691); the choice is recorded with the image. */
    hdr: engineImageHdrSchema.optional(),
    /** Opt-in float16 attention and feed-forward compute; absent means the model's own precision. */
    computePrecision: engineImageComputePrecisionSchema.optional(),
    /** With float16 compute: also generate the first image at the default precision and report speed and pixel difference. */
    comparePrecision: z.boolean().optional(),
    /** Lineage to record with a canvas edit; requires `sourcePng`. */
    edit: engineImageEditContextSchema.optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.maskPng && !value.sourcePng) {
      context.addIssue({ code: "custom", path: ["maskPng"], message: "maskPng requires sourcePng." });
    }
    if (value.strength !== undefined && !value.sourcePng) {
      context.addIssue({ code: "custom", path: ["strength"], message: "strength requires sourcePng." });
    }
    if (value.control?.estimate && value.control.type !== "depth") {
      context.addIssue({ code: "custom", path: ["control", "estimate"], message: "estimate requires the depth condition." });
    }
    if (value.control && value.sourcePng) {
      context.addIssue({ code: "custom", path: ["control"], message: "A control image cannot be combined with an edit." });
    }
    if (value.comparePrecision && value.computePrecision !== "float16_attention_ffn") {
      context.addIssue({ code: "custom", path: ["comparePrecision"], message: "comparePrecision requires float16 compute." });
    }
    if (value.edit && !value.sourcePng) {
      context.addIssue({ code: "custom", path: ["edit"], message: "edit requires sourcePng." });
    }
    if (value.references?.length) {
      if (value.sourcePng || value.maskPng) {
        context.addIssue({ code: "custom", path: ["references"], message: "references cannot be combined with a source image." });
      }
      if (value.control) {
        context.addIssue({ code: "custom", path: ["references"], message: "references cannot be combined with a control image." });
      }
    }
  });
export type EngineImageGenerateRequest = z.infer<typeof engineImageGenerateRequestSchema>;

export const engineImageEntrySchema = z
  .object({
    id: engineImageIdSchema,
    createdAt: z.number(),
    bytes: z.number().int().nonnegative(),
    /** Known for images generated in this Main's lifetime. */
    seed: z.number().int().nonnegative().optional(),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    steps: z.number().int().positive().optional(),
    model: z.string().max(2048).optional(),
    prompt: z.string().max(ENGINE_IMAGE_MAX_PROMPT_CHARS).optional(),
    control: engineImageControlUsedSchema.optional(),
    computePrecision: engineImageComputePrecisionUsedSchema.optional(),
    /** The reference images the request conditioned on (row 2691), in request order. */
    references: z
      .array(z.object({ name: z.string().max(255), width: z.number().int().positive(), height: z.number().int().positive(), weight: z.number().finite() }).strict())
      .max(4)
      .optional(),
    /** The HDR conversion applied to the saved file (row 2691). */
    hdr: z.object({ peakNits: z.number().int().min(203).max(4000) }).strict().optional(),
  })
  .strict();
export type EngineImageEntry = z.infer<typeof engineImageEntrySchema>;

/** Where a conditioned request's ordered assets and manifest were retained (specs/media-conditioning-row1572.md). */
export const engineImageConditioningRecordSchema = z
  .object({ profileId: z.string().min(1).max(512), manifestPath: z.string().min(1).max(4096) })
  .strict();
export type EngineImageConditioningRecord = z.infer<typeof engineImageConditioningRecordSchema>;

export type EngineImageGenerateResult =
  | { ok: true; images: EngineImageEntry[]; model: string; seconds: number; loadSeconds?: number; conditioning?: EngineImageConditioningRecord }
  | {
      ok: false;
      message: string;
      cancelled?: boolean;
      /** What kind of failure it is (engine-image-options.ts); absent for local checks. */
      kind?: EngineImageFailureKind;
    };

export const engineImageProgressSchema = z
  .object({
    requestId: z.string().uuid(),
    phase: z.enum(["loading", "encoding", "denoising", "decoding"]),
    step: z.number().int().nonnegative(),
    steps: z.number().int().nonnegative(),
    image: z.number().int().positive(),
    images: z.number().int().positive(),
    model: z.string().max(2048).optional(),
  })
  .strict();
export type EngineImageProgress = z.infer<typeof engineImageProgressSchema>;

export type EngineImageListResult = { ok: true; images: EngineImageEntry[] } | { ok: false; message: string };
export type EngineImageReadResult = { ok: true; dataUrl: string } | { ok: false; message: string };
/**
 * Content Credentials outcome of a Save… or Copy (specs/media-content-credentials.md): Save… compares
 * the original with the written copy; Copy says when the clipboard drops the original's credentials.
 */
export interface EngineImageCredentialsNote {
  outcome: "preserved" | "stripped" | "changed" | "added" | "none";
  detail: string;
}
export type EngineImageActionResult =
  | { ok: true; path?: string; credentials?: EngineImageCredentialsNote }
  | { ok: false; message: string; cancelled?: boolean };
/** A control image chosen in the platform picker: Main keeps the bytes; the renderer gets a preview. */
export type EngineImageControlPickResult =
  | { ok: true; imageId: string; name: string; width: number; height: number; dataUrl: string }
  | { ok: false; message: string; cancelled?: boolean };

// ── GenerateImage agent tool (agent ↔ owning Host) ──

export const orvletGenerateImageRequestParamsSchema = engineImageSettingsSchema
  .extend({
    requestId: z.string().trim().min(1).max(256),
    sessionId: z.string().trim().min(1).max(256),
    /** Must equal the runtime's own workspace; the Host refuses any other. */
    workspace: orvletWorkspaceRefSchema,
    /** Base64 PNG from a path already admitted by the Read permission flow. */
    sourcePng: z.string().min(1).max(Math.ceil((ENGINE_IMAGE_MAX_PNG_BYTES * 4) / 3) + 4).optional(),
    /** Base64 PNG mask, independently admitted as a Read path. */
    maskPng: z.string().min(1).max(Math.ceil((ENGINE_IMAGE_MAX_PNG_BYTES * 4) / 3) + 4).optional(),
    /** Edit strength in (0, 1]; applies only when a source image is supplied. */
    strength: z.number().gt(0).max(1).optional(),
    /** Base64 PNG ControlNet condition, from a path already admitted by the Read permission flow. */
    controlPng: z.string().min(1).max(Math.ceil((ENGINE_IMAGE_MAX_PNG_BYTES * 4) / 3) + 4).optional(),
    controlType: engineImageControlTypeSchema.optional(),
    controlModel: engineImageControlModelSchema.optional(),
    controlScale: engineImageControlScaleSchema.optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (Boolean(value.controlPng) !== Boolean(value.controlType)) {
      context.addIssue({ code: "custom", path: ["controlType"], message: "controlPng and controlType go together." });
    }
    if ((value.controlModel !== undefined || value.controlScale !== undefined) && !value.controlPng) {
      context.addIssue({ code: "custom", path: ["controlPng"], message: "controlModel and controlScale require controlPng." });
    }
    if (value.controlPng && value.sourcePng) {
      context.addIssue({ code: "custom", path: ["controlPng"], message: "A control image cannot be combined with a source image edit." });
    }
    if (value.maskPng && !value.sourcePng) {
      context.addIssue({ code: "custom", path: ["maskPng"], message: "maskPng requires sourcePng." });
    }
    if (value.strength !== undefined && !value.sourcePng) {
      context.addIssue({ code: "custom", path: ["strength"], message: "strength requires sourcePng." });
    }
  });
export type OrvletGenerateImageRequestParams = z.infer<typeof orvletGenerateImageRequestParamsSchema>;

export const orvletGenerateImageResponseSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      /** The PNG, base64. */
      png: z.string().min(1).max(Math.ceil((ENGINE_IMAGE_MAX_PNG_BYTES * 4) / 3) + 4),
      width: z.number().int().positive(),
      height: z.number().int().positive(),
      seed: z.number().int().nonnegative(),
      steps: z.number().int().positive(),
      model: z.string().min(1).max(2048),
      seconds: z.number().nonnegative(),
      control: engineImageControlUsedSchema.optional(),
      /** The validated conditioning request and its retained assets (specs/media-conditioning-row1572.md). */
      conditioning: engineImageConditioningRecordSchema.optional(),
    })
    .strict(),
  z.object({ ok: z.literal(false), errorMessage: z.string().max(8192) }).strict(),
]);

// Image option and output checks share this public subpath while keeping its request schemas separate.
export {
  ENGINE_IMAGE_FAILURE_LABELS,
  ENGINE_IMAGE_MAX_COUNT,
  classifyEngineImageFailure,
  describeEngineImageFailure,
  engineImageCountChoices,
  engineImageOptionsSchema,
  engineImageOutputProblem,
  engineImageSizeProblem,
  expectedEngineImageSize,
  pngDimensions,
  readEngineImageOptions,
  type EngineImageFailureKind,
  type EngineImageOptions,
} from "./engine-image-options.js";
export type OrvletGenerateImageResponse = z.infer<typeof orvletGenerateImageResponseSchema>;

/** The session preference that offers GenerateImage (specs/orvlet-engine-images.md). */
export const imageGenerationRuntimePreferenceSchema = z
  .object({
    enabled: z.boolean(),
    model: z.string().min(1).max(2048).optional(),
  })
  .strict();
export type ImageGenerationRuntimePreference = z.infer<typeof imageGenerationRuntimePreferenceSchema>;

/** Whether bytes are a PNG file (its 8-byte signature). */
export function isPngBytes(bytes: Uint8Array): boolean {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  return bytes.length > 8 && signature.every((value, index) => bytes[index] === value);
}
