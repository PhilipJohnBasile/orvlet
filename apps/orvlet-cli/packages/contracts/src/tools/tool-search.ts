import { z } from "zod";
import { contractInteger } from "../schema-integer.js";
import { lazyToolJsonSchema } from "./json-schema.js";

// ToolSearch (specs/provider-neutral-models.md "Tool search"): loads the full schemas of deferred
// MCP and plugin tools on demand. Loading a schema never runs the tool; nothing leaves the machine.

export const TOOL_SEARCH_TOOL_NAME = "ToolSearch";
export const TOOL_SEARCH_DEFAULT_MAX_RESULTS = 5;
export const TOOL_SEARCH_MAX_RESULTS = 20;

export const ToolSearchInputSchema = z
  .object({
    query: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .describe(
        'Words to match against deferred tool names and descriptions, or "select:NameA,NameB" to load those exact tools.',
      ),
    max_results: contractInteger()
      .min(1)
      .max(TOOL_SEARCH_MAX_RESULTS)
      .optional()
      .describe(`How many tools to load at most (default ${TOOL_SEARCH_DEFAULT_MAX_RESULTS}).`),
  })
  .strict();

export type ToolSearchInput = z.infer<typeof ToolSearchInputSchema>;

export const ToolSearchInputJsonSchema = lazyToolJsonSchema(ToolSearchInputSchema);

export const ToolSearchOutputSchema = z
  .object({
    query: z.string(),
    tools: z.array(
      z
        .object({
          name: z.string(),
          description: z.string().optional(),
          parameters: z.record(z.string(), z.unknown()),
        })
        .strict(),
    ),
    /** Names in a `select:` query that are not deferred tools of this session. */
    unknown: z.array(z.string()).optional(),
  })
  .strict();

export type ToolSearchOutput = z.infer<typeof ToolSearchOutputSchema>;

export const ToolSearchOutputJsonSchema = lazyToolJsonSchema(ToolSearchOutputSchema);
