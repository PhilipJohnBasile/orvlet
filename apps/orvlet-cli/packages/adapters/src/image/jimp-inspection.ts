// InspectImage pixels (specs/iterative-image-inspection.md, row 1539). Every derived pixel is
// copied from the source pixel that the shared pure mapping names, so geometry and pixels agree.
import type { ImageInspectRequest, ImageInspectResult } from "@orvlet/contracts";
import { buildDerivedView, type ImageTransform } from "@orvlet/shared/image-inspection";
import { decodeBitmap, encodePngRgba, type BitmapImage } from "./bitmap-codec.js";

const ABORT_CHECK_ROWS = 64;

function throwIfInspectionAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("Image inspection was cancelled");
}

export async function inspectJimpImage(
  request: ImageInspectRequest,
  options: { signal?: AbortSignal } = {},
): Promise<ImageInspectResult> {
  throwIfInspectionAborted(options.signal);
  let image: BitmapImage;
  try {
    image = await decodeBitmap(request.data);
  } catch {
    return { ok: false, reason: "unsupported-image" };
  }
  throwIfInspectionAborted(options.signal);
  const sourceWidth = image.width;
  const sourceHeight = image.height;
  // The identity here only carries the dimensions for validation; the caller binds the real one.
  const built = buildDerivedView(
    { sourceId: "pixels", contentHash: "0".repeat(64), revision: "pixels", width: sourceWidth, height: sourceHeight },
    request.transforms as readonly ImageTransform[],
  );
  if (!built.ok) return { ok: false, reason: built.reason, sourceWidth, sourceHeight };
  const { width, height } = built.view.dimensions;
  if (width > request.maxViewSide || height > request.maxViewSide || width * height > request.maxViewPixels) {
    return { ok: false, reason: "view-too-large", sourceWidth, sourceHeight };
  }
  const source = image.data;
  const target = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    if (y % ABORT_CHECK_ROWS === 0) throwIfInspectionAborted(options.signal);
    for (let x = 0; x < width; x += 1) {
      const from = built.view.toSource({ x, y });
      const s = (from.y * sourceWidth + from.x) * 4;
      const t = (y * width + x) * 4;
      target[t] = source[s]!;
      target[t + 1] = source[s + 1]!;
      target[t + 2] = source[s + 2]!;
      target[t + 3] = source[s + 3]!;
    }
  }
  throwIfInspectionAborted(options.signal);
  const data = encodePngRgba(width, height, target);
  throwIfInspectionAborted(options.signal);
  return { ok: true, data, mediaType: "image/png", sourceWidth, sourceHeight, width, height };
}
