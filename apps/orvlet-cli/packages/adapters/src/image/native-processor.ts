// ImageProcessorPort backed by the native image helper (ImageIO + vImage), with jimp as the fallback
// (specs/native-image-helper-row2835.md). The helper's answer is re-checked against the request's limits here;
// an answer that breaks them is discarded and jimp produces the result, so the limits cannot be loosened.
import {
  createImageProcessorError,
  type ImageInspectRequest,
  type ImageInspectResult,
  type ImagePrepareForModelRequest,
  type ImagePrepareForModelResult,
  type ImageProcessorPort,
  type ImageResizeRequest,
  type ImageResizeResult,
} from "@orvlet/contracts";
import { createImageBudget, fitsImageBudget, validatePrepareRequest } from "./image-budget.js";
import { throwIfAborted } from "./jimp-media.js";
import { type NativeImageAnswer, parseImageAnswer, runImageHelper } from "./native-image-helper.js";

const NATIVE_MEDIA_TYPES = new Set(["image/png", "image/jpeg", "image/jpg", "image/gif"]);

function isNativeCandidate(data: Uint8Array, mediaType: string): boolean {
  if (data.byteLength === 0) return false;
  return NATIVE_MEDIA_TYPES.has(mediaType.toLowerCase());
}

export function createNativeImageProcessorAdapter(options: {
  helperPath: string;
  fallback: ImageProcessorPort;
  onFallback?: (reason: string) => void;
}): ImageProcessorPort {
  const { helperPath, fallback } = options;
  const noteFallback = (reason: string) => options.onFallback?.(reason);
  return {
    inspectImage(request: ImageInspectRequest, opts: { signal?: AbortSignal } = {}): Promise<ImageInspectResult> {
      if (!fallback.inspectImage) throw new Error("Image inspection is not available");
      return fallback.inspectImage(request, opts);
    },

    async resizeToFit(request: ImageResizeRequest, opts: { signal?: AbortSignal } = {}): Promise<ImageResizeResult> {
      throwIfAborted(opts.signal);
      if (!Number.isFinite(request.maxDimension) || request.maxDimension <= 0) return fallback.resizeToFit(request, opts);
      if (!isNativeCandidate(request.data, request.mediaType)) return fallback.resizeToFit(request, opts);
      let answer: NativeImageAnswer;
      try {
        const line = await runImageHelper(
          helperPath,
          { op: "resize", data: Buffer.from(request.data).toString("base64"), mediaType: request.mediaType, maxDimension: request.maxDimension },
          opts,
        );
        answer = parseImageAnswer(line);
      } catch (error) {
        throwIfAborted(opts.signal);
        noteFallback(error instanceof Error ? error.message : String(error));
        return fallback.resizeToFit(request, opts);
      }
      if (answer.width > request.maxDimension || answer.height > request.maxDimension) {
        noteFallback("The helper exceeded maxDimension");
        return fallback.resizeToFit(request, opts);
      }
      return {
        data: answer.resized ? answer.data : Buffer.from(request.data),
        mediaType: answer.mediaType,
        originalWidth: answer.originalWidth,
        originalHeight: answer.originalHeight,
        width: answer.width,
        height: answer.height,
        resized: answer.resized,
      };
    },

    async prepareForModel(request: ImagePrepareForModelRequest, opts: { signal?: AbortSignal } = {}): Promise<ImagePrepareForModelResult> {
      throwIfAborted(opts.signal);
      validatePrepareRequest(request);
      if (request.data.byteLength === 0) {
        throw createImageProcessorError({ code: "empty", message: "Image file is empty (0 bytes)" });
      }
      if (!isNativeCandidate(request.data, request.mediaType)) return fallback.prepareForModel(request, opts);
      let answer: NativeImageAnswer;
      try {
        const line = await runImageHelper(
          helperPath,
          {
            op: "prepare",
            data: Buffer.from(request.data).toString("base64"),
            mediaType: request.mediaType,
            maxDimension: request.maxDimension,
            maxBase64Bytes: request.maxBase64Bytes,
            maxRawBytes: request.maxRawBytes,
            ...(request.maxTokens !== undefined ? { maxTokens: request.maxTokens } : {}),
            ...(request.tokenToBase64CharRatio !== undefined ? { tokenToBase64CharRatio: request.tokenToBase64CharRatio } : {}),
          },
          opts,
        );
        answer = parseImageAnswer(line);
      } catch (error) {
        throwIfAborted(opts.signal);
        noteFallback(error instanceof Error ? error.message : String(error));
        return fallback.prepareForModel(request, opts);
      }
      const budget = createImageBudget(request);
      const unchanged = answer.strategy === "original";
      const withinDimension = unchanged || (answer.width <= request.maxDimension && answer.height <= request.maxDimension);
      if (!fitsImageBudget(answer.data, budget) || !withinDimension) {
        noteFallback("The helper answer broke the requested limits");
        return fallback.prepareForModel(request, opts);
      }
      return {
        data: unchanged ? Buffer.from(request.data) : answer.data,
        mediaType: answer.mediaType,
        originalHeight: answer.originalHeight,
        originalSizeBytes: answer.originalSizeBytes,
        originalWidth: answer.originalWidth,
        height: answer.height,
        width: answer.width,
        resized: answer.resized,
        compressed: answer.compressed,
        strategy: answer.strategy as ImagePrepareForModelResult["strategy"],
        transformedSizeBytes: answer.transformedSizeBytes,
        processor: "native-helper",
      };
    },
  };
}
