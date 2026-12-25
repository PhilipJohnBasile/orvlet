// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/** Contrast-safe opacity clamp for a user-chosen app background image (specs/background-image-opacity.md). */
import { contrastRatio, type Rgba } from "./color-themes.js";
import { LEGIBILITY_AA } from "./color-themes-legibility.js";

export interface BackgroundImageContrastInput {
  /** Requested opacity, 0..1. */
  readonly opacity: number;
  readonly text: Rgba;
  /** Theme surface under the image. */
  readonly surface: Rgba;
  /** Darkest and brightest sampled image pixels. */
  readonly imageDarkest: Rgba;
  readonly imageBrightest: Rgba;
  readonly base: Rgba;
  readonly threshold?: number;
}

function mix(pixel: Rgba, surface: Rgba, o: number): Rgba {
  return {
    r: pixel.r * o + surface.r * (1 - o),
    g: pixel.g * o + surface.g * (1 - o),
    b: pixel.b * o + surface.b * (1 - o),
    a: 1,
  };
}

/** Lowest text contrast over the image's extreme pixels at opacity `o`. */
export function worstCaseContrast(
  input: Omit<BackgroundImageContrastInput, "opacity">,
  o: number,
): number {
  const solidSurface = { ...input.surface, a: 1 };
  return Math.min(
    contrastRatio(
      input.text,
      mix(input.imageDarkest, solidSurface, o),
      input.base,
    ),
    contrastRatio(
      input.text,
      mix(input.imageBrightest, solidSurface, o),
      input.base,
    ),
  );
}

export function clampBackgroundOpacity(input: BackgroundImageContrastInput): {
  opacity: number;
  clamped: boolean;
} {
  const requested = Number.isFinite(input.opacity)
    ? Math.min(1, Math.max(0, input.opacity))
    : 0;
  const threshold = input.threshold ?? LEGIBILITY_AA;
  if (worstCaseContrast(input, requested) >= threshold)
    return { opacity: requested, clamped: requested !== input.opacity };
  if (worstCaseContrast(input, 0) < threshold)
    return { opacity: 0, clamped: true };
  let lo = 0;
  let hi = requested;
  for (let i = 0; i < 24; i += 1) {
    const mid = (lo + hi) / 2;
    if (worstCaseContrast(input, mid) >= threshold) lo = mid;
    else hi = mid;
  }
  return { opacity: lo, clamped: true };
}
