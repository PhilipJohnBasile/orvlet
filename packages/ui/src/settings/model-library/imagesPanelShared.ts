/**
 * Pure helpers of Model library → Images (specs/orvlet-engine-images.md, "Images panel").
 */
import {
  ENGINE_IMAGE_MAX_SEED,
  ENGINE_IMAGE_MAX_STEPS,
  engineImageSizeProblem,
  type EngineImageGenerateResult,
  type EngineImageOptions,
  type EngineImageProgress,
} from "@orvlet/shared";
import { describeComputePrecision } from "./ImageComputePrecisionControl.js";

/** `auto` is the image model's native size. Every preset is a multiple of 64, so each family accepts it. */
export const IMAGE_SIZE_CHOICES = [
  { value: "auto", label: "Model's native size" },
  { value: "512x512", label: "512 × 512" },
  { value: "768x768", label: "768 × 768" },
  { value: "1024x1024", label: "1024 × 1024" },
  { value: "1024x768", label: "1024 × 768 (landscape)" },
  { value: "768x1024", label: "768 × 1024 (portrait)" },
  { value: "1344x768", label: "1344 × 768 (wide)" },
  { value: "768x1344", label: "768 × 1344 (tall)" },
] as const;

/**
 * The size choices the chosen model accepts (row 1501, v295): presets its family refuses (side
 * range, multiple, pixel count) are left out, and `auto` names the native size. Without reported
 * options (an older engine) every preset is offered and the engine still checks the request.
 */
export function imageSizeChoicesFor(options: EngineImageOptions | undefined): { value: string; label: string }[] {
  return IMAGE_SIZE_CHOICES.filter((choice) => choice.value === "auto" || !options || !engineImageSizeProblem(choice.value, options))
    .map((choice) => choice.value === "auto" && options
      ? { value: "auto", label: `Model's native size (${options.nativeWidth} × ${options.nativeHeight})` }
      : { value: choice.value, label: choice.label });
}

/** One sentence on what the chosen model accepts on this Mac. */
export function imageOptionsSummary(options: EngineImageOptions): string {
  const count = options.maxImages > 1 ? `1–${options.maxImages} images per request` : "one image per request";
  const edits = options.editing ? "Edit… (image-to-image and masked edits)" : "no edits";
  return `${options.familyName} on this Mac: sides ${options.minSide}–${options.maxSide} pixels in multiples of ${options.sizeMultiple}, ${count}, ${edits}, ${options.guidance ? "guidance" : "no guidance"}, up to ${options.maxSteps} steps.`;
}

export type ImageNumberField = { ok: true; value?: number } | { ok: false; message: string };

/** Steps: blank for the model's default, else 1 to the model's maximum (100 when unknown). */
export function parseSteps(text: string, maximum: number = ENGINE_IMAGE_MAX_STEPS): ImageNumberField {
  const trimmed = text.trim();
  if (!trimmed) return { ok: true };
  const value = Number(trimmed);
  if (!Number.isInteger(value) || value < 1 || value > maximum) {
    return { ok: false, message: `Steps must be a whole number from 1 to ${maximum}.` };
  }
  return { ok: true, value };
}

/** Seed: blank for a random one, else 0–4294967295. */
export function parseSeed(text: string): ImageNumberField {
  const trimmed = text.trim();
  if (!trimmed) return { ok: true };
  const value = Number(trimmed);
  if (!/^\d+$/u.test(trimmed) || !Number.isSafeInteger(value) || value > ENGINE_IMAGE_MAX_SEED) {
    return { ok: false, message: `The seed must be a whole number from 0 to ${ENGINE_IMAGE_MAX_SEED}.` };
  }
  return { ok: true, value };
}

/** "Loading FLUX.1-schnell…", "Step 3 of 4", "Image 2 of 3: step 3 of 4", "Decoding…". */
export function imageProgressLabel(progress: EngineImageProgress | undefined): string {
  if (!progress) return "Starting…";
  const prefix = progress.images > 1 ? `Image ${progress.image} of ${progress.images}: ` : "";
  switch (progress.phase) {
    case "loading":
      return `Loading ${progress.model ?? "the image model"} (first use)…`;
    case "encoding":
      return `${prefix}Reading the prompt…`;
    case "denoising":
      return `${prefix}Step ${progress.step} of ${progress.steps}`;
    case "decoding":
      return `${prefix}Decoding…`;
  }
}

/** 0–100 across all images; loading counts as 0. */
export function imageProgressPercent(progress: EngineImageProgress | undefined): number {
  if (!progress || progress.phase === "loading" || progress.steps === 0) return 0;
  const within = progress.phase === "decoding" ? 1 : progress.phase === "encoding" ? 0 : progress.step / progress.steps;
  return Math.round(((progress.image - 1 + within * 0.95) / progress.images) * 100);
}

export function formatImageDate(milliseconds: number): string {
  return new Date(milliseconds).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" });
}

/** Blank uses the selected family's guidance default. */
export function parseGuidance(text: string): ImageNumberField {
  if (!text.trim()) return { ok: true };
  const value = Number(text);
  return Number.isFinite(value) && value >= 0 && value <= 30
    ? { ok: true, value }
    : { ok: false, message: "Guidance must be a number from 0 to 30." };
}

export function parseControlScale(text: string): ImageNumberField {
  if (!text.trim()) return { ok: true };
  const value = Number(text);
  return Number.isFinite(value) && value >= 0 && value <= 2
    ? { ok: true, value }
    : { ok: false, message: "Control strength must be a number from 0 to 2." };
}

/** What each ControlNet condition expects from the chosen image. */
export const CONTROL_TYPE_CHOICES = [
  { value: "canny", label: "Canny edges", hint: "Any reference image; Orvlet extracts its edges." },
  { value: "lineart", label: "Line art", hint: "White lines on a black background." },
  { value: "depth", label: "Depth map", hint: "Grayscale depth map; near is white." },
  { value: "pose", label: "Pose skeleton", hint: "An OpenPose skeleton: coloured limbs on black." },
] as const;

/** The condition a library ControlNet was trained on, from its `image-control-<type>` capability. */
export function controlModelType(capabilities: readonly string[] | null | undefined): string | undefined {
  return capabilities?.find((capability) => capability.startsWith("image-control-"))?.slice("image-control-".length);
}

export function parseLoRAScale(text: string): ImageNumberField {
  const value = Number(text);
  return text.trim() && Number.isFinite(value) && value >= -4 && value <= 4
    ? { ok: true, value }
    : { ok: false, message: "Each image LoRA scale must be a number from -4 to 4." };
}

/** The sentence under Generate for a finished run (row 2691 adds references and HDR output). */
export function imageResultNote(result: Extract<EngineImageGenerateResult, { ok: true }>, referenceCount: number): string {
  const seconds = result.seconds.toFixed(1);
  const load = result.loadSeconds !== undefined ? `, model loaded in ${result.loadSeconds.toFixed(1)} s` : "";
  const used = result.images[0]?.control;
  const conditioned = used
    ? `, conditioned by ${used.model} (${used.type}${used.estimated ? ", estimated from the photo" : ""}, strength ${used.scale})`
    : "";
  const references = referenceCount
    ? `, conditioned on ${referenceCount} reference ${referenceCount === 1 ? "image" : "images"}`
    : "";
  const first = result.images[0];
  const hdr = first?.hdr ? `, converted to HDR (${first.hdr.peakNits} nits)` : "";
  const what = result.images.length > 1 ? `Generated ${result.images.length} images` : "Generated";
  const dimensions = first?.width && first.height ? ` at ${first.width} × ${first.height}` : "";
  const precision = first?.computePrecision ? `; ${describeComputePrecision(first.computePrecision)}` : "";
  return `${what}${dimensions} with ${result.model}${conditioned}${references}${hdr} in ${seconds} s${load}${precision}.`;
}
