import { z } from "zod";
import { contractInteger } from "../schema-integer.js";
import { lazyToolJsonSchema } from "./json-schema.js";

// KnowledgeSearch (specs/knowledge-collections.md): searches the user's knowledge collections on
// the owning Host and returns cited snippets.

export const KNOWLEDGE_SEARCH_TOOL_NAME = "KnowledgeSearch";
export const KNOWLEDGE_SEARCH_TOOL_DEFAULT_LIMIT = 6;
export const KNOWLEDGE_SEARCH_TOOL_MAX_LIMIT = 20;

export const KnowledgeSearchInputSchema = z
  .object({
    query: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .describe("What to look for: distinctive words or a short question."),
    collection: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .optional()
      .describe("Name of one knowledge collection to search. Omit to search all of them."),
    limit: contractInteger()
      .min(1)
      .max(KNOWLEDGE_SEARCH_TOOL_MAX_LIMIT)
      .optional()
      .describe(`Maximum number of passages (default ${KNOWLEDGE_SEARCH_TOOL_DEFAULT_LIMIT}).`),
  })
  .strict();

export type KnowledgeSearchInput = z.infer<typeof KnowledgeSearchInputSchema>;

export const KnowledgeSearchInputJsonSchema = lazyToolJsonSchema(KnowledgeSearchInputSchema);

export const KnowledgeSearchResultSchema = z
  .object({
    collectionId: z.string().regex(/^kc_[A-Za-z0-9-]{8,64}$/u).optional(),
    evidence: z.strictObject({ sourceSha256: z.string().regex(/^[a-f0-9]{64}$/u), chunkOrdinal: contractInteger().positive().max(100_000), indexRevision: z.string().regex(/^[a-f0-9]{64}$/u).optional() }).optional(),
    collection: z.string(),
    path: z.string(),
    page: contractInteger().positive().optional(),
    startLine: contractInteger().nonnegative(),
    endLine: contractInteger().nonnegative(),
    heading: z.string().optional(),
    score: z.number(),
    text: z.string(),
    /** Source kind and date (specs/knowledge-mac-sources.md). */
    source: z
      .strictObject({
        kind: z.enum(["file", "notes", "mail", "calendar"]),
        title: z.string().optional(),
        date: z.string().optional(),
        dateKind: z.enum(["modified", "received", "starts"]).optional(),
        detail: z.string().optional(),
      })
      .optional(),
  })
  .strict();

export const KnowledgeSearchConflictSchema = z
  .object({
    subject: z.string(),
    results: z.array(contractInteger().positive()),
    newest: contractInteger().positive(),
    differences: z.array(z.string()),
  })
  .strict();

export type KnowledgeSearchResult = z.infer<typeof KnowledgeSearchResultSchema>;

export const KnowledgeSearchOutputSchema = z
  .object({
    status: z.enum(["success", "unavailable", "failed"]),
    query: z.string(),
    method: z.enum(["bm25", "hybrid", "vector"]),
    collections: z.array(z.object({ id: z.string(), name: z.string() }).strict()),
    results: z.array(KnowledgeSearchResultSchema),
    /** Passages about the same subject that state different facts (specs/knowledge-mac-sources.md). */
    conflicts: z.array(KnowledgeSearchConflictSchema).optional(),
    /** Mac sources searched together with the collections. */
    macSources: z.array(z.enum(["notes", "mail", "calendar"])).optional(),
    note: z.string().optional(),
    error: z.string().optional(),
  })
  .strict();

export type KnowledgeSearchOutput = z.infer<typeof KnowledgeSearchOutputSchema>;

export const KnowledgeSearchOutputJsonSchema = lazyToolJsonSchema(KnowledgeSearchOutputSchema);
