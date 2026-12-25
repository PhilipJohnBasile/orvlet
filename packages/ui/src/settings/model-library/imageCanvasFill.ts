/**
 * The canvas fill (specs/orvlet-engine-image-editing.md, "Image workspace"): the marked regions are
 * edited in order, each as one masked engine edit of the previous result, with the region's
 * reference placed and the sketch painted inside its mask. Each step records its lineage in Main.
 */
import type { EngineImageEntry, EngineImageGenerateRequest, EngineImageGenerateResult, IPlatformService } from "@orvlet/shared";
import { regionPrompt } from "@orvlet/shared";
import {
  NO_MARGINS,
  applySketchInsideMask,
  base64FromPngDataUrl,
  canvasGeometry,
  composeMask,
  composeOutpaintSource,
  placeReferenceInsideMask,
  type CanvasGeometry,
  type CanvasMargins,
} from "./imageCanvasMask.js";
import { canvas2d, decodePixels, strokeLayer, type DecodedPixels, type Region, type Stroke } from "./imageCanvasDraw.js";

export interface FillInput {
  readonly platform: Pick<IPlatformService, "generateEngineImage" | "readEngineImage">;
  readonly imageId: string;
  readonly sourceUrl: string;
  readonly source: DecodedPixels;
  /** The geometry of the original with the user's margins. */
  readonly geometry: CanvasGeometry & { ok: true };
  readonly margins: CanvasMargins;
  readonly invert: boolean;
  readonly prompt: string;
  readonly strength: number;
  readonly steps?: number | undefined;
  readonly seed?: number | undefined;
  readonly designId?: string | undefined;
  readonly regions: readonly Region[];
  readonly sketch: readonly Stroke[];
  /** The request id of the step now running (progress and Cancel key on it). */
  readonly onRequest: (requestId: string) => void;
  /** A result is in the gallery. */
  readonly onCreated: () => void;
  readonly isMounted: () => boolean;
}

export type FillOutcome =
  | { kind: "done"; entry: EngineImageEntry; url: string | null; parentId: string; model: string; seconds: number; regions: number; notes: string[] }
  | { kind: "failed"; message: string }
  | { kind: "cancelled" };

export async function runRegionFills(input: FillInput): Promise<FillOutcome> {
  const { platform, geometry } = input;
  if (!platform.generateEngineImage) return { kind: "failed", message: "Image generation is available in the desktop app." };
  const marked = input.regions.filter((region) => region.strokes.length > 0);
  // Without strokes an inverted mask or margins still select pixels: use the first region.
  const plan = marked.length > 0 ? marked : [input.regions[0]!];
  const notes: string[] = [];
  let currentUrl = input.sourceUrl;
  let current: DecodedPixels = input.source;
  let parentId = input.imageId;
  let last: Extract<FillOutcome, { kind: "done" }> | undefined;
  let seconds = 0;
  let sketchEverUsed = false;
  for (let index = 0; index < plan.length; index += 1) {
    const region = plan[index]!;
    const step = canvasGeometry(current.width, current.height, index === 0 ? input.margins : NO_MARGINS);
    if (!step.ok) return { kind: "failed", message: step.message };
    // Strokes are in the original's pixels; after the first step the margins are part of the image.
    const shift = { x: geometry.offsetX, y: geometry.offsetY };
    const layer = strokeLayer(region.strokes, step, shift);
    const mask = composeMask(layer.context.getImageData(0, 0, step.width, step.height).data, step, input.invert);
    if (mask.changed === 0) return { kind: "failed", message: "Paint the area to change, or add a margin to extend the image." };
    const maskCanvas = canvas2d(step.width, step.height);
    maskCanvas.context.putImageData(new ImageData(mask.pixels, step.width, step.height), 0, 0);
    const pixels = index === 0 && mask.margin > 0 ? composeOutpaintSource(current.pixels, step) : new Uint8ClampedArray(current.pixels);
    let modified = index === 0 && mask.margin > 0;
    let referenceUsed: string | undefined;
    if (region.referenceId) {
      const read = await platform.readEngineImage?.(region.referenceId);
      if (!read?.ok) return { kind: "failed", message: `The reference image ${region.referenceId} is no longer in the gallery.` };
      const reference = await decodePixels(read.dataUrl);
      if (placeReferenceInsideMask(pixels, step.width, step.height, mask.pixels, reference) === 0) {
        notes.push(`Region ${index + 1}: the reference image did not land inside the masked area.`);
      } else {
        modified = true;
        referenceUsed = region.referenceId;
      }
    }
    let sketchUsed = false;
    if (input.sketch.length > 0) {
      const sketchLayer = strokeLayer(input.sketch, step, shift);
      const sketchPixels = sketchLayer.context.getImageData(0, 0, step.width, step.height).data;
      sketchUsed = applySketchInsideMask(pixels, sketchPixels, mask.pixels) > 0;
      if (sketchUsed) { modified = true; sketchEverUsed = true; }
    }
    let sourcePng: string;
    if (!modified) {
      // Nothing changed the source: send the gallery PNG unchanged, so kept pixels match it exactly.
      sourcePng = base64FromPngDataUrl(currentUrl);
    } else {
      const composed = canvas2d(step.width, step.height);
      composed.context.putImageData(new ImageData(pixels as Uint8ClampedArray<ArrayBuffer>, step.width, step.height), 0, 0);
      sourcePng = base64FromPngDataUrl(composed.canvas.toDataURL("image/png"));
    }
    const requestId = crypto.randomUUID();
    input.onRequest(requestId);
    const request: EngineImageGenerateRequest = {
      requestId,
      prompt: regionPrompt(input.prompt, region.note),
      sourcePng,
      maskPng: base64FromPngDataUrl(maskCanvas.canvas.toDataURL("image/png")),
      strength: input.strength,
      ...(input.steps !== undefined ? { steps: input.steps } : {}),
      ...(input.seed !== undefined ? { seed: input.seed } : {}),
      edit: {
        parentImageId: parentId,
        ...(input.designId ? { designId: input.designId } : {}),
        ...(region.note.trim() ? { regionNote: region.note.trim() } : {}),
        ...(referenceUsed ? { referenceIds: [referenceUsed] } : {}),
        ...(sketchUsed ? { sketch: true } : {}),
      },
    };
    const answer: EngineImageGenerateResult = await platform.generateEngineImage(request);
    if (!input.isMounted()) return { kind: "cancelled" };
    if (!answer.ok) {
      if (answer.cancelled) return { kind: "cancelled" };
      const applied = index > 0 ? ` Regions 1–${index} were applied and stay in the gallery.` : "";
      if (index > 0) input.onCreated();
      return { kind: "failed", message: `${answer.message}${applied}` };
    }
    const entry = answer.images[0];
    if (!entry) return { kind: "failed", message: "The Orvlet Engine did not return the filled image." };
    seconds += answer.seconds;
    input.onCreated();
    const read = await platform.readEngineImage?.(entry.id);
    if (!input.isMounted()) return { kind: "cancelled" };
    last = {
      kind: "done", entry, url: read?.ok ? read.dataUrl : null, parentId, model: answer.model,
      seconds, regions: plan.length, notes,
    };
    parentId = entry.id;
    if (index < plan.length - 1) {
      if (!read?.ok) return { kind: "failed", message: "The filled image could not be read back to continue with the next region." };
      currentUrl = read.dataUrl;
      current = await decodePixels(read.dataUrl);
      if (current.width !== step.width || current.height !== step.height) {
        return { kind: "failed", message: "The Orvlet Engine returned an image of another size; the remaining regions were not applied." };
      }
    }
  }
  if (!last) return { kind: "failed", message: "Nothing was filled." };
  if (input.sketch.length > 0 && !sketchEverUsed) last.notes.push("The sketch lies outside the marked regions and was not used.");
  return last;
}
