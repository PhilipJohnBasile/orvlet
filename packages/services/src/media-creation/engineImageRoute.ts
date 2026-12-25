// The local image route: this Mac's Orvlet Engine (specs/orvlet-engine-images.md) as a media job route.
// An optional ControlNet condition comes from the first input asset with the `controlType` setting
// (specs/media-conditioning-row1572.md); the engine validates the pair itself.
import { engineImageControlTypeSchema, isPngBytes } from "@orvlet/shared";
import type { OrvletEngineMediaService } from "../model-provider/orvletEngineMedia.js";
import { MediaRouteInterruptedError, isLocalConnectionLoss, type LocalMediaRoute } from "./mediaCreationTypes.js";

export const ENGINE_IMAGE_ROUTE_ID = "local:orvlet-engine-image";

export function createEngineImageRoute(options: {
  media: Pick<OrvletEngineMediaService, "generateImage">;
  model: string;
  revision?: string;
  /** Whether the engine lists ControlNets for this model; input assets are then control images. */
  control?: boolean;
}): LocalMediaRoute {
  return {
    capabilities: {
      routeId: ENGINE_IMAGE_ROUTE_ID,
      kind: "local",
      provider: "Orvlet Engine (this Mac)",
      model: options.model,
      ...(options.revision ? { revision: options.revision } : {}),
      modalities: { image: { maxCount: 4, acceptsInputAssets: options.control === true } },
    },
    async run({ request, signal }) {
      const size = request.settings?.size;
      const steps = request.settings?.steps;
      const seed = request.settings?.seed;
      const controlAsset = request.inputAssets?.[0];
      let control: { png: string; type: ReturnType<typeof engineImageControlTypeSchema.parse>; model?: string; scale?: number } | undefined;
      if (controlAsset) {
        const type = engineImageControlTypeSchema.safeParse(request.settings?.controlType);
        if (!type.success) throw new Error("A control image needs the controlType setting (canny, lineart, depth or pose).");
        if (!isPngBytes(controlAsset.bytes)) throw new Error("The control image must be a PNG.");
        const scale = request.settings?.controlScale;
        const model = request.settings?.controlModel;
        control = {
          png: Buffer.from(controlAsset.bytes).toString("base64"),
          type: type.data,
          ...(typeof model === "string" && model ? { model } : {}),
          ...(typeof scale === "number" ? { scale } : {}),
        };
      }
      const result = await options.media.generateImage({
        prompt: request.prompt,
        ...(typeof size === "string" ? { size } : {}),
        ...(typeof steps === "number" ? { steps } : {}),
        ...(typeof seed === "number" ? { seed } : {}),
        ...(control ? { control } : {}),
        count: request.count ?? 1,
        responseFormat: "b64_json",
        signal,
      }).catch((error: unknown) => {
        if (isLocalConnectionLoss(error)) throw new MediaRouteInterruptedError("The Orvlet Engine stopped during the run (the app was quitting or the engine ended).");
        throw error;
      });
      return result.images.flatMap((image, index) =>
        image.png ? [{ bytes: image.png, mime: "image/png", fileName: `image-${index + 1}-seed-${image.seed}.png` }] : [],
      );
    },
  };
}
