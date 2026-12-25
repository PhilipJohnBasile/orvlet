/**
 * The Host side of the GenerateImage agent tool (specs/orvlet-engine-images.md and
 * specs/orvlet-engine-image-editing.md): one image from this Mac's Orvlet Engine with the image
 * model chosen in settings, returned as a PNG. A request may carry a source PNG, an optional mask
 * and a strength for a local edit. The agent writes the file into its workspace under its own Write
 * permission; nothing is written here.
 */
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import type { OrvletGenerateImageRequestParams, OrvletGenerateImageResponse, OrvletWorkspaceRef } from "@orvlet/shared";
import { type EngineImageControlType, isPngBytes } from "@orvlet/shared/engine-images";
import {
  checkEngineImageConditioning,
  describeConditioningIssues,
  engineImageConditioningFacts,
  engineRequestSize,
  pngConditioningAsset,
} from "@orvlet/shared/media-conditioning-engine";
import { retainMediaConditioning } from "./mediaConditioningRetention.js";
import type { OrvletEngineMediaService } from "./orvletEngineMedia.js";

/** The engine catalog entries the conditioning contract reads (specs/media-conditioning-row1572.md). */
export interface EngineCatalogEntryFacts {
  readonly id: string;
  readonly kind?: string;
  readonly capabilities?: readonly string[] | null;
  readonly imageOptions?: unknown;
}

export interface ImageConditioningOptions {
  /** The engine's model catalog (ControlNets included). */
  catalog: () => Promise<readonly EngineCatalogEntryFacts[]>;
  /** Folder under which each conditioned request's assets and manifest are retained. */
  retainRoot: () => string;
}

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/**
 * Validates a conditioned request (a control, source or mask) against the model's capability profile
 * built from the engine catalog, and returns the retention step to run after a successful image.
 */
export async function admitImageConditioning(
  conditioning: ImageConditioningOptions,
  modelId: string,
  request: { size?: string; sourcePng?: string; maskPng?: string; control?: { png: string; type: EngineImageControlType; scale?: number } },
): Promise<{ ok: false; message: string } | { ok: true; retain?: () => Promise<{ profileId: string; manifestPath: string }> }> {
  if (!request.control && !request.sourcePng && !request.maskPng) return { ok: true };
  const catalog = await conditioning.catalog();
  const size = engineRequestSize(request.size, modelId, catalog);
  if (!size) return { ok: true };
  const bytes = new Map<string, Uint8Array>();
  const asset = (id: string, base64: string) => {
    const data = new Uint8Array(Buffer.from(base64, "base64"));
    bytes.set(id, data);
    return pngConditioningAsset(id, data, sha256(data));
  };
  const check = checkEngineImageConditioning({
    facts: engineImageConditioningFacts(modelId, catalog),
    width: size.width,
    height: size.height,
    ...(request.sourcePng ? { source: asset("source", request.sourcePng) } : {}),
    ...(request.maskPng ? { mask: asset("mask", request.maskPng) } : {}),
    ...(request.control
      ? { control: { type: request.control.type, asset: asset("control", request.control.png), ...(request.control.scale !== undefined ? { scale: request.control.scale } : {}) } }
      : {}),
  });
  if (!check.validation.ok || !check.manifest) {
    return { ok: false, message: `${modelId} cannot take this conditioning: ${describeConditioningIssues(check.validation)}` };
  }
  const manifest = check.manifest;
  return {
    ok: true,
    retain: async () => {
      const retained = await retainMediaConditioning(join(conditioning.retainRoot(), randomUUID()), manifest, (id) => bytes.get(id));
      return { profileId: manifest.profileId, manifestPath: retained.manifestPath };
    },
  };
}

export interface AgentImageRequest {
  workspace: OrvletWorkspaceRef;
  prompt: string;
  size?: string;
  steps?: number;
  seed?: number;
  /** Base64 PNG source the agent read after its Read permission; present only for an edit. */
  sourcePng?: string;
  /** Base64 PNG mask (white areas change); requires `sourcePng`. */
  maskPng?: string;
  /** Edit strength in (0, 1]; requires `sourcePng`. */
  strength?: number;
  /** A ControlNet condition from a Read-approved PNG; never combined with `sourcePng`. */
  control?: { png: string; type: EngineImageControlType; model?: string; scale?: number };
  signal: AbortSignal;
}

/**
 * The Host request for validated `interaction/generateImage` params. Every edit field is carried
 * through: dropping `sourcePng` would silently turn an edit into an unrelated new image.
 */
export function agentImageRequestFromParams(
  params: OrvletGenerateImageRequestParams,
  workspace: OrvletWorkspaceRef,
  signal: AbortSignal,
): AgentImageRequest {
  return {
    workspace,
    prompt: params.prompt,
    ...(params.size ? { size: params.size } : {}),
    ...(params.steps !== undefined ? { steps: params.steps } : {}),
    ...(params.seed !== undefined ? { seed: params.seed } : {}),
    ...(params.sourcePng ? { sourcePng: params.sourcePng } : {}),
    ...(params.maskPng ? { maskPng: params.maskPng } : {}),
    ...(params.strength !== undefined ? { strength: params.strength } : {}),
    ...(params.controlPng && params.controlType
      ? {
          control: {
            png: params.controlPng,
            type: params.controlType,
            ...(params.controlModel !== undefined ? { model: params.controlModel } : {}),
            ...(params.controlScale !== undefined ? { scale: params.controlScale } : {}),
          },
        }
      : {}),
    signal,
  };
}

export function createAgentImageGenerator(
  media: Pick<OrvletEngineMediaService, "generateImage">,
  chosenModel: () => Promise<string | undefined>,
  conditioning?: ImageConditioningOptions,
): (request: AgentImageRequest) => Promise<OrvletGenerateImageResponse> {
  return async (request) => {
    const model = (await chosenModel())?.trim();
    if (!model) {
      return {
        ok: false,
        errorMessage: "No image model is chosen. The user can choose one in Settings → Model library → Use for images.",
      };
    }
    if ((request.maskPng || request.strength !== undefined) && !request.sourcePng) {
      return { ok: false, errorMessage: "A mask or strength needs a source image to edit." };
    }
    if (request.control && request.sourcePng) {
      return { ok: false, errorMessage: "A control image cannot be combined with a source image edit." };
    }
    const admitted: Awaited<ReturnType<typeof admitImageConditioning>> = conditioning ? await admitImageConditioning(conditioning, model, request) : { ok: true };
    if (!admitted.ok) return { ok: false, errorMessage: admitted.message };
    const result = await media.generateImage({
      prompt: request.prompt,
      ...(request.size ? { size: request.size } : {}),
      ...(request.steps !== undefined ? { steps: request.steps } : {}),
      ...(request.seed !== undefined ? { seed: request.seed } : {}),
      ...(request.sourcePng ? { sourcePng: request.sourcePng } : {}),
      ...(request.maskPng ? { maskPng: request.maskPng } : {}),
      ...(request.strength !== undefined ? { strength: request.strength } : {}),
      ...(request.control ? { control: request.control } : {}),
      count: 1,
      responseFormat: "b64_json",
      signal: request.signal,
    });
    const image = result.images[0];
    if (!image?.png || !isPngBytes(image.png)) {
      return { ok: false, errorMessage: "The Orvlet Engine returned no PNG image." };
    }
    return {
      ok: true,
      png: Buffer.from(image.png).toString("base64"),
      width: result.width,
      height: result.height,
      seed: image.seed,
      steps: result.steps,
      model: result.model,
      seconds: result.seconds,
      ...(result.control ? { control: result.control } : {}),
      ...(admitted.ok && admitted.retain ? { conditioning: await admitted.retain() } : {}),
    };
  };
}
