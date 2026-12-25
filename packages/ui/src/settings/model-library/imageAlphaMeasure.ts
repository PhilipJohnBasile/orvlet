/**
 * Browser-side measure of how much of an image is see-through (row 2652): decodes the image onto a
 * canvas and counts pixels whose alpha is below 255. Returns undefined when the browser cannot
 * decode or read the image (the card then shows the header-only statement).
 */
import { seeThroughShare } from "@orvlet/shared";

const MAX_SAMPLE_SIDE = 512;

export async function measureSeeThrough(dataUrl: string): Promise<number | undefined> {
  try {
    const image = new Image();
    image.src = dataUrl;
    await image.decode();
    const scale = Math.min(1, MAX_SAMPLE_SIDE / Math.max(image.naturalWidth, image.naturalHeight, 1));
    const width = Math.max(1, Math.round(image.naturalWidth * scale));
    const height = Math.max(1, Math.round(image.naturalHeight * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) return undefined;
    context.drawImage(image, 0, 0, width, height);
    return seeThroughShare(context.getImageData(0, 0, width, height).data);
  } catch {
    return undefined;
  }
}
