/**
 * Quantization choices a train-and-export job can carry (specs/train-and-export.md, "Export"):
 * the GGUF types, Core ML palettization widths and MLX quantize settings the job record in
 * jobs.ts references. Re-exported from jobs.ts so its public surface is unchanged.
 */
import { z } from "zod";

/** GGUF types the engine writes; Q2_K and Q3_K_M are the low-bit k-quants (row 1327). F16 is no quantization. */
export const ggufQuantizationSchema = z.enum(["Q2_K", "Q3_K_M", "Q4_K_M", "Q5_K_M", "Q6_K", "Q8_0", "F16"]);
export type GgufQuantization = z.infer<typeof ggufQuantizationSchema>;
export const GGUF_QUANTIZATIONS: readonly GgufQuantization[] = ggufQuantizationSchema.options;

/** Core ML palettization (specs/coreml-palettization-row-1185.md): lookup-table bit widths and grouping. */
export const COREML_PALETTIZE_BITS = [2, 3, 4, 6, 8] as const;
/** 0 is one lookup table per tensor; otherwise one table per group of output channels. */
export const COREML_PALETTIZE_GROUP_SIZES = [0, 16, 32, 64] as const;
export const coremlPalettizeBitsSchema = z.union([z.literal(2), z.literal(3), z.literal(4), z.literal(6), z.literal(8)]);
export const coremlPalettizeGroupSizeSchema = z.union([z.literal(0), z.literal(16), z.literal(32), z.literal(64)]);
export const coremlPalettizeModeSchema = z.enum(["ptq", "trainingAware"]);
export type CoremlPalettizeMode = z.infer<typeof coremlPalettizeModeSchema>;

/** MLX quantization the engine writes (specs/train-and-export.md, "MLX quantize"). */
export const MLX_QUANTIZE_BITS = [2, 3, 4, 5, 6, 8] as const;
export const MLX_QUANTIZE_GROUP_SIZES = [32, 64, 128] as const;
export const mlxQuantizeBitsSchema = z.union([z.literal(2), z.literal(3), z.literal(4), z.literal(5), z.literal(6), z.literal(8)]);
/** 16 is accepted only by NVFP4 (fixed group size); the uniform picker offers MLX_QUANTIZE_GROUP_SIZES. */
export const mlxQuantizeGroupSizeSchema = z.union([z.literal(16), z.literal(32), z.literal(64), z.literal(128)]);