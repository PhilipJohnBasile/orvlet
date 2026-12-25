import { z } from "zod";
import { orvletWorkspaceRefSchema } from "./orvlet-protocol-legacy-types.js";

// SearchSessions (specs/session-search.md): agent → owning Host reverse request.

export const SESSION_SEARCH_MAX_LIMIT = 20;
export const SESSION_SEARCH_DEFAULT_LIMIT = 8;
export const SESSION_SEARCH_QUERY_MAX_CHARS = 500;

export const orvletSessionSearchRequestParamsSchema = z
  .object({
    requestId: z.string().trim().min(1).max(256),
    /** The asking session; excluded from the results. */
    sessionId: z.string().trim().min(1).max(256),
    /** Must equal the runtime's own workspace; the Host refuses any other. */
    workspace: orvletWorkspaceRefSchema,
    query: z.string().trim().min(1).max(SESSION_SEARCH_QUERY_MAX_CHARS),
    limit: z.number().int().min(1).max(SESSION_SEARCH_MAX_LIMIT),
  })
  .strict();
export type OrvletSessionSearchRequestParams = z.infer<
  typeof orvletSessionSearchRequestParamsSchema
>;

export const orvletSessionSearchResultItemSchema = z
  .object({
    sessionId: z.string().min(1),
    title: z.string(),
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
    archived: z.boolean(),
    snippets: z.array(z.string()).max(8),
  })
  .strict();
export type OrvletSessionSearchResultItem = z.infer<typeof orvletSessionSearchResultItemSchema>;

export const orvletSessionSearchResponseSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      match: z.enum(["fulltext", "substring", "semantic", "hybrid", "none"]),
      total: z.number().int().nonnegative(),
      results: z.array(orvletSessionSearchResultItemSchema).max(SESSION_SEARCH_MAX_LIMIT),
    })
    .strict(),
  z.object({ ok: z.literal(false), errorMessage: z.string() }).strict(),
]);
export type OrvletSessionSearchResponse = z.infer<typeof orvletSessionSearchResponseSchema>;
