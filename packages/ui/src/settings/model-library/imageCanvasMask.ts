/**
 * Pure geometry and pixel helpers of the Images panel canvas (specs/orvlet-engine-images.md,
 * "Images panel"; specs/orvlet-engine-image-editing.md, "Images panel canvas"): outpaint margins,
 * the edge-seeded extended source and the black-and-white mask sent to the engine.
 */
import { ENGINE_IMAGE_MAX_SIDE, ENGINE_IMAGE_MIN_SIDE } from "@orvlet/shared";

/** Pixels added on one side for outpainting. Each is a multiple of 8, so edited sides stay valid. */
export const OUTPAINT_MARGIN_CHOICES = [0, 64, 128, 256] as const;
export const CANVAS_MAX_PIXELS = ENGINE_IMAGE_MAX_SIDE * ENGINE_IMAGE_MAX_SIDE;

export interface CanvasMargins {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
}

export const NO_MARGINS: CanvasMargins = { left: 0, right: 0, top: 0, bottom: 0 };

export interface CanvasGeometry {
  /** The edited image's size (source plus margins). */
  readonly width: number;
  readonly height: number;
  /** Where the source's top-left pixel lands. */
  readonly offsetX: number;
  readonly offsetY: number;
  readonly sourceWidth: number;
  readonly sourceHeight: number;
}

export type CanvasGeometryResult = ({ ok: true } & CanvasGeometry) | { ok: false; message: string };

/** The edited canvas for a source and margins, or why the engine would refuse it. */
export function canvasGeometry(sourceWidth: number, sourceHeight: number, margins: CanvasMargins): CanvasGeometryResult {
  const sides = [margins.left, margins.right, margins.top, margins.bottom];
  if (!sides.every((side) => Number.isInteger(side) && side >= 0 && side % 8 === 0)) {
    return { ok: false, message: "Each margin must be a whole multiple of 8 pixels." };
  }
  const width = sourceWidth + margins.left + margins.right;
  const height = sourceHeight + margins.top + margins.bottom;
  for (const side of [width, height]) {
    if (!Number.isInteger(side) || side < ENGINE_IMAGE_MIN_SIDE || side > ENGINE_IMAGE_MAX_SIDE || side % 8 !== 0) {
      return {
        ok: false,
        message: `The edited image would be ${width}×${height}; each side must be ${ENGINE_IMAGE_MIN_SIDE}–${ENGINE_IMAGE_MAX_SIDE} pixels and a multiple of 8.`,
      };
    }
  }
  if (width * height > CANVAS_MAX_PIXELS) {
    return { ok: false, message: `The edited image would be ${width}×${height}; at most ${ENGINE_IMAGE_MAX_SIDE}×${ENGINE_IMAGE_MAX_SIDE} pixels fit.` };
  }
  return { ok: true, width, height, offsetX: margins.left, offsetY: margins.top, sourceWidth, sourceHeight };
}

function insideSource(geometry: CanvasGeometry, x: number, y: number): boolean {
  return x >= geometry.offsetX && x < geometry.offsetX + geometry.sourceWidth
    && y >= geometry.offsetY && y < geometry.offsetY + geometry.sourceHeight;
}

/**
 * The extended source as RGBA: the source pixels at the offset and every margin pixel copied from
 * the nearest source edge pixel, a neutral seed the masked fill then repaints. Fully opaque.
 */
export function composeOutpaintSource(source: Uint8ClampedArray, geometry: CanvasGeometry): Uint8ClampedArray<ArrayBuffer> {
  const { width, height, offsetX, offsetY, sourceWidth, sourceHeight } = geometry;
  if (source.length !== sourceWidth * sourceHeight * 4) throw new Error("The source pixels do not match the source size.");
  const output = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    const sy = Math.min(sourceHeight - 1, Math.max(0, y - offsetY));
    for (let x = 0; x < width; x += 1) {
      const sx = Math.min(sourceWidth - 1, Math.max(0, x - offsetX));
      const from = (sy * sourceWidth + sx) * 4;
      const to = (y * width + x) * 4;
      output[to] = source[from]!;
      output[to + 1] = source[from + 1]!;
      output[to + 2] = source[from + 2]!;
      output[to + 3] = 255;
    }
  }
  return output;
}

export interface ComposedMask {
  /** RGBA, white where the engine may change pixels and black where it keeps them. */
  readonly pixels: Uint8ClampedArray<ArrayBuffer>;
  /** White pixels in total, and how many of them are outpaint margin. */
  readonly changed: number;
  readonly margin: number;
}

/**
 * The engine mask from the brush layer (RGBA at the edited size; a pixel counts as painted when its
 * alpha is at least half). Inside the source, painted pixels change (or, inverted, unpainted ones);
 * every margin pixel always changes.
 */
export function composeMask(brush: Uint8ClampedArray, geometry: CanvasGeometry, invert = false): ComposedMask {
  const { width, height } = geometry;
  if (brush.length !== width * height * 4) throw new Error("The brush layer does not match the canvas size.");
  const pixels = new Uint8ClampedArray(width * height * 4);
  let changed = 0;
  let margin = 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = (y * width + x) * 4;
      const inSource = insideSource(geometry, x, y);
      const painted = brush[index + 3]! >= 128;
      const white = inSource ? painted !== invert : true;
      const value = white ? 255 : 0;
      pixels[index] = value;
      pixels[index + 1] = value;
      pixels[index + 2] = value;
      pixels[index + 3] = 255;
      if (white) {
        changed += 1;
        if (!inSource) margin += 1;
      }
    }
  }
  return { pixels, changed, margin };
}

/** Pointer position in the displayed canvas → edited-image pixel coordinates. */
export function canvasPoint(
  clientX: number,
  clientY: number,
  rect: { left: number; top: number; width: number; height: number },
  geometry: { width: number; height: number },
): { x: number; y: number } {
  const x = ((clientX - rect.left) / Math.max(1, rect.width)) * geometry.width;
  const y = ((clientY - rect.top) / Math.max(1, rect.height)) * geometry.height;
  return { x: Math.min(geometry.width, Math.max(0, x)), y: Math.min(geometry.height, Math.max(0, y)) };
}

/** "data:image/png;base64,AAAA" → "AAAA". */
export function base64FromPngDataUrl(dataUrl: string): string {
  const prefix = "data:image/png;base64,";
  if (!dataUrl.startsWith(prefix)) throw new Error("The canvas did not produce a PNG.");
  return dataUrl.slice(prefix.length);
}

/** Strength: blank for 0.75, else a number in (0, 1]. */
export function parseStrength(text: string): { ok: true; value: number } | { ok: false; message: string } {
  const trimmed = text.trim();
  if (!trimmed) return { ok: true, value: 0.75 };
  const value = Number(trimmed);
  return Number.isFinite(value) && value > 0 && value <= 1
    ? { ok: true, value }
    : { ok: false, message: "Strength must be a number above 0 and at most 1." };
}

/**
 * Paints sketch pixels (RGBA, alpha at least half) into `source`, only where `mask` is white, and
 * returns the number of pixels painted. Sketch pixels outside the mask are dropped: the engine
 * keeps unmasked pixels of the source exactly, so a sketch there would become permanent.
 */
export function applySketchInsideMask(
  source: Uint8ClampedArray,
  sketch: Uint8ClampedArray,
  mask: Uint8ClampedArray,
): number {
  if (source.length !== sketch.length || source.length !== mask.length) throw new Error("Sketch, mask and source sizes differ.");
  let painted = 0;
  for (let index = 0; index < source.length; index += 4) {
    if (mask[index]! < 128 || sketch[index + 3]! < 128) continue;
    source[index] = sketch[index]!;
    source[index + 1] = sketch[index + 1]!;
    source[index + 2] = sketch[index + 2]!;
    source[index + 3] = 255;
    painted += 1;
  }
  return painted;
}

/** Bounding box of the white pixels of an RGBA mask, or undefined when it has none. */
export function maskBounds(mask: Uint8ClampedArray, width: number, height: number): { x: number; y: number; width: number; height: number } | undefined {
  if (mask.length !== width * height * 4) throw new Error("The mask does not match its size.");
  let x0 = width;
  let y0 = height;
  let x1 = -1;
  let y1 = -1;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (mask[(y * width + x) * 4]! < 128) continue;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
  return x1 < 0 ? undefined : { x: x0, y: y0, width: x1 - x0 + 1, height: y1 - y0 + 1 };
}

/**
 * Places a reference picture (RGBA) into the mask's bounding box, scaled to fit (aspect kept) and
 * centered, and writes only the pixels that are white in the mask. Returns how many were written.
 */
export function placeReferenceInsideMask(
  source: Uint8ClampedArray,
  width: number,
  height: number,
  mask: Uint8ClampedArray,
  reference: { pixels: Uint8ClampedArray; width: number; height: number },
): number {
  if (source.length !== width * height * 4) throw new Error("The source does not match its size.");
  if (reference.pixels.length !== reference.width * reference.height * 4 || reference.width < 1 || reference.height < 1) {
    throw new Error("The reference does not match its size.");
  }
  const box = maskBounds(mask, width, height);
  if (!box) return 0;
  const scale = Math.min(box.width / reference.width, box.height / reference.height);
  const placedWidth = Math.max(1, Math.round(reference.width * scale));
  const placedHeight = Math.max(1, Math.round(reference.height * scale));
  const left = box.x + Math.floor((box.width - placedWidth) / 2);
  const top = box.y + Math.floor((box.height - placedHeight) / 2);
  let written = 0;
  for (let y = 0; y < placedHeight; y += 1) {
    const sy = Math.min(reference.height - 1, Math.floor(((y + 0.5) / placedHeight) * reference.height));
    for (let x = 0; x < placedWidth; x += 1) {
      const dx = left + x;
      const dy = top + y;
      if (dx < 0 || dy < 0 || dx >= width || dy >= height) continue;
      const to = (dy * width + dx) * 4;
      if (mask[to]! < 128) continue;
      const sx = Math.min(reference.width - 1, Math.floor(((x + 0.5) / placedWidth) * reference.width));
      const from = (sy * reference.width + sx) * 4;
      if (reference.pixels[from + 3]! < 128) continue;
      source[to] = reference.pixels[from]!;
      source[to + 1] = reference.pixels[from + 1]!;
      source[to + 2] = reference.pixels[from + 2]!;
      source[to + 3] = 255;
      written += 1;
    }
  }
  return written;
}
