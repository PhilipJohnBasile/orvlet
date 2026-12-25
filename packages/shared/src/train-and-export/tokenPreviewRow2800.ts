import { z } from "zod";

/**
 * Training token preview (row 2800, specs/train-token-preview-row2800.md).
 *
 * `orvlet_token_preview.py` is the authority: it tokenizes the rows with mlx-lm's own dataset code and the
 * model's own tokenizer, so these schemas only mirror and bound what it returns. Nothing here trains.
 */
export const TOKEN_PREVIEW_MAX_ROWS = 500;
export const TOKEN_PREVIEW_MAX_VIEW_SAMPLES = 3;
export const TOKEN_PREVIEW_MAX_VIEW_TOKENS = 256;

const count = z.number().int().min(0).max(2_000_000_000);

export const previewTokensRequestSchema = z
  .object({
    op: z.literal("previewTokens"),
    model: z.string().min(1).max(2048),
    /** Exactly one of a single source file or a prepared dataset (checked in the protocol refinement). */
    datasetPath: z.string().min(1).max(4096).startsWith("/").optional(),
    preparedDatasetId: z.string().uuid().optional(),
    maxSequenceLength: z.number().int().min(64).max(32_768),
    maskPrompt: z.boolean(),
    sequencePacking: z.boolean(),
    batchSize: z.number().int().min(1).max(64),
  })
  .strict()
  .refine((request) => Boolean(request.datasetPath) !== Boolean(request.preparedDatasetId), { path: ["datasetPath"], message: "Choose exactly one source file or prepared dataset." });
export type PreviewTokensRequest = z.infer<typeof previewTokensRequestSchema>;

export const tokenPreviewSampleSchema = z
  .object({
    index: count,
    tokens: count,
    promptTokens: count,
    trainedTokens: count,
    keptTokens: count,
    droppedTokens: count,
    truncated: z.boolean(),
    noTrainedTokens: z.boolean(),
    /** Token index ranges `[start, end)` the loss covers, after truncation. */
    trainedSpans: z.array(z.tuple([count, count])).max(8),
  })
  .strict();

export const tokenPreviewViewSchema = z
  .object({
    index: count,
    tokens: z.array(z.object({ text: z.string().max(256), trained: z.boolean() }).strict()).max(TOKEN_PREVIEW_MAX_VIEW_TOKENS),
    shownTokens: count,
    totalTokens: count,
  })
  .strict();

export const tokenPreviewSchema = z
  .object({
    maskMode: z.enum(["all", "assistant-only"]),
    maxSequenceLength: z.number().int().min(2),
    samples: count,
    totalTokens: count,
    keptTokens: count,
    trainedTokens: count,
    droppedTokens: count,
    truncatedSamples: count,
    samplesWithoutTrainedTokens: count,
    longestSampleTokens: count,
    /** Null when packing is off. */
    packedSequences: count.nullable(),
    rows: z.array(tokenPreviewSampleSchema).max(TOKEN_PREVIEW_MAX_ROWS),
    rowsOmitted: count,
    views: z.array(tokenPreviewViewSchema).max(TOKEN_PREVIEW_MAX_VIEW_SAMPLES),
  })
  .strict();
export type TokenPreview = z.infer<typeof tokenPreviewSchema>;
export type TokenPreviewSample = z.infer<typeof tokenPreviewSampleSchema>;

declare module "./protocol.js" {
  interface TrainingResult {
    /** Row 2800: the token preview for a dataset and context limit. */
    readonly tokenPreview?: TokenPreview;
  }
}

/** One sentence per fact the panel shows, shared by the UI and its tests. */
export function describeTokenPreview(preview: TokenPreview): string {
  const share = preview.keptTokens > 0 ? Math.round((preview.trainedTokens / preview.keptTokens) * 100) : 0;
  return `${preview.trainedTokens.toLocaleString("en-US")} of ${preview.keptTokens.toLocaleString("en-US")} kept tokens are trained on (${share}%, ${preview.maskMode === "all" ? "all tokens" : "assistant answer only"}).`;
}
