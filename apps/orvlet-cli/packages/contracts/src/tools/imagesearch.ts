// ============================================================
// ImageSearch Tool - images from the search backend the user chose in Settings
// ============================================================

import { z } from "zod";
import { contractInteger } from "../schema-integer.js";
import { lazyToolJsonSchema } from "./json-schema.js";
import type { ToolContractDeclaration } from "./contract.js";

const DEFAULT_IMAGE_COUNT = 6;
const MAX_IMAGE_COUNT = 10;

export const IMAGE_SEARCH_TOOL_NAME = "ImageSearch";

export const ImageSearchInputSchema = z
  .object({
    query: z.string().trim().min(2).max(500).describe("What the images should show"),
    count: contractInteger()
      .min(1)
      .max(MAX_IMAGE_COUNT)
      .optional()
      .describe(`How many images to return, default ${DEFAULT_IMAGE_COUNT}`),
  })
  .strict();

export type ImageSearchInput = z.infer<typeof ImageSearchInputSchema>;

export const ImageSearchInputJsonSchema = lazyToolJsonSchema(ImageSearchInputSchema);

export const ImageSearchResultSchema = z
  .object({
    title: z.string().optional(),
    /** The page that shows the image. */
    pageUrl: z.string().min(1),
    /** The image itself (https, or a local SearXNG instance's URL). */
    imageUrl: z.string().min(1),
    thumbnailUrl: z.string().optional(),
    source: z.string().optional(),
  })
  .strict();

export type ImageSearchResult = z.infer<typeof ImageSearchResultSchema>;

export const ImageSearchOutputSchema = z
  .object({
    query: z.string(),
    results: z.array(ImageSearchResultSchema),
    /** Display name of the search backend that answered. */
    backend: z.string(),
    durationMs: z.number().nonnegative(),
  })
  .strict();

export type ImageSearchOutput = z.infer<typeof ImageSearchOutputSchema>;

export const ImageSearchOutputJsonSchema = lazyToolJsonSchema(ImageSearchOutputSchema);

export const IMAGE_SEARCH_TOOL_CONTRACT: ToolContractDeclaration = {
  capability: "image_search",
  executionMode: "client",
  inputSchema: ImageSearchInputJsonSchema,
  outputSchema: ImageSearchOutputJsonSchema,
  permission: {
    permission: "websearch",
    reason: "ImageSearch reads image results from the search backend chosen in Settings",
    riskLevel: "low",
    sideEffectScope: "network",
    needsApproval: false,
    patternSources: ["toolName", "input", "network"],
    denyPriority: "beforeAsk",
  },
  resultBudget: {
    maxInlineBytes: 20_000,
    maxModelBytes: 20_000,
    strategy: "truncate",
    preview: { maxLines: 30, direction: "head" },
  },
  timeout: {
    defaultMs: 60_000,
    maxMs: 120_000,
    allowCallOverride: true,
  },
  cancellation: {
    supported: true,
    cleanup: "bestEffort",
    userVisibleMessage: "ImageSearch was cancelled",
  },
  trace: {
    required: true,
    propagateToAdapters: true,
    recordInput: "full",
    recordOutput: "summary",
  },
};
