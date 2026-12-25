import { z } from "zod";

const bytes = (text: string) => new TextEncoder().encode(text).byteLength;
const textSchema = z.string().refine((text) => text.trim().length > 0 && bytes(text) <= 65_536, {
  message: "Enter nonempty text of at most 64 KiB for the query and each document.",
});

/** Explicit local task selection; no chat-model discovery or inference fallback. */
export const orvletRerankModelSchema = z
  .string()
  .startsWith("bert-reranker:/")
  .refine(
    (model) => {
      const path = model.slice("bert-reranker:".length);
      return (
        bytes(model) <= 2048 &&
        bytes(path) <= 2000 &&
        !Array.from(path).some(
          (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
        )
      );
    },
    { message: "Choose an absolute local BERT cross-encoder checkpoint folder." },
  );

export const orvletRelevanceRequestIdSchema = z.string().uuid();
export const orvletRelevanceRequestSchema = z
  .object({
    requestId: orvletRelevanceRequestIdSchema,
    model: orvletRerankModelSchema,
    query: textSchema,
    documents: z.array(textSchema).min(1).max(64),
  })
  .strict()
  .refine(
    (request) =>
      bytes(request.query) + request.documents.reduce((sum, text) => sum + bytes(text), 0) <=
      1 << 20,
    {
      message: "The query and documents together must fit within 1 MiB.",
    },
  );

export const orvletRelevanceScoringSchema = z.enum([
  "bert-cross-encoder-logit",
  "bert-cross-encoder-sigmoid",
]);
export const orvletRelevanceResultSchema = z
  .object({
    requestId: orvletRelevanceRequestIdSchema,
    model: orvletRerankModelSchema,
    scoring: orvletRelevanceScoringSchema,
    results: z
      .array(
        z
          .object({
            index: z.number().int().min(0).max(63),
            score: z.number().finite(),
            text: textSchema,
          })
          .strict(),
      )
      .min(1)
      .max(64),
    promptTokens: z.number().int().min(1).max(32_768),
    elapsedMs: z.number().finite().nonnegative(),
  })
  .strict();

export type OrvletRelevanceRequest = z.infer<typeof orvletRelevanceRequestSchema>;
export type OrvletRelevanceResult = z.infer<typeof orvletRelevanceResultSchema>;
