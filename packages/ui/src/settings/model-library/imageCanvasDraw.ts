/**
 * Drawing helpers of the Images panel canvas (specs/orvlet-engine-image-editing.md): strokes in
 * source-pixel coordinates, regions, and the 2D canvas and image decoding the canvas steps use.
 */
import type { CanvasGeometry } from "./imageCanvasMask.js";

/** One brush stroke in source-pixel coordinates (margins may move the source later). */
export interface Stroke {
  readonly size: number;
  readonly erase: boolean;
  /** Sketch strokes only. */
  readonly color?: string;
  readonly points: { x: number; y: number }[];
}

/** One marked region: its strokes, the user's comment and an optional gallery image to place in it. */
export interface Region {
  readonly id: string;
  readonly note: string;
  readonly strokes: Stroke[];
  readonly referenceId?: string;
}

export const MAX_REGIONS = 8;
export const newRegion = (): Region => ({ id: crypto.randomUUID(), note: "", strokes: [] });

export type Tool = "brush" | "erase" | "sketch";

export interface DecodedPixels { readonly pixels: Uint8ClampedArray; readonly width: number; readonly height: number }

export function decodePixels(dataUrl: string): Promise<DecodedPixels> {
  return new Promise((resolve, reject) => {
    const element = document.createElement("img");
    element.onload = () => {
      try {
        const { context } = canvas2d(element.naturalWidth, element.naturalHeight);
        context.drawImage(element, 0, 0);
        resolve({ pixels: context.getImageData(0, 0, element.naturalWidth, element.naturalHeight).data, width: element.naturalWidth, height: element.naturalHeight });
      } catch (error) {
        reject(error);
      }
    };
    element.onerror = () => reject(new Error("The image could not be decoded."));
    element.src = dataUrl;
  });
}

export function drawStroke(context: CanvasRenderingContext2D, stroke: Stroke, offsetX: number, offsetY: number): void {
  context.save();
  context.globalCompositeOperation = stroke.erase ? "destination-out" : "source-over";
  context.strokeStyle = stroke.color ?? "#fff";
  context.fillStyle = stroke.color ?? "#fff";
  context.lineWidth = stroke.size;
  context.lineCap = "round";
  context.lineJoin = "round";
  const [first, ...rest] = stroke.points;
  if (first) {
    context.beginPath();
    context.arc(first.x + offsetX, first.y + offsetY, stroke.size / 2, 0, Math.PI * 2);
    context.fill();
    if (rest.length) {
      context.beginPath();
      context.moveTo(first.x + offsetX, first.y + offsetY);
      for (const point of rest) context.lineTo(point.x + offsetX, point.y + offsetY);
      context.stroke();
    }
  }
  context.restore();
}

export function canvas2d(width: number, height: number): { canvas: HTMLCanvasElement; context: CanvasRenderingContext2D } {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("This window cannot draw on a canvas.");
  return { canvas, context };
}

/** A layer at `geometry`'s size, opaque where the strokes (and `extra`) painted; `shift` moves source pixels. */
export function strokeLayer(
  list: readonly Stroke[],
  geometry: CanvasGeometry,
  shift?: { x: number; y: number },
  extra?: Stroke,
): { canvas: HTMLCanvasElement; context: CanvasRenderingContext2D } {
  const layer = canvas2d(geometry.width, geometry.height);
  const dx = shift?.x ?? geometry.offsetX;
  const dy = shift?.y ?? geometry.offsetY;
  for (const stroke of extra ? [...list, extra] : list) drawStroke(layer.context, stroke, dx, dy);
  return layer;
}
