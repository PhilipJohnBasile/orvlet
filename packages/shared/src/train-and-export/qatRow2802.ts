/**
 * Quantization-aware training (row 2802, specs/train-qat-row2802.md): the trained layers run with fake quantization at
 * a chosen bit width and group size, with a straight-through estimator, so the exported quantized model loses less.
 */
import { z } from "zod";

/** MLX's affine quantizer supports these widths (7 is not implemented by `mx.quantize`). */
export const QAT_BITS = [2, 3, 4, 5, 6, 8] as const;
export const QAT_GROUP_SIZES = [32, 64, 128] as const;

export const qatSchema = z
  .object({
    bits: z
      .number()
      .int()
      .min(2)
      .max(8)
      .refine((bits) => bits !== 7, "MLX quantizes to 2, 3, 4, 5, 6 or 8 bits; 7 is not supported.")
      .default(4),
    groupSize: z.union([z.literal(32), z.literal(64), z.literal(128)]).default(64),
  })
  .strict();
export type QatSettings = z.infer<typeof qatSchema>;
