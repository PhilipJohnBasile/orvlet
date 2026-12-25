/**
 * Transparency of an image the Orvlet Engine made (row 2652; specs/orvlet-engine-images.md,
 * "Transparent PNG output"). Pure header reading: whether a PNG can carry see-through pixels, so
 * the Images panel can show it over a checkerboard and say the alpha channel is kept on export.
 * Whether any pixel is actually see-through is measured by the renderer from the decoded image.
 */

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

export interface PngAlphaInfo {
  /** IHDR colour type: 0 grey, 2 RGB, 3 palette, 4 grey+alpha, 6 RGBA. */
  colorType: number;
  bitDepth: number;
  /** The colour type itself has an alpha channel (4 or 6). */
  hasAlphaChannel: boolean;
  /** A `tRNS` chunk gives a colour key or per-palette-entry alpha (types 0, 2, 3). */
  hasTransparencyChunk: boolean;
  /** Either of the above: pixels may be see-through. */
  canBeTransparent: boolean;
}

/** The alpha capability of a PNG from its chunks before the first `IDAT`, or undefined for non-PNG bytes. */
export function pngAlphaInfo(bytes: Uint8Array): PngAlphaInfo | undefined {
  if (bytes.length < 33 || !PNG_SIGNATURE.every((value, index) => bytes[index] === value)) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const type = (offset: number) => String.fromCharCode(bytes[offset]!, bytes[offset + 1]!, bytes[offset + 2]!, bytes[offset + 3]!);
  if (type(12) !== "IHDR" || view.getUint32(8) !== 13) return undefined;
  const bitDepth = bytes[24]!;
  const colorType = bytes[25]!;
  let hasTransparencyChunk = false;
  let offset = 8;
  while (offset + 8 <= bytes.length) {
    const length = view.getUint32(offset);
    const name = type(offset + 4);
    if (name === "IDAT" || name === "IEND") break;
    if (name === "tRNS") hasTransparencyChunk = true;
    offset += 12 + length;
  }
  const hasAlphaChannel = colorType === 4 || colorType === 6;
  return {
    colorType,
    bitDepth,
    hasAlphaChannel,
    hasTransparencyChunk,
    canBeTransparent: hasAlphaChannel || hasTransparencyChunk,
  };
}

/** Share (0–1) of pixels whose alpha is below 255 in RGBA data (4 bytes per pixel). */
export function seeThroughShare(rgba: ArrayLike<number>): number {
  const pixels = Math.floor(rgba.length / 4);
  if (pixels === 0) return 0;
  let seeThrough = 0;
  for (let index = 3; index < pixels * 4; index += 4) if (rgba[index]! < 255) seeThrough += 1;
  return seeThrough / pixels;
}

/** One line for a card: what the alpha channel holds. */
export function describeImageTransparency(info: PngAlphaInfo | undefined, share?: number): string | undefined {
  if (!info?.canBeTransparent) return undefined;
  if (share === undefined) return "Has an alpha channel";
  if (share <= 0) return "Alpha channel, fully opaque";
  const percent = share < 0.01 ? "under 1%" : `${Math.round(share * 100)}%`;
  return `Transparent: ${percent} of pixels see-through`;
}
