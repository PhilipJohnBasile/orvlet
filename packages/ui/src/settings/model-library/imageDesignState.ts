/**
 * Saved designs of the Images panel canvas (specs/orvlet-engine-image-editing.md, "Image
 * workspace"): the editor's marked-up state to and from a stored design.
 */
import {
  denormalizeStrokes,
  designMissingReferences,
  normalizeStrokes,
  type ImageDesign,
} from "@orvlet/shared";
import type { Region, Stroke } from "./imageCanvasDraw.js";
import { NO_MARGINS, type CanvasMargins } from "./imageCanvasMask.js";

export interface EditorSetup {
  readonly prompt: string;
  readonly strength: number | undefined;
  readonly steps: number | undefined;
  readonly seed: number | undefined;
  readonly invert: boolean;
  readonly margins: CanvasMargins;
  readonly regions: readonly Region[];
  readonly sketch: readonly Stroke[];
}

export function designFromEditor(id: string, name: string, setup: EditorSetup, width: number, height: number): ImageDesign {
  return {
    id,
    name,
    updatedAt: Date.now(),
    prompt: setup.prompt.trim(),
    ...(setup.strength !== undefined ? { strength: setup.strength } : {}),
    ...(setup.steps !== undefined ? { steps: setup.steps } : {}),
    ...(setup.seed !== undefined ? { seed: setup.seed } : {}),
    ...(setup.invert ? { invert: true } : {}),
    margins: { ...setup.margins },
    regions: setup.regions.map((region) => ({
      note: region.note.trim(),
      strokes: normalizeStrokes(region.strokes, width, height),
      ...(region.referenceId ? { referenceId: region.referenceId } : {}),
    })),
    sketch: normalizeStrokes(setup.sketch, width, height),
  };
}

export interface AppliedDesign {
  readonly prompt: string;
  readonly strength: string;
  readonly steps: string;
  readonly seed: string;
  readonly invert: boolean;
  readonly margins: CanvasMargins;
  readonly regions: Region[];
  readonly sketch: Stroke[];
  readonly notices: string[];
}

/** The editor state a design sets on an image of `width`×`height`; lost references are dropped and named. */
export function applyDesignToEditor(design: ImageDesign, width: number, height: number, present: ReadonlySet<string>): AppliedDesign {
  const lost = designMissingReferences(design, present);
  return {
    prompt: design.prompt,
    strength: design.strength !== undefined ? String(design.strength) : "",
    steps: design.steps !== undefined ? String(design.steps) : "",
    seed: design.seed !== undefined ? String(design.seed) : "",
    invert: design.invert === true,
    margins: design.margins ?? NO_MARGINS,
    regions: design.regions.map((region) => ({
      id: crypto.randomUUID(),
      note: region.note,
      strokes: denormalizeStrokes(region.strokes, width, height).map((stroke) => ({ size: stroke.size, erase: stroke.erase, points: [...stroke.points] })),
      ...(region.referenceId && present.has(region.referenceId) ? { referenceId: region.referenceId } : {}),
    })),
    sketch: denormalizeStrokes(design.sketch, width, height).map((stroke) => ({
      size: stroke.size, erase: false, ...(stroke.color ? { color: stroke.color } : {}), points: [...stroke.points],
    })),
    notices: [
      `Applied the design "${design.name}" to this image.`,
      ...lost.map((reference) => `The reference image ${reference} is no longer in the gallery; that region has no reference.`),
    ],
  };
}
