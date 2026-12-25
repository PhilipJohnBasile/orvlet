import {
  createImageProcessorError,
  type ImageCompressionStrategy,
  type ImagePrepareForModelRequest,
  type ImagePrepareForModelResult,
} from "@orvlet/contracts";
import {
  decodeBitmap,
  encodeBitmap,
  encodePngRgba,
  scaleToFitBitmap,
  type BitmapImage,
} from "./bitmap-codec.js";
import {
  BITMAP_MIME,
  detectImageMediaType,
  jimpOutputMediaType,
  normalizeMediaType,
  throwIfAborted,
} from "./jimp-media.js";
import {
  createImageBudget,
  fitsImageBudget,
  validatePrepareRequest,
  type ImageBudget,
} from "./image-budget.js";
import { prepareWebpPassthrough } from "./webp-passthrough.js";

type ImageCandidate = {
  data: Buffer;
  height?: number;
  mediaType: string;
  strategy: ImageCompressionStrategy;
  width?: number;
};

const JPEG_QUALITY_STEPS = [80, 60, 40, 20] as const;
const PROGRESSIVE_SCALE_FACTORS = [0.75, 0.5, 0.25] as const;
const AGGRESSIVE_JPEG_MAX_EDGES = [1000, 800, 600, 400, 300, 200] as const;
const MIN_IMAGE_EDGE = 1;

export async function prepareJimpImageForModel(
  request: ImagePrepareForModelRequest,
  options: { signal?: AbortSignal } = {},
): Promise<ImagePrepareForModelResult> {
  throwIfAborted(options.signal);
  validatePrepareRequest(request);

  const input = Buffer.from(request.data);
  if (input.byteLength === 0) {
    throw createImageProcessorError({
      code: "empty",
      message: "Image file is empty (0 bytes)",
    });
  }

  const detectedMediaType =
    detectImageMediaType(input) ?? normalizeMediaType(request.mediaType);
  if (detectedMediaType === "image/webp") {
    return prepareWebpPassthrough(input, request);
  }

  let image: BitmapImage;
  try {
    image = await decodeBitmap(input);
  } catch (cause) {
    throw createImageProcessorError({
      code: "processing_failed",
      message: "Unable to decode image data",
      cause,
    });
  }
  throwIfAborted(options.signal);

  const originalWidth = image.width;
  const originalHeight = image.height;
  const budget = createImageBudget(request);
  const sourceMediaType = normalizeMediaType(detectedMediaType);

  if (
    originalWidth <= request.maxDimension &&
    originalHeight <= request.maxDimension &&
    fitsImageBudget(input, budget)
  ) {
    return {
      data: input,
      mediaType: sourceMediaType,
      originalHeight,
      originalSizeBytes: input.byteLength,
      originalWidth,
      height: originalHeight,
      width: originalWidth,
      resized: false,
      compressed: false,
      strategy: "original",
      transformedSizeBytes: input.byteLength,
    };
  }

  const candidate = await findFirstFittingCandidate({
    budget,
    image,
    maxDimension: request.maxDimension,
    signal: options.signal,
    sourceMediaType,
  });

  if (candidate) {
    return candidateToResult(candidate, {
      input,
      originalHeight,
      originalWidth,
      sourceMediaType,
    });
  }

  throw createImageProcessorError({
    code: "too_large",
    message: `Unable to compress image (${input.byteLength} bytes) within the requested model image budget`,
  });
}

async function findFirstFittingCandidate(input: {
  budget: ImageBudget;
  image: BitmapImage;
  maxDimension: number;
  signal?: AbortSignal;
  sourceMediaType: string;
}): Promise<ImageCandidate | undefined> {
  const originalWithinDimensions =
    input.image.width <= input.maxDimension &&
    input.image.height <= input.maxDimension;
  // Keep one original-size lossless PNG optimization attempt; fall back to JPEG when over budget.
  const preserveSourceFormatAfterInitialAttempt =
    input.sourceMediaType !== BITMAP_MIME.png;

  if (originalWithinDimensions) {
    const candidate = await findFormatPreservingCandidate(
      input.image,
      input.sourceMediaType,
      input.budget,
      input.signal,
    );
    if (candidate) return candidate;
  }

  const boundedImage = resizeToMaxEdge(input.image, input.maxDimension);
  if (
    preserveSourceFormatAfterInitialAttempt &&
    !sameDimensions(input.image, boundedImage)
  ) {
    const candidate = await fitCandidate(
      encodeCandidate(
        boundedImage,
        input.sourceMediaType,
        "resized",
        input.signal,
      ),
      input.budget,
    );
    if (candidate) return candidate;
  }

  if (!originalWithinDimensions && preserveSourceFormatAfterInitialAttempt) {
    const boundedFormatCandidate = await findFormatPreservingCandidate(
      boundedImage,
      input.sourceMediaType,
      input.budget,
      input.signal,
    );
    if (boundedFormatCandidate) return boundedFormatCandidate;
  }

  const boundedJpegCandidate = await findJpegQualityCandidate(
    boundedImage,
    input.budget,
    input.signal,
  );
  if (boundedJpegCandidate) return boundedJpegCandidate;

  for (const scale of PROGRESSIVE_SCALE_FACTORS) {
    const scaled = resizeToMaxEdge(
      boundedImage,
      Math.max(MIN_IMAGE_EDGE, Math.round(longestEdge(boundedImage) * scale)),
    );
    if (preserveSourceFormatAfterInitialAttempt) {
      const formatCandidate = await findFormatPreservingCandidate(
        scaled,
        input.sourceMediaType,
        input.budget,
        input.signal,
      );
      if (formatCandidate) return formatCandidate;
    }

    const jpegCandidate = await findJpegQualityCandidate(
      scaled,
      input.budget,
      input.signal,
    );
    if (jpegCandidate) return jpegCandidate;
  }

  for (const maxEdge of AGGRESSIVE_JPEG_MAX_EDGES) {
    const scaled = resizeToMaxEdge(
      input.image,
      Math.min(maxEdge, input.maxDimension),
    );
    const candidate = await fitCandidate(
      encodeJpegCandidate(scaled, 20, "jpeg-fallback", input.signal),
      input.budget,
    );
    if (candidate) return candidate;
  }

  return undefined;
}

async function findFormatPreservingCandidate(
  image: BitmapImage,
  mediaType: string,
  budget: ImageBudget,
  signal?: AbortSignal,
): Promise<ImageCandidate | undefined> {
  throwIfAborted(signal);
  if (mediaType === "image/png") {
    return fitCandidate(
      encodePngCandidate(image, "png-optimized", signal),
      budget,
    );
  }
  if (mediaType === "image/jpeg") {
    return findJpegQualityCandidate(image, budget, signal);
  }
  if (mediaType === "image/gif") {
    return fitCandidate(
      encodeCandidate(image, "image/gif", "preserve-format", signal),
      budget,
    );
  }
  return undefined;
}

async function findJpegQualityCandidate(
  image: BitmapImage,
  budget: ImageBudget,
  signal?: AbortSignal,
): Promise<ImageCandidate | undefined> {
  for (const quality of JPEG_QUALITY_STEPS) {
    const candidate = await fitCandidate(
      encodeJpegCandidate(image, quality, "jpeg-quality", signal),
      budget,
    );
    if (candidate) return candidate;
  }
  return undefined;
}

async function fitCandidate(
  candidatePromise: Promise<ImageCandidate>,
  budget: ImageBudget,
): Promise<ImageCandidate | undefined> {
  const candidate = await candidatePromise;
  return fitsImageBudget(candidate.data, budget) ? candidate : undefined;
}

async function encodeCandidate(
  image: BitmapImage,
  mediaType: string,
  strategy: ImageCompressionStrategy,
  signal?: AbortSignal,
): Promise<ImageCandidate> {
  throwIfAborted(signal);
  const outputMediaType = jimpOutputMediaType(mediaType, image.mime);
  const data = await encodeBitmap(image, outputMediaType);
  throwIfAborted(signal);
  return {
    data,
    mediaType: outputMediaType,
    strategy,
    width: image.width,
    height: image.height,
  };
}

async function encodePngCandidate(
  image: BitmapImage,
  strategy: ImageCompressionStrategy,
  signal?: AbortSignal,
): Promise<ImageCandidate> {
  throwIfAborted(signal);
  const data = encodePngRgba(image.width, image.height, image.data, 9);
  throwIfAborted(signal);
  return {
    data,
    mediaType: BITMAP_MIME.png,
    strategy,
    width: image.width,
    height: image.height,
  };
}

async function encodeJpegCandidate(
  image: BitmapImage,
  quality: number,
  strategy: ImageCompressionStrategy,
  signal?: AbortSignal,
): Promise<ImageCandidate> {
  throwIfAborted(signal);
  const data = await encodeBitmap(image, BITMAP_MIME.jpeg, { quality });
  throwIfAborted(signal);
  return {
    data,
    mediaType: BITMAP_MIME.jpeg,
    strategy,
    width: image.width,
    height: image.height,
  };
}

function candidateToResult(
  candidate: ImageCandidate,
  input: {
    input: Buffer;
    originalHeight: number;
    originalWidth: number;
    sourceMediaType: string;
  },
): ImagePrepareForModelResult {
  const resized =
    candidate.width !== undefined &&
    candidate.height !== undefined &&
    (candidate.width !== input.originalWidth ||
      candidate.height !== input.originalHeight);
  return {
    data: candidate.data,
    mediaType: normalizeMediaType(candidate.mediaType),
    originalHeight: input.originalHeight,
    originalSizeBytes: input.input.byteLength,
    originalWidth: input.originalWidth,
    height: candidate.height,
    width: candidate.width,
    resized,
    compressed:
      candidate.data.byteLength < input.input.byteLength ||
      normalizeMediaType(candidate.mediaType) !== input.sourceMediaType,
    strategy: candidate.strategy,
    transformedSizeBytes: candidate.data.byteLength,
  };
}

function resizeToMaxEdge(image: BitmapImage, maxEdge: number): BitmapImage {
  return scaleToFitBitmap(image, maxEdge);
}

function sameDimensions(left: BitmapImage, right: BitmapImage): boolean {
  return left.width === right.width && left.height === right.height;
}

function longestEdge(image: BitmapImage): number {
  return Math.max(image.width, image.height);
}
