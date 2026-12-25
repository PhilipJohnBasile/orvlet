import { z } from "zod";

const positiveTokenCount = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

const draftSettings = {
  maxTokens: positiveTokenCount.optional(),
  minTokens: positiveTokenCount.optional(),
  minContinueProbability: z.number().finite().min(0).max(1).optional(),
};

export const lmStudioLoadOptionsSchema = z.strictObject({
  contextLength: positiveTokenCount.optional(),
  gpu: z.union([z.enum(["off", "max"]), z.number().finite().min(0).max(1)]).optional(),
  parallel: positiveTokenCount.optional(),
  ttlSeconds: positiveTokenCount.optional(),
});

export const lmStudioSpeculativeLoadOptionsSchema = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("mtp"), ...draftSettings }),
  z.strictObject({ mode: z.literal("simple"), draftModel: z.string().min(1).max(1024), ...draftSettings }),
]);

const loadRequestFields = {
  baseUrl: z.string().min(1).max(2048),
  model: z.string().min(1).max(1024),
  loadOptions: lmStudioLoadOptionsSchema.optional(),
  speculative: lmStudioSpeculativeLoadOptionsSchema.optional(),
};

function requireLoadOptions(
  request: { loadOptions?: z.infer<typeof lmStudioLoadOptionsSchema>; speculative?: z.infer<typeof lmStudioSpeculativeLoadOptionsSchema> },
  context: z.RefinementCtx,
): void {
  const hasLoadOption = Object.values(request.loadOptions ?? {}).some((value) => value !== undefined);
  if (!hasLoadOption && request.speculative === undefined) {
    context.addIssue({ code: "custom", path: [], message: "Choose at least one LM Studio load option." });
  }
  const { maxTokens, minTokens } = request.speculative ?? {};
  if (maxTokens !== undefined && minTokens !== undefined && minTokens > maxTokens) {
    context.addIssue({ code: "custom", path: ["speculative", "minTokens"], message: "Minimum draft tokens cannot exceed maximum draft tokens." });
  }
}

/** One validated renderer-to-Main request for all LM Studio CLI load options. */
export const lmStudioCliLoadRequestSchema = z.strictObject(loadRequestFields).superRefine(requireLoadOptions);

/** Compatibility schema for the speculative-load form; the same Main CLI path handles the request. */
export const lmStudioSpeculativeLoadRequestSchema = z
  .strictObject({
    baseUrl: loadRequestFields.baseUrl,
    model: loadRequestFields.model,
    speculative: lmStudioSpeculativeLoadOptionsSchema,
  })
  .superRefine(({ speculative }, context) => {
    const { maxTokens, minTokens } = speculative;
    if (maxTokens !== undefined && minTokens !== undefined && minTokens > maxTokens) {
      context.addIssue({ code: "custom", path: ["speculative", "minTokens"], message: "Minimum draft tokens cannot exceed maximum draft tokens." });
    }
  });

export type LmStudioLoadOptions = z.infer<typeof lmStudioLoadOptionsSchema>;
export type LmStudioSpeculativeLoadOptions = z.infer<typeof lmStudioSpeculativeLoadOptionsSchema>;
export type LmStudioCliLoadRequest = z.infer<typeof lmStudioCliLoadRequestSchema>;
export type LmStudioSpeculativeLoadRequest = z.infer<typeof lmStudioSpeculativeLoadRequestSchema>;
