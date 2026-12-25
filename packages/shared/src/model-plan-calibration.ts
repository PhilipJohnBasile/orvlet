import { z } from "zod";

/** Optional extension of the existing Benchmark request; no commands, paths or renderer shape. */
export const modelPlanCalibrationTargetSchema = z.object({
  source: z.literal("huggingface"), repository: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u).max(256).refine(id => id.split("/").every(part => part !== "." && part !== "..")),
  revision: z.string().regex(/^[a-f0-9]{40}$/u),
}).strict();
export const modelPlanCalibrationShapeSchema = z.object({
  profile: z.literal("qwen3-0.6b-bf16-g64-v1"), bits: z.union([z.literal(4), z.literal(8)]),
}).strict();
export const modelPlanCalibrationPointSchema = z.object({
  source: z.literal("huggingface"), repository: z.string().min(3).max(256), revision: z.string().regex(/^[a-f0-9]{40}$/u),
  originRepository: z.string().min(3).max(256), originRevision: z.string().regex(/^[a-f0-9]{40}$/u),
  method: z.literal("qwen3-quantization-transfer-v1"), tokensPerSecond: z.number().finite().positive(),
  contextTokens: z.literal(4096), kvBits: z.literal(16), budgetBytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  machine: z.string().min(1).max(256), measuredAt: z.string().min(1).max(64),
  sourceRawMedian: z.number().finite().positive(), sourceReferenceMedian: z.number().finite().positive(),
  targetReferenceMedian: z.number().finite().positive(),
}).strict().superRefine((point, context) => {
  const expected = point.targetReferenceMedian * point.sourceRawMedian / point.sourceReferenceMedian;
  if (!Number.isFinite(expected) || Math.abs(point.tokensPerSecond - expected) > Math.max(1, expected) * 1e-12)
    context.addIssue({ code: "custom", path: ["tokensPerSecond"], message: "The calibration equation is inconsistent." });
});
