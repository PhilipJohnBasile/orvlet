import { z } from "zod";
import { contractInteger } from "../schema-integer.js";
import { lazyToolJsonSchema } from "./json-schema.js";

// SearchSessions (specs/session-search.md): finds earlier tasks of the same workspace in the Host
// task index. Results carry the session id that ReadSessionContext accepts.

export const SEARCH_SESSIONS_TOOL_NAME = "SearchSessions";
export const SEARCH_SESSIONS_DEFAULT_LIMIT = 8;
export const SEARCH_SESSIONS_MAX_LIMIT = 20;

export const SearchSessionsInputSchema = z
  .object({
    query: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .describe(
        "Words to look for in earlier tasks of this project: titles and what was said in them.",
      ),
    limit: contractInteger()
      .min(1)
      .max(SEARCH_SESSIONS_MAX_LIMIT)
      .optional()
      .describe(`Maximum number of tasks to return (default ${SEARCH_SESSIONS_DEFAULT_LIMIT}).`),
  })
  .strict();

export type SearchSessionsInput = z.infer<typeof SearchSessionsInputSchema>;

export const SearchSessionsInputJsonSchema = lazyToolJsonSchema(SearchSessionsInputSchema);

export const SearchSessionsResultSchema = z
  .object({
    sessionId: z.string(),
    title: z.string(),
    createdAt: z.string(),
    updatedAt: z.string(),
    archived: z.boolean(),
    snippets: z.array(z.string()),
  })
  .strict();

export type SearchSessionsResult = z.infer<typeof SearchSessionsResultSchema>;

export const SearchSessionsOutputSchema = z
  .object({
    status: z.enum(["success", "unavailable", "failed"]),
    query: z.string(),
    match: z.enum(["fulltext", "substring", "semantic", "hybrid", "none"]),
    total: contractInteger().nonnegative(),
    results: z.array(SearchSessionsResultSchema),
    error: z.string().optional(),
    /** Whether ReadSessionContext is offered to this model (not in the compact profile). */
    readSessionContextAvailable: z.boolean().optional(),
  })
  .strict();

export type SearchSessionsOutput = z.infer<typeof SearchSessionsOutputSchema>;

export const SearchSessionsOutputJsonSchema = lazyToolJsonSchema(SearchSessionsOutputSchema);
