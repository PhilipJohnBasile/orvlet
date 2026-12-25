import type { TraceContext } from "../tracing/tracer.js";

export interface ImageResizeRequest {
  data: Uint8Array;
  mediaType: string;
  maxDimension: number;
  trace?: TraceContext;
}

export interface ImageResizeResult {
  data: Uint8Array;
  mediaType: string;
  originalWidth?: number;
  originalHeight?: number;
  width?: number;
  height?: number;
  resized: boolean;
}

export type ImageProcessorErrorCode =
  | "empty"
  | "invalid_request"
  | "processing_failed"
  | "too_large"
  | "unsupported";

export interface ImageProcessorErrorDetails {
  code: ImageProcessorErrorCode;
  message: string;
  cause?: unknown;
}

export class ImageProcessorPortError extends Error {
  readonly code: ImageProcessorErrorCode;
  override readonly cause?: unknown;

  constructor(details: ImageProcessorErrorDetails) {
    super(details.message);
    this.name = "ImageProcessorPortError";
    this.code = details.code;
    this.cause = details.cause;
  }
}

export function createImageProcessorError(
  details: ImageProcessorErrorDetails,
): ImageProcessorPortError {
  return new ImageProcessorPortError(details);
}

export function isImageProcessorPortError(error: unknown): error is ImageProcessorPortError {
  return error instanceof ImageProcessorPortError;
}

export type ImageCompressionStrategy =
  | "original"
  | "preserve-format"
  | "png-optimized"
  | "png-quantized"
  | "resized"
  | "jpeg-quality"
  | "jpeg-fallback";

export interface ImagePrepareForModelRequest extends ImageResizeRequest {
  maxBase64Bytes: number;
  maxRawBytes: number;
  maxTokens?: number;
  tokenToBase64CharRatio?: number;
}

export interface ImagePrepareForModelResult extends ImageResizeResult {
  compressed: boolean;
  originalSizeBytes: number;
  strategy: ImageCompressionStrategy;
  transformedSizeBytes: number;
  /** Which implementation produced the result; absent means the jimp adapter (specs/native-image-helper-row2835.md). */
  processor?: "native-helper" | "jimp";
}

/**
 * One step of a source-bound inspection view (specs/iterative-image-inspection.md); the same shape
 * as `ImageTransform` in `@orvlet/shared/image-inspection`.
 */
export type ImageInspectionTransform =
  | { kind: "crop"; region: { x: number; y: number; width: number; height: number } }
  | { kind: "rotate"; quarterTurns: 1 | 2 | 3 }
  | { kind: "zoom"; factor: number };

export interface ImageInspectRequest {
  data: Uint8Array;
  mediaType: string;
  transforms: readonly ImageInspectionTransform[];
  /** Largest side and pixel count the derived view may have. */
  maxViewSide: number;
  maxViewPixels: number;
}

export type ImageInspectResult =
  | {
      ok: true;
      /** PNG of the derived view; every pixel copied from the source pixel the shared mapping names. */
      data: Uint8Array;
      mediaType: "image/png";
      sourceWidth: number;
      sourceHeight: number;
      width: number;
      height: number;
    }
  | { ok: false; reason: string; sourceWidth?: number; sourceHeight?: number };

export interface ImageProcessorPort {
  /** Derived view for InspectImage; absent on adapters without pixel access. */
  inspectImage?(
    request: ImageInspectRequest,
    options?: { signal?: AbortSignal },
  ): Promise<ImageInspectResult>;
  resizeToFit(
    request: ImageResizeRequest,
    options?: { signal?: AbortSignal },
  ): Promise<ImageResizeResult>;
  prepareForModel(
    request: ImagePrepareForModelRequest,
    options?: { signal?: AbortSignal },
  ): Promise<ImagePrepareForModelResult>;
}
