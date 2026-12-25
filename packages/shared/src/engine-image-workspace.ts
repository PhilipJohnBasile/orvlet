/**
 * Image workspace (specs/orvlet-engine-image-editing.md, "Image workspace"): the edit history and
 * the reusable designs of the Images panel canvas. Pure data and helpers; Main persists them in
 * `{dataRoot}/engine/image-workspace.json` and the renderer reaches them through one platform
 * operation. No image bytes are stored, only gallery file names and normalized stroke geometry.
 */
import { z } from "zod";
import { engineImageIdSchema } from "./engine-image-options.js";
import type { EngineImageEntry } from "./engine-images.js";

export const IMAGE_WORKSPACE_MAX_EDITS = 500;
export const IMAGE_WORKSPACE_MAX_DESIGNS = 100;
export const IMAGE_WORKSPACE_MAX_REGIONS = 8;
export const IMAGE_WORKSPACE_MAX_STROKES = 400;
export const IMAGE_WORKSPACE_MAX_POINTS = 2000;

const fraction = z.number().finite().min(-1).max(2);
const strokePointSchema = z.object({ x: fraction, y: fraction }).strict();
/** A stroke in fractions of the source's width/height; `size` is a fraction of its longer side. */
export const designStrokeSchema = z
  .object({
    size: z.number().finite().min(0).max(1),
    erase: z.boolean().optional(),
    /** Sketch strokes only: `#rrggbb`. */
    color: z.string().regex(/^#[0-9a-f]{6}$/iu).optional(),
    points: z.array(strokePointSchema).min(1).max(IMAGE_WORKSPACE_MAX_POINTS),
  })
  .strict();
export type DesignStroke = z.infer<typeof designStrokeSchema>;

export const designRegionSchema = z
  .object({
    note: z.string().trim().max(1000),
    strokes: z.array(designStrokeSchema).max(IMAGE_WORKSPACE_MAX_STROKES),
    /** A gallery image placed into the region before the fill. */
    referenceId: engineImageIdSchema.optional(),
  })
  .strict();
export type DesignRegion = z.infer<typeof designRegionSchema>;

export const imageDesignSchema = z
  .object({
    id: z.string().uuid(),
    name: z.string().trim().min(1).max(80),
    updatedAt: z.number().int().nonnegative(),
    prompt: z.string().trim().max(4000),
    strength: z.number().gt(0).max(1).optional(),
    steps: z.number().int().min(1).max(100).optional(),
    seed: z.number().int().min(0).max(4_294_967_295).optional(),
    invert: z.boolean().optional(),
    margins: z.object({ left: z.number().int().min(0).max(256), right: z.number().int().min(0).max(256), top: z.number().int().min(0).max(256), bottom: z.number().int().min(0).max(256) }).strict().optional(),
    regions: z.array(designRegionSchema).min(1).max(IMAGE_WORKSPACE_MAX_REGIONS),
    sketch: z.array(designStrokeSchema).max(IMAGE_WORKSPACE_MAX_STROKES),
  })
  .strict();
export type ImageDesign = z.infer<typeof imageDesignSchema>;

export const imageEditRecordSchema = z
  .object({
    id: z.string().uuid(),
    /** The edit's output and the gallery image its source came from. */
    imageId: engineImageIdSchema,
    parentImageId: engineImageIdSchema,
    createdAt: z.number().int().nonnegative(),
    prompt: z.string().max(4000),
    regionNote: z.string().max(1000).optional(),
    designId: z.string().uuid().optional(),
    referenceIds: z.array(engineImageIdSchema).max(4).optional(),
    sketch: z.boolean().optional(),
    model: z.string().max(2048).optional(),
    seed: z.number().int().nonnegative().optional(),
    /** Set by Undo: the edit stays in the history and can be redone; the result stays in the gallery. */
    undone: z.boolean().optional(),
  })
  .strict();
export type ImageEditRecord = z.infer<typeof imageEditRecordSchema>;

export const imageWorkspaceStoreSchema = z
  .object({
    version: z.literal(1),
    edits: z.array(imageEditRecordSchema).max(IMAGE_WORKSPACE_MAX_EDITS),
    designs: z.array(imageDesignSchema).max(IMAGE_WORKSPACE_MAX_DESIGNS),
  })
  .strict();
export type ImageWorkspaceStore = z.infer<typeof imageWorkspaceStoreSchema>;

export const EMPTY_IMAGE_WORKSPACE: ImageWorkspaceStore = { version: 1, edits: [], designs: [] };

export const imageWorkspaceRequestSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("state") }).strict(),
  z.object({ op: z.literal("saveDesign"), design: imageDesignSchema }).strict(),
  z.object({ op: z.literal("deleteDesign"), id: z.string().uuid() }).strict(),
  z.object({ op: z.literal("undo"), imageId: engineImageIdSchema }).strict(),
  z.object({ op: z.literal("redo"), imageId: engineImageIdSchema }).strict(),
]);
export type ImageWorkspaceRequest = z.infer<typeof imageWorkspaceRequestSchema>;

export type ImageWorkspaceResult =
  | {
      ok: true;
      edits: ImageEditRecord[];
      designs: ImageDesign[];
      /** Gallery file names that the history or a design names and that are no longer in the gallery. */
      missingImageIds: string[];
    }
  | { ok: false; message: string };

/** Records whose output is `imageId`, newest first. */
export function editsProducing(edits: readonly ImageEditRecord[], imageId: string): ImageEditRecord[] {
  return edits.filter((edit) => edit.imageId === imageId).sort((a, b) => b.createdAt - a.createdAt);
}

/** The edit that made `imageId` and has not been undone, if any. */
export function activeEditFor(edits: readonly ImageEditRecord[], imageId: string): ImageEditRecord | undefined {
  return editsProducing(edits, imageId).find((edit) => !edit.undone);
}

/** The undone edit that made `imageId` that Redo would restore. */
export function undoneEditFor(edits: readonly ImageEditRecord[], imageId: string): ImageEditRecord | undefined {
  const all = editsProducing(edits, imageId);
  return all[0]?.undone ? all[0] : undefined;
}

export interface LineageStep {
  readonly imageId: string;
  /** The edit that produced this image from the next step's image; absent for the original. */
  readonly edit?: ImageEditRecord;
  /** True when the gallery no longer holds this image. */
  readonly missing: boolean;
}

/**
 * The versions behind `imageId`, newest first, following non-undone edits to the original. Stops
 * (never loops) at a repeated image id.
 */
export function lineageOf(edits: readonly ImageEditRecord[], imageId: string, present: ReadonlySet<string>): LineageStep[] {
  const steps: LineageStep[] = [];
  const seen = new Set<string>();
  let current: string | undefined = imageId;
  while (current && !seen.has(current)) {
    seen.add(current);
    const edit = activeEditFor(edits, current);
    steps.push({ imageId: current, ...(edit ? { edit } : {}), missing: !present.has(current) });
    current = edit?.parentImageId;
  }
  return steps;
}

/** Images made from `imageId` by non-undone edits, newest first. */
export function childrenOf(edits: readonly ImageEditRecord[], imageId: string): ImageEditRecord[] {
  return edits.filter((edit) => edit.parentImageId === imageId && !edit.undone).sort((a, b) => b.createdAt - a.createdAt);
}

// ── Stroke geometry shared by the canvas and saved designs ──

export interface PixelStroke {
  readonly size: number;
  readonly erase: boolean;
  readonly color?: string | undefined;
  readonly points: readonly { x: number; y: number }[];
}

/** Pixel strokes → fractions of the source's size, so a design applies to any image. */
export function normalizeStrokes(strokes: readonly PixelStroke[], width: number, height: number): DesignStroke[] {
  const longer = Math.max(1, width, height);
  return strokes.slice(0, IMAGE_WORKSPACE_MAX_STROKES).map((stroke) => ({
    size: Math.min(1, stroke.size / longer),
    ...(stroke.erase ? { erase: true } : {}),
    ...(stroke.color ? { color: stroke.color } : {}),
    points: stroke.points.slice(0, IMAGE_WORKSPACE_MAX_POINTS).map((point) => ({ x: point.x / Math.max(1, width), y: point.y / Math.max(1, height) })),
  }));
}

/** Saved strokes → pixels of a source of `width`×`height`; sizes keep their proportion. */
export function denormalizeStrokes(strokes: readonly DesignStroke[], width: number, height: number): PixelStroke[] {
  const longer = Math.max(1, width, height);
  return strokes.map((stroke) => ({
    size: Math.max(1, Math.round(stroke.size * longer)),
    erase: stroke.erase === true,
    ...(stroke.color ? { color: stroke.color } : {}),
    points: stroke.points.map((point) => ({ x: point.x * width, y: point.y * height })),
  }));
}

/** Prompt for one region: the shared prompt and the region's own comment. */
export function regionPrompt(prompt: string, note: string): string {
  return [prompt.trim(), note.trim()].filter(Boolean).join(". ").slice(0, 4000);
}

/** Gallery ids a design names that the gallery no longer holds. */
export function designMissingReferences(design: ImageDesign, present: ReadonlySet<string>): string[] {
  const ids = new Set<string>();
  for (const region of design.regions) if (region.referenceId && !present.has(region.referenceId)) ids.add(region.referenceId);
  return [...ids];
}

/** Add `edit` to the store, newest last, dropping the oldest beyond the cap. */
export function withEdit(store: ImageWorkspaceStore, edit: ImageEditRecord): ImageWorkspaceStore {
  return { ...store, edits: [...store.edits, edit].slice(-IMAGE_WORKSPACE_MAX_EDITS) };
}

export function entryIds(entries: readonly Pick<EngineImageEntry, "id">[]): Set<string> {
  return new Set(entries.map((entry) => entry.id));
}
