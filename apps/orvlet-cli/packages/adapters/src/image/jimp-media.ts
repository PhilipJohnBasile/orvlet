import { detectImageMediaType } from "@orvlet/contracts";

export const BITMAP_MIME = {
  bmp: "image/bmp",
  gif: "image/gif",
  jpeg: "image/jpeg",
  png: "image/png",
  tiff: "image/tiff",
} as const;

type BitmapOutputMime = (typeof BITMAP_MIME)[keyof typeof BITMAP_MIME];

export { detectImageMediaType };

export function normalizeMediaType(value: string): string {
  const lower = value.toLowerCase();
  if (lower === "image/jpg") return "image/jpeg";
  if (
    lower === "image/jpeg" ||
    lower === "image/png" ||
    lower === "image/gif" ||
    lower === "image/webp"
  ) {
    return lower;
  }
  return BITMAP_MIME.png;
}

export function jimpOutputMediaType(
  requested: string,
  detected: string | undefined,
): BitmapOutputMime {
  if (isBitmapOutputMime(requested)) return requested;
  if (detected && isBitmapOutputMime(detected)) return detected;
  return BITMAP_MIME.png;
}

export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  throw new Error("Image resize was cancelled");
}

function isBitmapOutputMime(value: string): value is BitmapOutputMime {
  return (
    value === BITMAP_MIME.bmp ||
    value === BITMAP_MIME.gif ||
    value === BITMAP_MIME.jpeg ||
    value === BITMAP_MIME.png ||
    value === BITMAP_MIME.tiff
  );
}
