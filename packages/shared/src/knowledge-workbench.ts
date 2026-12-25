import { z } from "zod";

/** Compare chunking recipes on a collection's own indexed files (specs/knowledge-preprocessing-workbench.md, "Collection wiring"). */
export const KNOWLEDGE_WORKBENCH_MAX_QUESTIONS = 50;
export const KNOWLEDGE_WORKBENCH_MAX_FILES = 200;

export const knowledgeWorkbenchRequestSchema = z.strictObject({
  collectionId: z.string().regex(/^kc_[A-Za-z0-9-]{8,64}$/u),
  /** One entry per question: the files (and optional marker text) that answer it. */
  questions: z
    .array(
      z.strictObject({
        question: z.string().trim().min(1).max(500),
        relevant: z
          .array(z.strictObject({ path: z.string().min(1).max(4_096), marker: z.string().max(200).optional() }))
          .min(1)
          .max(20),
      }),
    )
    .min(1)
    .max(KNOWLEDGE_WORKBENCH_MAX_QUESTIONS),
  k: z.number().int().min(1).max(20).optional(),
});
export type KnowledgeWorkbenchRequest = z.input<typeof knowledgeWorkbenchRequestSchema>;

export const knowledgeWorkbenchResponseSchema = z.strictObject({
  generatedAt: z.string(),
  method: z.enum(["bm25", "hybrid"]),
  k: z.number().int(),
  documents: z.number().int(),
  questions: z.number().int(),
  recipes: z.array(
    z.strictObject({
      recipeId: z.string(),
      recallAtK: z.number(),
      mrr: z.number(),
      chunkCount: z.number().int(),
      meanChunkChars: z.number(),
    }),
  ),
  best: z.strictObject({ recallAtK: z.array(z.string()), mrr: z.array(z.string()) }),
  markdown: z.string(),
});
export type KnowledgeWorkbenchResponse = z.infer<typeof knowledgeWorkbenchResponseSchema>;
