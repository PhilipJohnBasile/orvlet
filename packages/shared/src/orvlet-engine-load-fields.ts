import { z } from "zod";
import { orvletEnginePerformanceFields } from "./orvlet-engine-performance.js";

export const orvletEngineKvKeyBitsSchema = z.union([z.literal(16), z.literal(8), z.literal(4)]);
export const orvletEngineKvValueBitsSchema = orvletEngineKvKeyBitsSchema.or(z.literal(3));
export const orvletEngineKvValueModeSchema = z.enum(["affine", "turbo-quant"]);
export const orvletEngineKvGroupSizeSchema = z.union([z.literal(32), z.literal(64), z.literal(128)]);

const simdgroups = z.union([z.literal(1), z.literal(2), z.literal(4), z.literal(8), z.literal(16)]);
export const orvletEngineFusedDecodeSchema = z.object({
  headSimdgroups: z.union([z.literal(2), z.literal(4), z.literal(8), z.literal(16)]).optional(),
  projectionSimdgroups: simdgroups.optional(),
  projectionRows: z.number().int().min(1).max(8).optional(),
  ffnSimdgroups: simdgroups.optional(),
  ffnRows: z.number().int().min(1).max(8).optional(),
}).strict();

export const orvletEnginePrecisionAndBatchFields = {
  kvKeyBits: orvletEngineKvKeyBitsSchema.optional(),
  kvValueBits: orvletEngineKvValueBitsSchema.optional(),
  kvValueMode: orvletEngineKvValueModeSchema.optional(),
  kvGroupSize: orvletEngineKvGroupSizeSchema.optional(),
  ggufBatchSize: z.number().int().min(32).max(8192).optional(),
  ggufMicroBatchSize: z.number().int().min(32).max(4096).optional(),
  maxImageTokens: z.number().int().min(64).max(16384).optional(),
};

export const orvletEngineAdditionalLoadFields = {
  ...orvletEnginePrecisionAndBatchFields,
  kvHotCacheMB: z.literal(0).or(z.number().int().min(64).max(1_048_576)).optional(),
  kvPoolTokens: z.number().int().min(256).max(4_194_304).multipleOf(256).optional(),
  textOnly: z.boolean().optional(),
  expertShare: z.union([z.literal(25), z.literal(50), z.literal(100)]).optional(),
  fusedDecode: orvletEngineFusedDecodeSchema.optional(),
};

const forwardedLoadFields = z.object({
  ...orvletEngineAdditionalLoadFields,
  powerLimitWatts: orvletEnginePerformanceFields.powerLimitWatts,
  moeCacheBytes: orvletEnginePerformanceFields.moeCacheBytes,
});

/** Pick validated load fields out of the wider request envelope or supervisor input. */
export const pickOrvletEngineAdditionalLoadFields = (value: unknown) => forwardedLoadFields.parse(value ?? {});

type PrecisionAndBatch = z.infer<z.ZodObject<typeof orvletEnginePrecisionAndBatchFields>>;

export function orvletEnginePrecisionAndBatchIssues(
  value: PrecisionAndBatch & { kvCacheMode?: string },
  context: z.RefinementCtx,
): void {
  const issue = (field: keyof PrecisionAndBatch, message: string) => context.addIssue({ code: "custom", path: [field], message });
  const { kvKeyBits, kvValueBits, kvValueMode, ggufBatchSize, ggufMicroBatchSize } = value;
  if (value.kvCacheMode && (kvKeyBits !== undefined || kvValueBits !== undefined || kvValueMode !== undefined)) {
    issue("kvValueMode", "Explicit key/value precision cannot be combined with TurboQuant balanced.");
  }
  if (kvValueMode === "turbo-quant" && kvValueBits !== undefined && kvValueBits !== 3 && kvValueBits !== 4) {
    issue("kvValueBits", "TurboQuant values need 3 or 4 bits.");
  } else if (kvValueMode !== "turbo-quant" && kvValueBits === 3) {
    issue("kvValueBits", "3-bit values need TurboQuant mode.");
  }
  if (ggufBatchSize !== undefined && ggufMicroBatchSize !== undefined && ggufMicroBatchSize > ggufBatchSize) {
    issue("ggufMicroBatchSize", "GGUF micro-batch size must not exceed batch size.");
  }
}
