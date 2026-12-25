// Turns the photo chosen for a depth-conditioned generation into a depth map on this Mac
// (specs/orvlet-engine-controlnet-row1282-v153.md, "Estimated depth"). Decoding and encoding use
// Electron's nativeImage; the estimator itself is pure and lives in @orvlet/shared.
import { nativeImage } from "electron";
import { estimateDepthHint } from "@orvlet/shared/image-depth-hint";
import { createServiceLogger } from "@orvlet/services/node";

const logger = createServiceLogger("engine-image-depth-hint");
const MAX_SIDE = 384;

export interface EstimatedDepth {
  readonly png: Buffer;
  readonly width: number;
  readonly height: number;
  readonly dataUrl: string;
}

/**
 * Estimates a relative depth map from an ordinary photo. Near is white, as the depth ControlNet was
 * trained. Throws when the PNG cannot be decoded; callers report that to the user.
 */
export function estimateDepthPng(png: Buffer): EstimatedDepth {
  const source = nativeImage.createFromBuffer(png);
  if (source.isEmpty()) throw new Error("The photo could not be read.");
  const size = source.getSize();
  if (size.width <= 0 || size.height <= 0) throw new Error("The photo has no pixels.");
  const scale = Math.min(1, MAX_SIDE / Math.max(size.width, size.height));
  const sized =
    scale < 1
      ? source.resize({
          width: Math.max(1, Math.round(size.width * scale)),
          height: Math.max(1, Math.round(size.height * scale)),
          quality: "good",
        })
      : source;
  const { width, height } = sized.getSize();
  const bitmap = sized.toBitmap();
  if (bitmap.length !== width * height * 4) throw new Error("The photo could not be decoded to pixels.");
  const byte = (index: number) => bitmap[index] as number;
  // nativeImage bitmaps are BGRA on macOS, and premultiplied by alpha. The depth hint wants
  // straight RGBA; alpha is otherwise ignored.
  const rgba = new Uint8Array(width * height * 4);
  for (let pixel = 0; pixel < width * height; pixel += 1) {
    const offset = pixel * 4;
    const alpha = byte(offset + 3);
    const unpremultiply = alpha === 0 ? 1 : 255 / alpha;
    rgba[offset] = Math.min(255, Math.round(byte(offset + 2) * unpremultiply));
    rgba[offset + 1] = Math.min(255, Math.round(byte(offset + 1) * unpremultiply));
    rgba[offset + 2] = Math.min(255, Math.round(byte(offset) * unpremultiply));
    rgba[offset + 3] = alpha;
  }
  const hint = estimateDepthHint({ width, height, rgba });
  const output = Buffer.alloc(hint.rgba.length);
  for (let pixel = 0; pixel < width * height; pixel += 1) {
    const offset = pixel * 4;
    output[offset] = hint.rgba[offset + 2] as number;
    output[offset + 1] = hint.rgba[offset + 1] as number;
    output[offset + 2] = hint.rgba[offset] as number;
    output[offset + 3] = 255;
  }
  const image = nativeImage.createFromBitmap(output, { width, height });
  if (image.isEmpty()) throw new Error("The depth map could not be encoded.");
  logger.info("Estimated a local depth hint", { width, height });
  return { png: image.toPNG(), width, height, dataUrl: image.toDataURL() };
}
