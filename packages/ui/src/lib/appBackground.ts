// Custom app background image (row 2433, specs/background-image-opacity.md). An image is read
// through the Local Host's file service, sampled in the renderer, and drawn behind the app with a
// contrast-safe opacity. Nothing is uploaded; only the local path and the requested opacity persist.
import {
  resolveBackgroundOpacity,
  type BackgroundImagePreference,
} from "@orvlet/shared/appearance-background";
import type { AppearancePreferences } from "@orvlet/shared/appearance-preferences";
import { effectiveColorTheme } from "@orvlet/shared/appearance-preferences";
import {
  DEFAULT_CONTRAST_TOKENS,
  parseThemeColor,
  resolveThemeTokens,
  type Rgba,
  type ThemeAppearance,
} from "@orvlet/shared/color-themes";

export const BACKGROUND_IMAGE_MAX_BYTES = 24 * 1024 * 1024;
const SAMPLE_EDGE = 64;
const ROOT_BACKGROUND_ATTRIBUTE = "data-app-background";

export interface SampledBackgroundImage {
  imageDarkest: Rgba;
  imageBrightest: Rgba;
}

export function imageMimeTypeFromPath(path: string): string | undefined {
  const lower = path.toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".gif")) return "image/gif";
  return undefined;
}

/** A Blob backed by its own ArrayBuffer, which the DOM BlobPart type requires. */
export function imageBlob(bytes: Uint8Array, mimeType: string): Blob {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return new Blob([buffer], { type: mimeType });
}

/** Darkest and brightest sampled pixels, the two extremes the contrast clamp needs. */
export function sampleRgbaPixels(pixels: Uint8ClampedArray): SampledBackgroundImage {
  let darkest: Rgba = { r: 255, g: 255, b: 255, a: 1 };
  let brightest: Rgba = { r: 0, g: 0, b: 0, a: 1 };
  let darkestLuminance = Number.POSITIVE_INFINITY;
  let brightestLuminance = Number.NEGATIVE_INFINITY;
  for (let index = 0; index + 3 < pixels.length; index += 4) {
    if (pixels[index + 3] === 0) continue;
    const r = pixels[index]!;
    const g = pixels[index + 1]!;
    const b = pixels[index + 2]!;
    const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    if (luminance < darkestLuminance) {
      darkestLuminance = luminance;
      darkest = { r, g, b, a: 1 };
    }
    if (luminance > brightestLuminance) {
      brightestLuminance = luminance;
      brightest = { r, g, b, a: 1 };
    }
  }
  if (!Number.isFinite(darkestLuminance)) {
    return { imageDarkest: { r: 0, g: 0, b: 0, a: 1 }, imageBrightest: { r: 0, g: 0, b: 0, a: 1 } };
  }
  return { imageDarkest: darkest, imageBrightest: brightest };
}

async function decodeWithImageBitmap(bytes: Uint8Array, mimeType: string): Promise<Uint8ClampedArray> {
  const bitmap = await createImageBitmap(imageBlob(bytes, mimeType));
  try {
    const scale = Math.min(1, SAMPLE_EDGE / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) throw new Error("The image could not be sampled.");
    context.drawImage(bitmap, 0, 0, width, height);
    return context.getImageData(0, 0, width, height).data;
  } finally {
    bitmap.close();
  }
}

export async function sampleBackgroundImage(
  bytes: Uint8Array,
  mimeType: string,
  decode: (bytes: Uint8Array, mimeType: string) => Promise<Uint8ClampedArray> = decodeWithImageBitmap,
): Promise<SampledBackgroundImage> {
  return sampleRgbaPixels(await decode(bytes, mimeType));
}

export interface BackgroundThemeColors {
  text: Rgba;
  surface: Rgba;
  base: Rgba;
}

/** Text, surface and base colors of the theme currently shown by `appearance`. */
export function backgroundThemeColors(
  preferences: Pick<AppearancePreferences, "colorTheme" | "customTheme" | "slotThemes" | "autoSeasonalThemes">,
  appearance: ThemeAppearance,
  now: Date = new Date(),
): BackgroundThemeColors {
  const themeId = effectiveColorTheme(
    {
      colorTheme: preferences.colorTheme,
      slotThemes: preferences.slotThemes,
      autoSeasonalThemes: preferences.autoSeasonalThemes,
    },
    { appearance, level: "default" },
    now,
  );
  const tokens = resolveThemeTokens(themeId, preferences.customTheme, appearance);
  const fallback = DEFAULT_CONTRAST_TOKENS[appearance];
  const text = parseThemeColor(tokens.foreground ?? fallback.foreground) ?? parseThemeColor(fallback.foreground)!;
  const surface = parseThemeColor(tokens.background ?? fallback.background) ?? parseThemeColor(fallback.background)!;
  const base =
    appearance === "dark"
      ? { r: 0, g: 0, b: 0, a: 1 }
      : appearance === "dim"
        ? { r: 38, g: 42, b: 50, a: 1 }
        : { r: 255, g: 255, b: 255, a: 1 };
  return { text, surface, base };
}

/** The opacity to draw and whether the requested value was lowered to keep text readable. */
export function resolveBackgroundOpacityForTheme(
  preference: BackgroundImagePreference,
  sample: SampledBackgroundImage,
  colors: BackgroundThemeColors,
): { opacity: number; clamped: boolean } {
  return resolveBackgroundOpacity(preference, colors, sample);
}

export interface AppBackgroundRoot {
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  style: {
    setProperty(name: string, value: string): void;
    removeProperty(name: string): void;
  };
}

export function applyAppBackground(root: AppBackgroundRoot, url: string, opacity: number): void {
  root.setAttribute(ROOT_BACKGROUND_ATTRIBUTE, "image");
  root.style.setProperty("--app-background-image", `url("${url.replaceAll('"', "%22")}")`);
  root.style.setProperty("--app-background-opacity", String(opacity));
}

export function clearAppBackground(root: AppBackgroundRoot): void {
  root.removeAttribute(ROOT_BACKGROUND_ATTRIBUTE);
  root.style.removeProperty("--app-background-image");
  root.style.removeProperty("--app-background-opacity");
}

export function bytesFromBase64(dataBase64: string): Uint8Array {
  const binary = atob(dataBase64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}
