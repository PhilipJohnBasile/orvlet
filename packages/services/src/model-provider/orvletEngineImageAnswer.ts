/**
 * Reading an Orvlet Engine image answer (specs/orvlet-engine-images.md, "API" and "Output check"):
 * the answer must parse, inline images must be PNGs, and the count and every inline PNG's real
 * dimensions must be what was asked. `url` files are checked by the caller that reads them (Main).
 */
import { z } from "zod";
import {
  engineImageComputePrecisionUsedSchema,
  engineImageControlUsedSchema,
  engineImageOutputProblem,
  expectedEngineImageSize,
  isPngBytes,
  pngDimensions,
} from "@orvlet/shared/engine-images";
import type { OrvletEngineGeneratedImage, OrvletEngineImageRequest, OrvletEngineImageResult } from "./orvletEngineMediaTypes.js";

const imageResponseSchema = z
  .object({
    model: z.string().min(1).max(2048),
    data: z
      .array(
        z
          .object({
            seed: z.number().int().nonnegative(),
            b64_json: z.string().min(1).optional(),
            path: z.string().min(1).max(4096).optional(),
          })
          .passthrough(),
      )
      .min(1)
      .max(4),
    size: z.string().regex(/^\d+x\d+$/u),
    steps: z.number().int().positive(),
    timings: z
      .object({ generation_seconds: z.number().nonnegative(), load_seconds: z.number().nonnegative().nullish() })
      .passthrough(),
    control: engineImageControlUsedSchema.optional(),
    compute_precision: engineImageComputePrecisionUsedSchema.optional(),
  })
  .passthrough();

function base64Bytes(value: string): Uint8Array {
  return new Uint8Array(Buffer.from(value, "base64"));
}

/** The result of an image answer, or the error `fail` makes (code `output_mismatch` for a wrong count or size). */
export function readEngineImageAnswer(
  value: unknown,
  request: Pick<OrvletEngineImageRequest, "responseFormat" | "size" | "count" | "sourcePng">,
  fail: (message: string, code?: string) => Error,
): OrvletEngineImageResult {
  const format = request.responseFormat;
  const parsed = imageResponseSchema.safeParse(value);
  if (!parsed.success) throw fail("The Orvlet Engine returned an image answer Orvlet cannot read.");
  const [width, height] = parsed.data.size.split("x").map(Number);
  const images = parsed.data.data.map((entry): OrvletEngineGeneratedImage => {
    if (format === "url") {
      if (!entry.path) throw fail("The Orvlet Engine did not say where it saved the image.");
      return { seed: entry.seed, path: entry.path };
    }
    const png = entry.b64_json ? base64Bytes(entry.b64_json) : undefined;
    if (!png || !isPngBytes(png)) throw fail("The Orvlet Engine returned an image that is not a PNG.");
    return { seed: entry.seed, png };
  });
  // The answer must be what was asked: the count, and (inline PNGs) each image's real dimensions.
  // `url` files are checked by the caller that reads them (Main's Images panel handler).
  const source = request.sourcePng ? pngDimensions(base64Bytes(request.sourcePng)) : undefined;
  const problem = engineImageOutputProblem({
    requestedCount: request.count ?? 1,
    expected: expectedEngineImageSize({ size: request.size, source }),
    reported: { width: width ?? 0, height: height ?? 0 },
    actual: images.map((image) => (format === "url" ? { width: width ?? 0, height: height ?? 0 } : image.png ? pngDimensions(image.png) : undefined)),
  });
  if (problem) throw fail(problem, "output_mismatch");
  return {
    model: parsed.data.model,
    images,
    width: width ?? 0,
    height: height ?? 0,
    steps: parsed.data.steps,
    seconds: parsed.data.timings.generation_seconds,
    ...(typeof parsed.data.timings.load_seconds === "number" ? { loadSeconds: parsed.data.timings.load_seconds } : {}),
    ...(parsed.data.control ? { control: parsed.data.control } : {}),
    ...(parsed.data.compute_precision ? { computePrecision: parsed.data.compute_precision } : {}),
  };
}
