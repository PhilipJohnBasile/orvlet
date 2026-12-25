/**
 * The conditioning contract (specs/media-conditioning-row1572.md) applied to one Orvlet Engine image
 * request, as the Images panel (Main) and the GenerateImage tool (Local Host) send it: capability
 * facts from the engine's own catalog, the request in contract form, and its validation. Pure; the
 * caller supplies asset hashes and sizes.
 */
import { pngDimensions, readEngineImageOptions } from "./engine-image-options.js";
import type { EngineImageControlType } from "./engine-images.js";
import {
  buildMediaConditioningManifest,
  localEngineImageProfile,
  validateMediaConditioning,
  type LocalEngineImageFacts,
  type MediaConditioningAsset,
  type MediaConditioningKind,
  type MediaConditioningManifest,
  type MediaConditioningProfile,
  type MediaConditioningRequest,
  type MediaConditioningValidation,
} from "./media-conditioning.js";

/** The contract kind of each engine ControlNet condition. */
export const ENGINE_CONTROL_KIND: Readonly<Record<EngineImageControlType, MediaConditioningKind>> = {
  canny: "edges",
  lineart: "lineart",
  depth: "depth",
  pose: "pose",
};

interface CatalogEntry {
  readonly id: string;
  readonly kind?: string;
  readonly capabilities?: readonly string[] | null;
  readonly imageOptions?: unknown;
}

/** Facts of the image model from the engine catalog; ControlNets come from `image-control-<type>` entries. */
export function engineImageConditioningFacts(modelId: string, catalog: readonly CatalogEntry[]): LocalEngineImageFacts {
  const entry = catalog.find((candidate) => candidate.id === modelId);
  const options = readEngineImageOptions(entry);
  const controlTypes = new Set<"canny" | "lineart" | "depth" | "pose">();
  for (const candidate of catalog) {
    for (const capability of candidate.capabilities ?? []) {
      const type = capability.startsWith("image-control-") ? capability.slice("image-control-".length) : "";
      if (type === "canny" || type === "lineart" || type === "depth" || type === "pose") controlTypes.add(type);
    }
  }
  return {
    modelId,
    // The engine reports `control: true` only for UNet families that take a ControlNet.
    family: options?.control ? "stable-diffusion" : "other",
    controlTypes: options?.control ? [...controlTypes] : [],
    editing: options?.editing === true,
  };
}

/** An asset of the request from its bytes' facts. */
export function pngConditioningAsset(assetId: string, bytes: Uint8Array, sha256: string): MediaConditioningAsset {
  const size = pngDimensions(bytes);
  return {
    assetId,
    sha256,
    mediaType: "image/png",
    bytes: bytes.byteLength,
    ...(size ? { width: size.width, height: size.height } : {}),
  };
}

export interface EngineConditioningInput {
  readonly facts: LocalEngineImageFacts;
  /** The requested `WIDTHxHEIGHT`, else the model's native size from the catalog. */
  readonly width: number;
  readonly height: number;
  readonly source?: MediaConditioningAsset;
  readonly mask?: MediaConditioningAsset;
  readonly control?: { readonly type: EngineImageControlType; readonly asset: MediaConditioningAsset; readonly scale?: number };
}

export interface EngineConditioningCheck {
  readonly profile: MediaConditioningProfile;
  readonly request: MediaConditioningRequest;
  readonly validation: MediaConditioningValidation;
  /** Present when the request is valid: the ordered record to retain with the assets. */
  readonly manifest?: MediaConditioningManifest;
}

export function checkEngineImageConditioning(input: EngineConditioningInput): EngineConditioningCheck {
  const profile = localEngineImageProfile(input.facts);
  const request: MediaConditioningRequest = {
    profileId: profile.profileId,
    variant: input.source ? (input.mask ? "inpaint" : "edit") : "generate",
    width: input.width,
    height: input.height,
    ...(input.source ? { source: input.source } : {}),
    controls: [
      ...(input.mask ? [{ kind: "mask" as const, asset: input.mask }] : []),
      ...(input.control
        ? [{ kind: ENGINE_CONTROL_KIND[input.control.type], asset: input.control.asset, ...(input.control.scale !== undefined ? { weight: input.control.scale } : {}) }]
        : []),
    ],
  };
  const validation = validateMediaConditioning(request, profile);
  return {
    profile,
    request,
    validation,
    ...(validation.ok ? { manifest: buildMediaConditioningManifest(validation.request, profile) } : {}),
  };
}

/** The output size of a request: `WIDTHxHEIGHT`, else the catalog's native size, else undefined. */
export function engineRequestSize(size: string | undefined, modelId: string, catalog: readonly CatalogEntry[]): { width: number; height: number } | undefined {
  const match = size ? /^(\d{1,5})x(\d{1,5})$/u.exec(size) : null;
  if (match) return { width: Number(match[1]), height: Number(match[2]) };
  const options = readEngineImageOptions(catalog.find((entry) => entry.id === modelId));
  return options ? { width: options.nativeWidth, height: options.nativeHeight } : undefined;
}

/** One line per issue, for a refusal message. */
export function describeConditioningIssues(validation: MediaConditioningValidation): string {
  return validation.ok ? "" : validation.issues.map((issue) => `${issue.code} (${issue.path}): ${issue.message}`).join("; ");
}
