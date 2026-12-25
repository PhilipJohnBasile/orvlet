/**
 * Iterative visual inspection with source-bound image transforms (row 1539,
 * specs/openai-announcement-parity-2025-2026.md, "Row1539 pixel contract").
 *
 * Pure geometry and bookkeeping: no I/O, no pixel decoding, no model. A model-selected region,
 * crop, quarter-turn rotation or integer nearest-neighbour zoom is validated against the current
 * view dimensions, composed into a derived view, and every view pixel can be mapped back to the
 * untouched source image. The source identity (content hash, revision, dimensions) is recorded so
 * changed, deleted or mismatched originals are detected before any derived pixels are trusted.
 * Actual pixel operations belong to the platform image port; this module only defines what is
 * legal and where each pixel came from.
 */

export const IMAGE_INSPECTION_LIMITS = {
  /** Maximum transform steps in one derived view. */
  maxOperations: 8,
  /** Largest integer zoom factor. */
  maxZoomFactor: 8,
  /** Largest side of any derived view in pixels. */
  maxViewSide: 8192,
  /** Largest pixel count of any derived view. */
  maxViewPixels: 32 * 1024 * 1024,
  /** Smallest selectable region side in source pixels. */
  minRegionSide: 1,
} as const;

export interface ImageSourceIdentity {
  /** Stable attachment or file identifier as the host knows it. */
  sourceId: string;
  /** Lower-case hex SHA-256 of the untouched source bytes. */
  contentHash: string;
  /** Host revision counter or modification token for the source. */
  revision: string;
  width: number;
  height: number;
}

export interface PixelRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type ImageTransform =
  | { kind: "crop"; region: PixelRegion }
  | { kind: "rotate"; quarterTurns: 1 | 2 | 3 }
  | { kind: "zoom"; factor: number };

export type InspectionRejection =
  | "non-integer-region"
  | "empty-region"
  | "region-out-of-bounds"
  | "unknown-operation"
  | "invalid-rotation"
  | "invalid-zoom-factor"
  | "too-many-operations"
  | "view-too-large"
  | "invalid-source";

export type ValidationResult = { ok: true } | { ok: false; reason: InspectionRejection };

export interface Dimensions {
  width: number;
  height: number;
}

export interface SourceCoordinate {
  x: number;
  y: number;
}

export interface SourceBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Checks an identity before any derived view is built from it. */
export function validateSourceIdentity(source: ImageSourceIdentity): ValidationResult {
  if (
    typeof source.sourceId !== "string" ||
    source.sourceId.trim() === "" ||
    typeof source.contentHash !== "string" ||
    !/^[0-9a-f]{64}$/.test(source.contentHash) ||
    typeof source.revision !== "string" ||
    source.revision.trim() === "" ||
    !Number.isInteger(source.width) ||
    !Number.isInteger(source.height) ||
    source.width < 1 ||
    source.height < 1 ||
    source.width * source.height > IMAGE_INSPECTION_LIMITS.maxViewPixels
  ) {
    return { ok: false, reason: "invalid-source" };
  }
  return { ok: true };
}

/** Validates a region against the dimensions of the view it is selected from. */
export function validateRegion(region: PixelRegion, bounds: Dimensions): ValidationResult {
  const fields = [region.x, region.y, region.width, region.height];
  if (!fields.every((value) => typeof value === "number" && Number.isFinite(value))) {
    return { ok: false, reason: "non-integer-region" };
  }
  if (!fields.every((value) => Number.isInteger(value))) {
    return { ok: false, reason: "non-integer-region" };
  }
  if (
    region.width < IMAGE_INSPECTION_LIMITS.minRegionSide ||
    region.height < IMAGE_INSPECTION_LIMITS.minRegionSide
  ) {
    return { ok: false, reason: "empty-region" };
  }
  if (
    region.x < 0 ||
    region.y < 0 ||
    region.x + region.width > bounds.width ||
    region.y + region.height > bounds.height
  ) {
    return { ok: false, reason: "region-out-of-bounds" };
  }
  return { ok: true };
}

/** Output dimensions of one transform, or the rejection that forbids it. */
export function transformDimensions(
  transform: ImageTransform,
  input: Dimensions,
): ({ ok: true } & Dimensions) | { ok: false; reason: InspectionRejection } {
  switch (transform.kind) {
    case "crop": {
      const check = validateRegion(transform.region, input);
      if (!check.ok) return check;
      return { ok: true, width: transform.region.width, height: transform.region.height };
    }
    case "rotate": {
      if (transform.quarterTurns !== 1 && transform.quarterTurns !== 2 && transform.quarterTurns !== 3) {
        return { ok: false, reason: "invalid-rotation" };
      }
      // Quarter turns swap the axes for one and three turns and keep them for two.
      return transform.quarterTurns === 2
        ? { ok: true, width: input.width, height: input.height }
        : { ok: true, width: input.height, height: input.width };
    }
    case "zoom": {
      const factor = transform.factor;
      if (!Number.isInteger(factor) || factor < 2 || factor > IMAGE_INSPECTION_LIMITS.maxZoomFactor) {
        return { ok: false, reason: "invalid-zoom-factor" };
      }
      return { ok: true, width: input.width * factor, height: input.height * factor };
    }
    default:
      return { ok: false, reason: "unknown-operation" };
  }
}

/** Maps one output pixel of a transform back to the pixel it was derived from. */
function inverseStep(transform: ImageTransform, input: Dimensions, point: SourceCoordinate): SourceCoordinate {
  switch (transform.kind) {
    case "crop":
      return { x: point.x + transform.region.x, y: point.y + transform.region.y };
    case "rotate": {
      // Clockwise quarter turns, applied to an input of input.width x input.height.
      const turns = transform.quarterTurns;
      if (turns === 1) return { x: point.y, y: input.height - 1 - point.x };
      if (turns === 2) return { x: input.width - 1 - point.x, y: input.height - 1 - point.y };
      return { x: input.width - 1 - point.y, y: point.x };
    }
    case "zoom":
      return { x: Math.floor(point.x / transform.factor), y: Math.floor(point.y / transform.factor) };
  }
}

/** A derived view: the untouched source plus an ordered, validated chain of transforms. */
export interface DerivedView {
  source: ImageSourceIdentity;
  transforms: readonly ImageTransform[];
  /** Dimensions of the derived pixels. */
  dimensions: Dimensions;
  /** Dimensions of the view before each transform, in order. */
  stepDimensions: readonly Dimensions[];
  /** Deterministic key for caches: the source identity plus the exact transform chain. */
  identityKey: string;
  /** Maps a derived-view pixel to the pixel of the untouched source. */
  toSource(point: SourceCoordinate): SourceCoordinate;
  /** Smallest source rectangle that contains every pixel of a derived-view rectangle. */
  sourceBox(region: PixelRegion): SourceBox;
}

export type DerivedViewResult = { ok: true; view: DerivedView } | { ok: false; reason: InspectionRejection };

/** Validates a source and transform chain and composes the derived view. */
export function buildDerivedView(
  source: ImageSourceIdentity,
  transforms: readonly ImageTransform[],
): DerivedViewResult {
  const sourceCheck = validateSourceIdentity(source);
  if (!sourceCheck.ok) return sourceCheck;
  if (transforms.length > IMAGE_INSPECTION_LIMITS.maxOperations) {
    return { ok: false, reason: "too-many-operations" };
  }
  const stepDimensions: Dimensions[] = [];
  let current: Dimensions = { width: source.width, height: source.height };
  for (const transform of transforms) {
    stepDimensions.push(current);
    const next = transformDimensions(transform, current);
    if (!next.ok) return { ok: false, reason: next.reason };
    current = { width: next.width, height: next.height };
    if (
      current.width > IMAGE_INSPECTION_LIMITS.maxViewSide ||
      current.height > IMAGE_INSPECTION_LIMITS.maxViewSide ||
      current.width * current.height > IMAGE_INSPECTION_LIMITS.maxViewPixels
    ) {
      return { ok: false, reason: "view-too-large" };
    }
  }
  const frozen = transforms.map((transform) =>
    transform.kind === "crop"
      ? { kind: "crop" as const, region: { ...transform.region } }
      : { ...transform },
  );
  const toSource = (point: SourceCoordinate): SourceCoordinate => {
    let p = { x: point.x, y: point.y };
    for (let i = frozen.length - 1; i >= 0; i -= 1) {
      const step = frozen[i];
      const dims = stepDimensions[i];
      if (step === undefined || dims === undefined) break;
      p = inverseStep(step, dims, p);
    }
    return p;
  };
  const identityKey = JSON.stringify({
    sourceId: source.sourceId,
    contentHash: source.contentHash,
    revision: source.revision,
    width: source.width,
    height: source.height,
    transforms: frozen,
  });
  return {
    ok: true,
    view: {
      source: { ...source },
      transforms: frozen,
      dimensions: current,
      stepDimensions,
      identityKey,
      toSource,
      sourceBox(region: PixelRegion): SourceBox {
        const corners = [
          { x: region.x, y: region.y },
          { x: region.x + region.width - 1, y: region.y },
          { x: region.x, y: region.y + region.height - 1 },
          { x: region.x + region.width - 1, y: region.y + region.height - 1 },
        ].map(toSource);
        const minX = Math.min(...corners.map((c) => c.x));
        const minY = Math.min(...corners.map((c) => c.y));
        const maxX = Math.max(...corners.map((c) => c.x));
        const maxY = Math.max(...corners.map((c) => c.y));
        return { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
      },
    },
  };
}

export type SourceFreshness =
  | { status: "current" }
  | { status: "changed"; fields: ("contentHash" | "revision" | "dimensions")[] }
  | { status: "deleted" };

/**
 * Compares the identity recorded with a derived view against the source the host can read now.
 * Any mismatch means the derived pixels must not be reused or reported as observations of the
 * current source.
 */
export function checkSourceFreshness(
  recorded: ImageSourceIdentity,
  current: ImageSourceIdentity | null,
): SourceFreshness {
  if (current === null) return { status: "deleted" };
  const fields: ("contentHash" | "revision" | "dimensions")[] = [];
  if (current.contentHash !== recorded.contentHash) fields.push("contentHash");
  if (current.revision !== recorded.revision) fields.push("revision");
  if (current.width !== recorded.width || current.height !== recorded.height) fields.push("dimensions");
  return fields.length === 0 ? { status: "current" } : { status: "changed", fields };
}

/** Per-run budgets for iterative inspection. Counts are what the run has already spent. */
export interface InspectionBudget {
  maxPasses: number;
  maxPixels: number;
  maxSeconds: number;
}

export interface InspectionSpend {
  passes: number;
  pixels: number;
  seconds: number;
}

export type BudgetDecision =
  | { allowed: true }
  | { allowed: false; reason: "passes-exhausted" | "pixels-exhausted" | "time-exhausted" | "cancelled" };

/** Decides whether another inspection pass may start. Cancellation always wins. */
export function nextPassAllowed(
  budget: InspectionBudget,
  spent: InspectionSpend,
  nextPassPixels: number,
  cancelled: boolean,
): BudgetDecision {
  if (cancelled) return { allowed: false, reason: "cancelled" };
  if (spent.passes >= budget.maxPasses) return { allowed: false, reason: "passes-exhausted" };
  if (spent.seconds >= budget.maxSeconds) return { allowed: false, reason: "time-exhausted" };
  if (spent.pixels + nextPassPixels > budget.maxPixels) return { allowed: false, reason: "pixels-exhausted" };
  return { allowed: true };
}

/**
 * Status of an observation about a region. A text-only primary model may only report what a
 * labelled helper actually observed; unreadable or unobserved regions must stay explicit.
 */
export type RegionObservationStatus = "observed" | "unreadable" | "unobserved";

export interface RegionObservation {
  viewIdentityKey: string;
  box: SourceBox;
  status: RegionObservationStatus;
  /** Labelled helper that produced the observation, when one did. */
  helperLabel?: string;
}

/** Keeps only observations whose derived view still matches the current source identity. */
export function observationsForCurrentSource(
  observations: readonly RegionObservation[],
  validKeys: ReadonlySet<string>,
): { kept: RegionObservation[]; discarded: number } {
  const kept = observations.filter((observation) => validKeys.has(observation.viewIdentityKey));
  return { kept, discarded: observations.length - kept.length };
}
