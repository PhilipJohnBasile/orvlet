// Stored choice of a custom app background image (row 2433, specs/background-image-opacity.md). The image stays a local file
// referenced by path; the requested opacity is what the user chose, and `resolveBackgroundOpacity` applies the contrast clamp.
import type { Rgba } from "./color-themes.js";
import { clampBackgroundOpacity } from "./background-image-contrast.js";

export interface BackgroundImagePreference {
  /** Absolute local path of a .png, .jpg, .jpeg, .webp or .gif file. */
  path: string;
  /** Requested opacity, 0.05 to 1. */
  opacity: number;
}

export const BACKGROUND_IMAGE_PATH_MAX_CHARS = 4_096;
export const BACKGROUND_IMAGE_MIN_OPACITY = 0.05;
export const BACKGROUND_IMAGE_DEFAULT_OPACITY = 0.25;

/** The stored choice, or undefined when absent or invalid in any way. */
export function normalizeBackgroundImage(value: unknown): BackgroundImagePreference | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const { path, opacity } = value as Record<string, unknown>;
  if (typeof path !== "string" || !path.startsWith("/") || path.length > BACKGROUND_IMAGE_PATH_MAX_CHARS || !/\.(png|jpe?g|webp|gif)$/iu.test(path) || path.includes("\0")) return undefined;
  const requested = typeof opacity === "number" && Number.isFinite(opacity) ? opacity : BACKGROUND_IMAGE_DEFAULT_OPACITY;
  return { path, opacity: Math.min(1, Math.max(BACKGROUND_IMAGE_MIN_OPACITY, requested)) };
}

export interface BackgroundImageLuminance {
  imageDarkest: Rgba;
  imageBrightest: Rgba;
}

/** The opacity to draw and whether it was lowered, so text keeps AA contrast over the image's extreme pixels. */
export function resolveBackgroundOpacity(
  preference: BackgroundImagePreference,
  theme: { text: Rgba; surface: Rgba; base: Rgba },
  image: BackgroundImageLuminance,
): { opacity: number; clamped: boolean } {
  return clampBackgroundOpacity({ opacity: preference.opacity, ...theme, ...image });
}
