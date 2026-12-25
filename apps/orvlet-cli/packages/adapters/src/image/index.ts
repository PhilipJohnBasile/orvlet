import {
  type ImagePrepareForModelRequest,
  type ImagePrepareForModelResult,
  type ImageProcessorPort,
  type ImageInspectRequest,
  type ImageInspectResult,
  type ImageResizeRequest,
  type ImageResizeResult,
} from "@orvlet/contracts";
export { BackgroundNotUniformError, removeUniformBackground } from "./background-removal.js";
export { decodeBitmap, encodeBitmap, encodePngRgba, resizeBitmapBicubic, scaleToFitBitmap, type BitmapImage } from "./bitmap-codec.js";
import { decodeBitmap, encodeBitmap, scaleToFitBitmap } from "./bitmap-codec.js";
import { prepareJimpImageForModel } from "./jimp-compression.js";
import { inspectJimpImage } from "./jimp-inspection.js";
import { jimpOutputMediaType, throwIfAborted } from "./jimp-media.js";

export { IMAGE_HELPER_PATH_ENV, removeBackgroundWithHelper, resolveImageHelperPath } from "./native-image-helper.js";
export { createNativeImageProcessorAdapter } from "./native-processor.js";
import { removeUniformBackground as removeUniformBackgroundFallback } from "./background-removal.js";
import { removeBackgroundWithHelper, resolveImageHelperPath } from "./native-image-helper.js";
import { createNativeImageProcessorAdapter } from "./native-processor.js";

/**
 * The image processor the runtime uses: the native macOS helper (ImageIO + vImage) when ORVLET_IMAGE_HELPER_PATH
 * names an executable one, otherwise Orvlet's first-party zero-dependency bitmap codec (Node zlib PNG + macOS ImageIO).
 */
export function createImageProcessorAdapter(options: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform } = {}): ImageProcessorPort {
  const fallback = createJimpImageProcessorAdapter();
  const helperPath = resolveImageHelperPath(options.env ?? process.env, options.platform ?? process.platform);
  return helperPath ? createNativeImageProcessorAdapter({ helperPath, fallback }) : fallback;
}

/** Transparent background: Vision foreground cut-out when the helper is there, else the uniform-background removal. */
export async function removeBackground(png: Uint8Array, options: { env?: NodeJS.ProcessEnv; signal?: AbortSignal } = {}): Promise<Uint8Array> {
  const helperPath = resolveImageHelperPath(options.env ?? process.env);
  const cutOut = await removeBackgroundWithHelper(png, helperPath, options.signal ? { signal: options.signal } : {});
  return cutOut ?? removeUniformBackgroundFallback(png);
}

export function createJimpImageProcessorAdapter(): ImageProcessorPort {
  return new NativeBitmapImageProcessorAdapter();
}

class NativeBitmapImageProcessorAdapter implements ImageProcessorPort {
  inspectImage(request: ImageInspectRequest, options: { signal?: AbortSignal } = {}): Promise<ImageInspectResult> {
    return inspectJimpImage(request, options);
  }

  async resizeToFit(
    request: ImageResizeRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<ImageResizeResult> {
    throwIfAborted(options.signal);
    if (!Number.isFinite(request.maxDimension) || request.maxDimension <= 0) {
      throw new Error("Image resize maxDimension must be a positive finite number");
    }

    const input = Buffer.from(request.data);
    if (request.mediaType === "image/webp") {
      return {
        data: input,
        mediaType: request.mediaType,
        resized: false,
      };
    }

    const image = await decodeBitmap(input);
    throwIfAborted(options.signal);

    const originalWidth = image.width;
    const originalHeight = image.height;
    if (originalWidth <= request.maxDimension && originalHeight <= request.maxDimension) {
      return {
        data: input,
        mediaType: request.mediaType,
        originalWidth,
        originalHeight,
        width: originalWidth,
        height: originalHeight,
        resized: false,
      };
    }

    const scaled = scaleToFitBitmap(image, request.maxDimension);
    throwIfAborted(options.signal);

    const outputMediaType = jimpOutputMediaType(request.mediaType, image.mime);
    const data = await encodeBitmap(scaled, outputMediaType);
    throwIfAborted(options.signal);

    return {
      data,
      mediaType: outputMediaType,
      originalWidth,
      originalHeight,
      width: scaled.width,
      height: scaled.height,
      resized: true,
    };
  }

  prepareForModel(
    request: ImagePrepareForModelRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<ImagePrepareForModelResult> {
    return prepareJimpImageForModel(request, options);
  }
}
