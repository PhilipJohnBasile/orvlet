// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Clean-room normalized 0..1000 Computer Use coordinate boundary, browser DOM-ref separation,
// and 32px ViT-grid zoom alignment (`specs/qwen-execution-hardening.md` §13).

export type ComputerUseCoordinateSpace = "pixels" | "normalized_1000";

export const NORMALIZED_COORDINATE_SCALE = 1_000;
export const VIT_GRID_UNIT_PX = 32;
export const IMAGE_MAX_UPSCALE = 8;
export const DEFAULT_VISION_MAX_PIXELS = 4_194_304;

export interface ObservedCoordinateBasis {
  readonly width: number;
  readonly height: number;
}

export type CoordinateResolutionResult =
  | { readonly ok: true; readonly x: number; readonly y: number }
  | { readonly ok: false; readonly code: string; readonly message: string };

const BROWSER_POINTER_TOOLS = new Set([
  "browser_click",
  "browser_pointer",
  "browser_move",
  "browser_drag",
  "browser_hover",
  "browser_double_click",
]);

/**
 * Resolves a `(x, y)` coordinate pair at the canonical Computer Use dispatch boundary.
 * In `normalized_1000` mode, converts `0..1000` normalized coordinates using the observed
 * window/screen `(width, height)` basis and fails closed when no valid basis has been observed
 * (never silently treating normalized coordinates as raw pixels).
 */
export function resolveDesktopCoordinateBoundary(input: {
  readonly x: number;
  readonly y: number;
  readonly coordinateSpace?: ComputerUseCoordinateSpace;
  readonly basis?: ObservedCoordinateBasis;
}): CoordinateResolutionResult {
  if (!Number.isFinite(input.x) || !Number.isFinite(input.y)) {
    return {
      ok: false,
      code: "invalid_coordinates",
      message: "Coordinates x and y must be finite numbers.",
    };
  }
  const space = input.coordinateSpace ?? "pixels";
  if (space === "pixels") {
    return { ok: true, x: Math.round(input.x), y: Math.round(input.y) };
  }
  const basis = input.basis;
  if (
    !basis ||
    !Number.isFinite(basis.width) ||
    !Number.isFinite(basis.height) ||
    basis.width <= 0 ||
    basis.height <= 0
  ) {
    return {
      ok: false,
      code: "missing_coordinate_basis",
      message:
        "Normalized 0..1000 coordinates require an observed window/screen width and height basis; capture the window before dispatching pointer coordinates.",
    };
  }
  if (
    input.x < 0 ||
    input.x > NORMALIZED_COORDINATE_SCALE ||
    input.y < 0 ||
    input.y > NORMALIZED_COORDINATE_SCALE
  ) {
    return {
      ok: false,
      code: "out_of_range_normalized_coordinate",
      message: `Normalized coordinates must lie within 0..${NORMALIZED_COORDINATE_SCALE} (got x=${input.x}, y=${input.y}).`,
    };
  }
  const pixelX = clamp(
    Math.round((input.x / NORMALIZED_COORDINATE_SCALE) * basis.width),
    0,
    Math.max(0, Math.floor(basis.width) - 1),
  );
  const pixelY = clamp(
    Math.round((input.y / NORMALIZED_COORDINATE_SCALE) * basis.height),
    0,
    Math.max(0, Math.floor(basis.height) - 1),
  );
  return { ok: true, x: pixelX, y: pixelY };
}

export type BrowserCoordinatePolicyVerdict =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: "browser_ref_required"; readonly message: string };

/**
 * Enforces desktop vs. browser coordinate separation: browser CSS pixels do not share a desktop
 * screenshot coordinate basis, so in `normalized_1000` mode browser pointer actions refuse raw
 * `(x, y)` coordinates and require a fresh browser DOM `ref` instead.
 */
export function assertBrowserNormalizedCoordinatePolicy(input: {
  readonly toolName: string;
  readonly coordinateSpace?: ComputerUseCoordinateSpace;
  readonly hasDomRef: boolean;
  readonly hasRawCoordinates: boolean;
}): BrowserCoordinatePolicyVerdict {
  if (input.coordinateSpace !== "normalized_1000") return { ok: true };
  if (!BROWSER_POINTER_TOOLS.has(input.toolName.trim().toLowerCase())) return { ok: true };
  if (input.hasRawCoordinates && !input.hasDomRef) {
    return {
      ok: false,
      code: "browser_ref_required",
      message: `${input.toolName} refuses raw CSS pixel coordinates in normalized 0..1000 mode; pass a fresh browser DOM ref instead.`,
    };
  }
  return { ok: true };
}

export interface AlignedViTZoomCrop {
  readonly width: number;
  readonly height: number;
  readonly upscaleFactor: number;
  readonly gridUnit: number;
}

/**
 * Snaps zoomed image crop dimensions to 32px ViT multiples (`16px` patch x `2x2` merge) while
 * capping upscale at `IMAGE_MAX_UPSCALE` (8x) and total pixels at `maxPixels` (default 4 MP).
 */
export function alignZoomCropToViTGrid(input: {
  readonly sourceWidth: number;
  readonly sourceHeight: number;
  readonly requestedScale?: number;
  readonly maxPixels?: number;
}): AlignedViTZoomCrop | null {
  const { sourceWidth, sourceHeight } = input;
  const requestedScale = input.requestedScale ?? 1;
  const maxPixels = input.maxPixels ?? DEFAULT_VISION_MAX_PIXELS;
  if (
    !Number.isFinite(sourceWidth) ||
    !Number.isFinite(sourceHeight) ||
    sourceWidth <= 0 ||
    sourceHeight <= 0 ||
    !Number.isFinite(requestedScale) ||
    requestedScale <= 0 ||
    !Number.isFinite(maxPixels) ||
    maxPixels < VIT_GRID_UNIT_PX * VIT_GRID_UNIT_PX
  ) {
    return null;
  }
  const clampedScale = Math.min(requestedScale, IMAGE_MAX_UPSCALE);
  const rawW = sourceWidth * clampedScale;
  const rawH = sourceHeight * clampedScale;
  const pixelScale = rawW * rawH > maxPixels ? Math.sqrt(maxPixels / (rawW * rawH)) : 1;
  const width = Math.max(
    VIT_GRID_UNIT_PX,
    Math.round((rawW * pixelScale) / VIT_GRID_UNIT_PX) * VIT_GRID_UNIT_PX,
  );
  const height = Math.max(
    VIT_GRID_UNIT_PX,
    Math.round((rawH * pixelScale) / VIT_GRID_UNIT_PX) * VIT_GRID_UNIT_PX,
  );
  return {
    width,
    height,
    upscaleFactor: width / sourceWidth,
    gridUnit: VIT_GRID_UNIT_PX,
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
