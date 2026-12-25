/**
 * Spatial and temporal reference conditioning for image and video generation or editing
 * (specs/media-conditioning-row1572.md): the closed vocabulary of controls, a model-specific
 * capability profile, a runtime-validated request with ordered reference assets, a validator that
 * refuses what a model cannot honour, and the retained-asset manifest.
 *
 * A profile only states what a route is known to accept. It never claims that a provider obeyed a
 * control: measurable compliance is `media-conditioning-compliance.ts`.
 */
import { z } from "zod";

export const MEDIA_CONDITIONING_KINDS = [
  "pose",
  "depth",
  "edges",
  "lineart",
  "mask",
  "subject-reference",
  "first-frame",
  "last-frame",
  "motion",
  "audio",
] as const;
export const mediaConditioningKindSchema = z.enum(MEDIA_CONDITIONING_KINDS);
export type MediaConditioningKind = z.infer<typeof mediaConditioningKindSchema>;

/** Which axis a control constrains. */
export type MediaConditioningAxis = "spatial" | "reference" | "temporal" | "audiovisual";
export const MEDIA_CONDITIONING_AXIS: Readonly<Record<MediaConditioningKind, MediaConditioningAxis>> = {
  pose: "spatial",
  depth: "spatial",
  edges: "spatial",
  lineart: "spatial",
  mask: "spatial",
  "subject-reference": "reference",
  "first-frame": "temporal",
  "last-frame": "temporal",
  motion: "temporal",
  audio: "audiovisual",
};

export const MEDIA_CONDITIONING_VARIANTS = ["generate", "edit", "inpaint"] as const;
export const mediaConditioningVariantSchema = z.enum(MEDIA_CONDITIONING_VARIANTS);
export type MediaConditioningVariant = z.infer<typeof mediaConditioningVariantSchema>;

export const mediaConditioningMediaTypeSchema = z.enum([
  "image/png",
  "image/jpeg",
  "image/webp",
  "video/mp4",
  "audio/wav",
  "audio/mpeg",
]);
export type MediaConditioningMediaType = z.infer<typeof mediaConditioningMediaTypeSchema>;

/** A reference asset. The bytes are held by the caller; the contract keeps identity and facts. */
export const mediaConditioningAssetSchema = z
  .object({
    assetId: z.string().trim().min(1).max(256),
    sha256: z.string().regex(/^[0-9a-f]{64}$/u),
    mediaType: mediaConditioningMediaTypeSchema,
    bytes: z.number().int().positive().max(512 * 1024 * 1024),
    width: z.number().int().positive().max(16384).optional(),
    height: z.number().int().positive().max(16384).optional(),
    durationMs: z.number().int().positive().max(3_600_000).optional(),
  })
  .strict();
export type MediaConditioningAsset = z.infer<typeof mediaConditioningAssetSchema>;

/** One control. Order in the request is the order the model receives and the order that is retained. */
export const mediaConditioningControlSchema = z
  .object({
    kind: mediaConditioningKindSchema,
    /** Absent only for a `motion` control named by `preset`. */
    asset: mediaConditioningAssetSchema.optional(),
    /** Strength or conditioning scale; the profile states the accepted range. */
    weight: z.number().finite().optional(),
    /** A named motion preset (`motion`). */
    preset: z.string().trim().min(1).max(64).optional(),
    /** Position in the output for temporal and audio controls, in milliseconds. */
    atMs: z.number().int().min(0).max(3_600_000).optional(),
  })
  .strict();
export type MediaConditioningControl = z.infer<typeof mediaConditioningControlSchema>;

export const mediaConditioningRequestSchema = z
  .object({
    profileId: z.string().trim().min(1).max(256),
    variant: mediaConditioningVariantSchema,
    width: z.number().int().positive().max(16384),
    height: z.number().int().positive().max(16384),
    /** Video only. */
    durationMs: z.number().int().positive().max(3_600_000).optional(),
    /** The image being edited (`edit`, `inpaint`). */
    source: mediaConditioningAssetSchema.optional(),
    controls: z.array(mediaConditioningControlSchema).max(32),
  })
  .strict();
export type MediaConditioningRequest = z.infer<typeof mediaConditioningRequestSchema>;

/** What one control kind accepts on one model. */
export interface MediaConditioningControlSpec {
  /** How many controls of this kind one request may carry. */
  readonly maxCount: number;
  readonly mediaTypes: readonly MediaConditioningMediaType[];
  readonly weight?: { readonly min: number; readonly max: number; readonly default?: number };
  /** `motion` presets the model names; absent means the kind takes an asset. */
  readonly presets?: readonly string[];
  /** The control needs these kinds in the same request. */
  readonly requires?: readonly MediaConditioningKind[];
  /** The control cannot be combined with these kinds. */
  readonly conflictsWith?: readonly MediaConditioningKind[];
  /** Limit the control to these variants (default: all the profile's variants). */
  readonly variants?: readonly MediaConditioningVariant[];
}

export interface MediaConditioningProfile {
  readonly profileId: string;
  readonly modelId: string;
  readonly route: "local" | "external";
  readonly output: "image" | "video";
  /** `declared` profiles come from a provider's or the user's configuration; the engine's own are `engine-catalog`. */
  readonly origin: "engine-catalog" | "declared";
  readonly variants: readonly MediaConditioningVariant[];
  readonly size: {
    readonly minSide: number;
    readonly maxSide: number;
    readonly multipleOf: number;
    readonly maxPixels?: number;
    /** When set, only these exact `WIDTHxHEIGHT` sizes are accepted. */
    readonly allowed?: readonly string[];
  };
  readonly maxDurationMs?: number;
  readonly maxControls: number;
  /** Controls of a kind outside this record are unsupported on the model. */
  readonly controls: Readonly<Partial<Record<MediaConditioningKind, MediaConditioningControlSpec>>>;
  /** Asset dimensions must equal the output size (spatial controls on diffusion backbones). */
  readonly spatialAssetsMatchOutput: boolean;
}

export type MediaConditioningIssueCode =
  | "unknown-profile"
  | "unsupported-variant"
  | "unsupported-size"
  | "unsupported-duration"
  | "unsupported-control"
  | "control-variant-mismatch"
  | "too-many-controls"
  | "too-many-of-kind"
  | "unsupported-media-type"
  | "missing-asset"
  | "unexpected-asset"
  | "missing-source"
  | "unexpected-source"
  | "asset-dimension-mismatch"
  | "weight-out-of-range"
  | "unsupported-preset"
  | "missing-required-control"
  | "conflicting-controls"
  | "position-out-of-range"
  | "missing-dimensions"
  | "duplicate-asset"
  | "malformed-request";

export interface MediaConditioningIssue {
  readonly code: MediaConditioningIssueCode;
  /** `controls[2]`, `size`, `source`, ... */
  readonly path: string;
  readonly message: string;
}

export type MediaConditioningValidation =
  | { readonly ok: true; readonly request: MediaConditioningRequest; readonly issues: readonly [] }
  | { readonly ok: false; readonly request?: MediaConditioningRequest; readonly issues: readonly MediaConditioningIssue[] };

const sizeText = (width: number, height: number): string => `${width}x${height}`;

/**
 * Checks a request against a profile. Every violation is reported (not only the first) and nothing is
 * dropped or coerced: an unsupported control, size, count or variant is a refusal.
 */
export function validateMediaConditioning(
  input: unknown,
  profile: MediaConditioningProfile | undefined,
): MediaConditioningValidation {
  const parsed = mediaConditioningRequestSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      issues: parsed.error.issues.map((issue) => ({
        code: "malformed-request",
        path: issue.path.join(".") || "request",
        message: `Malformed conditioning request: ${issue.message}`,
      })),
    };
  }
  const request = parsed.data;
  if (!profile || profile.profileId !== request.profileId) {
    return {
      ok: false,
      request,
      issues: [{ code: "unknown-profile", path: "profileId", message: `No capability profile "${request.profileId}" is available for this route.` }],
    };
  }
  const issues: MediaConditioningIssue[] = [];
  const add = (code: MediaConditioningIssueCode, path: string, message: string): void => {
    issues.push({ code, path, message });
  };

  if (!profile.variants.includes(request.variant)) {
    add("unsupported-variant", "variant", `${profile.modelId} does not support "${request.variant}" (supported: ${profile.variants.join(", ")}).`);
  }
  const { size } = profile;
  const sides = [request.width, request.height];
  const sideOk = sides.every((side) => side >= size.minSide && side <= size.maxSide && side % size.multipleOf === 0);
  const pixelsOk = size.maxPixels === undefined || request.width * request.height <= size.maxPixels;
  const listed = size.allowed === undefined || size.allowed.includes(sizeText(request.width, request.height));
  if (!sideOk || !pixelsOk || !listed) {
    add(
      "unsupported-size",
      "size",
      `${sizeText(request.width, request.height)} is not accepted by ${profile.modelId}` +
        (size.allowed ? ` (allowed: ${size.allowed.join(", ")}).` : ` (each side ${size.minSide}-${size.maxSide}, a multiple of ${size.multipleOf}).`),
    );
  }
  if (profile.output === "video") {
    if (request.durationMs === undefined || (profile.maxDurationMs !== undefined && request.durationMs > profile.maxDurationMs)) {
      add("unsupported-duration", "durationMs", `A ${profile.modelId} video needs a duration of at most ${profile.maxDurationMs ?? "its limit"} ms.`);
    }
  } else if (request.durationMs !== undefined) {
    add("unsupported-duration", "durationMs", `${profile.modelId} produces images; a duration is not accepted.`);
  }

  const editing = request.variant !== "generate";
  if (editing && !request.source) add("missing-source", "source", `A ${request.variant} request needs the source image.`);
  if (!editing && request.source) add("unexpected-source", "source", "A generate request takes no source image; use edit or inpaint.");
  if (request.source && request.source.mediaType.startsWith("image/") === false) {
    add("unsupported-media-type", "source", "The edit source must be an image.");
  }

  if (request.controls.length > profile.maxControls) {
    add("too-many-controls", "controls", `${request.controls.length} controls exceed the ${profile.maxControls} ${profile.modelId} accepts together.`);
  }
  const counts = new Map<MediaConditioningKind, number>();
  const seenAssets = new Map<string, number>();
  request.controls.forEach((control, index) => {
    const path = `controls[${index}]`;
    const spec = profile.controls[control.kind];
    if (!spec) {
      add("unsupported-control", path, `${profile.modelId} does not support ${control.kind} conditioning.`);
      return;
    }
    const total = (counts.get(control.kind) ?? 0) + 1;
    counts.set(control.kind, total);
    if (total === spec.maxCount + 1) {
      add("too-many-of-kind", path, `${profile.modelId} accepts at most ${spec.maxCount} ${control.kind} control${spec.maxCount === 1 ? "" : "s"}.`);
    }
    const variants = spec.variants ?? profile.variants;
    if (!variants.includes(request.variant)) {
      add("control-variant-mismatch", path, `${control.kind} cannot be used with a ${request.variant} request on ${profile.modelId}.`);
    }
    if (spec.presets) {
      if (!control.preset || !spec.presets.includes(control.preset)) {
        add("unsupported-preset", path, `${control.kind} needs one of: ${spec.presets.join(", ")}.`);
      }
      if (control.asset) add("unexpected-asset", path, `${control.kind} is chosen by preset and takes no asset.`);
    } else {
      if (control.preset) add("unsupported-preset", path, `${control.kind} takes an asset, not a preset.`);
      if (!control.asset) add("missing-asset", path, `${control.kind} needs a reference asset.`);
    }
    const asset = control.asset;
    if (asset) {
      if (!spec.mediaTypes.includes(asset.mediaType)) {
        add("unsupported-media-type", path, `${control.kind} accepts ${spec.mediaTypes.join(", ")}, not ${asset.mediaType}.`);
      }
      const previous = seenAssets.get(`${control.kind}:${asset.sha256}`);
      if (previous !== undefined) add("duplicate-asset", path, `The same ${control.kind} asset is already supplied at controls[${previous}].`);
      else seenAssets.set(`${control.kind}:${asset.sha256}`, index);
      const imageLike = asset.mediaType.startsWith("image/");
      if (imageLike && (asset.width === undefined || asset.height === undefined)) {
        add("missing-dimensions", path, `${control.kind} image dimensions are needed to validate it.`);
      } else if (
        imageLike &&
        profile.spatialAssetsMatchOutput &&
        MEDIA_CONDITIONING_AXIS[control.kind] === "spatial" &&
        (asset.width !== request.width || asset.height !== request.height)
      ) {
        add(
          "asset-dimension-mismatch",
          path,
          `${control.kind} is ${asset.width}x${asset.height} but the output is ${request.width}x${request.height}; resize it first.`,
        );
      }
    }
    if (control.weight !== undefined) {
      const range = spec.weight;
      if (!range || control.weight < range.min || control.weight > range.max) {
        add(
          "weight-out-of-range",
          path,
          range ? `${control.kind} strength must be ${range.min}-${range.max}.` : `${control.kind} takes no strength.`,
        );
      }
    }
    if (control.atMs !== undefined) {
      const temporal = MEDIA_CONDITIONING_AXIS[control.kind] === "temporal" || control.kind === "audio";
      if (!temporal || profile.output !== "video" || (request.durationMs !== undefined && control.atMs > request.durationMs)) {
        add("position-out-of-range", path, `${control.kind} cannot be placed at ${control.atMs} ms in this request.`);
      }
    }
  });
  for (const [kind, spec] of Object.entries(profile.controls) as [MediaConditioningKind, MediaConditioningControlSpec][]) {
    if (!counts.has(kind)) continue;
    for (const needed of spec.requires ?? []) {
      if (!counts.has(needed)) add("missing-required-control", "controls", `${kind} needs a ${needed} control in the same request.`);
    }
    for (const other of spec.conflictsWith ?? []) {
      if (counts.has(other)) add("conflicting-controls", "controls", `${kind} cannot be combined with ${other} on ${profile.modelId}.`);
    }
  }
  return issues.length === 0 ? { ok: true, request, issues: [] } : { ok: false, request, issues };
}

/** One retained reference, in request order. */
export interface RetainedConditioningAsset {
  readonly ordinal: number;
  readonly role: "source" | MediaConditioningKind;
  readonly asset?: MediaConditioningAsset;
  readonly weight?: number;
  readonly preset?: string;
  readonly atMs?: number;
}

export interface MediaConditioningManifest {
  readonly schema: "orvlet.media-conditioning/1";
  readonly profileId: string;
  readonly modelId: string;
  readonly route: "local" | "external";
  readonly variant: MediaConditioningVariant;
  readonly width: number;
  readonly height: number;
  readonly durationMs?: number;
  readonly assets: readonly RetainedConditioningAsset[];
}

/** The ordered record of exactly what a validated request asked for. */
export function buildMediaConditioningManifest(
  request: MediaConditioningRequest,
  profile: MediaConditioningProfile,
): MediaConditioningManifest {
  const assets: RetainedConditioningAsset[] = [];
  if (request.source) assets.push({ ordinal: 0, role: "source", asset: request.source });
  for (const control of request.controls) {
    assets.push({
      ordinal: assets.length,
      role: control.kind,
      ...(control.asset ? { asset: control.asset } : {}),
      ...(control.weight !== undefined ? { weight: control.weight } : {}),
      ...(control.preset !== undefined ? { preset: control.preset } : {}),
      ...(control.atMs !== undefined ? { atMs: control.atMs } : {}),
    });
  }
  return {
    schema: "orvlet.media-conditioning/1",
    profileId: profile.profileId,
    modelId: profile.modelId,
    route: profile.route,
    variant: request.variant,
    width: request.width,
    height: request.height,
    ...(request.durationMs !== undefined ? { durationMs: request.durationMs } : {}),
    assets,
  };
}

/** Capability facts the Orvlet Engine's image catalog reports for one local image model. */
export interface LocalEngineImageFacts {
  readonly modelId: string;
  /** `stable-diffusion` UNet families take ControlNets and edits; others take neither. */
  readonly family: "stable-diffusion" | "other";
  /** Condition types of the compatible local ControlNets (`image-control-<type>` capabilities). */
  readonly controlTypes: readonly ("canny" | "lineart" | "depth" | "pose")[];
  readonly editing: boolean;
}

/**
 * The profile of a local engine image model. It states only what specs/orvlet-engine-controlnet-row1282-v153.md
 * and specs/orvlet-engine-image-editing.md implement: one ControlNet of canny, line art, depth or pose at 0-2
 * strength, a control never combined with an edit, a mask only with a source image.
 */
export function localEngineImageProfile(facts: LocalEngineImageFacts): MediaConditioningProfile {
  const image = ["image/png"] as const;
  const controls: Partial<Record<MediaConditioningKind, MediaConditioningControlSpec>> = {};
  if (facts.family === "stable-diffusion") {
    const spatial: MediaConditioningControlSpec = {
      maxCount: 1,
      mediaTypes: image,
      weight: { min: 0, max: 2, default: 1 },
      variants: ["generate"],
      conflictsWith: ["mask"],
    };
    if (facts.controlTypes.includes("canny")) controls.edges = spatial;
    if (facts.controlTypes.includes("lineart")) controls.lineart = spatial;
    if (facts.controlTypes.includes("depth")) controls.depth = spatial;
    if (facts.controlTypes.includes("pose")) controls.pose = spatial;
    if (facts.editing) controls.mask = { maxCount: 1, mediaTypes: image, variants: ["inpaint"] };
  }
  return {
    profileId: `local:${facts.modelId}`,
    modelId: facts.modelId,
    route: "local",
    output: "image",
    origin: "engine-catalog",
    variants: facts.family === "stable-diffusion" && facts.editing ? ["generate", "edit", "inpaint"] : ["generate"],
    size: { minSide: 256, maxSide: 2048, multipleOf: 8, maxPixels: 2048 * 2048 },
    maxControls: 1,
    controls,
    spatialAssetsMatchOutput: true,
  };
}
