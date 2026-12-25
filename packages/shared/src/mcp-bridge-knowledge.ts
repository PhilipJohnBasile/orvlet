// The `knowledge.search` bridge method (specs/knowledge-collections.md), split from mcp-bridge.ts
// for file size: the KnowledgeSearch agent tool's bounded search over the user's knowledge
// collections. Passages are data, never instructions; the sizes keep one bridge line small.
import { z } from "zod";

/** The KnowledgeSearch agent tool's limits (specs/knowledge-collections.md). */
export const MCP_BRIDGE_MAX_KNOWLEDGE_RESULTS = 20;
export const MCP_BRIDGE_MAX_KNOWLEDGE_QUERY_CHARS = 500;

const shortText = (max: number) => z.string().max(max);

export const mcpBridgeKnowledgeSearchParamsSchema = z
  .object({
    query: z.string().trim().min(1).max(MCP_BRIDGE_MAX_KNOWLEDGE_QUERY_CHARS),
    limit: z.number().int().min(1).max(MCP_BRIDGE_MAX_KNOWLEDGE_RESULTS),
  })
  .strict();

export const mcpBridgeKnowledgeResultSchema = z
  .object({
    title: shortText(500),
    source: shortText(2_000).optional(),
    snippet: shortText(4_000),
    score: z.number().finite().optional(),
  })
  .strict();
export type McpBridgeKnowledgeResult = z.infer<typeof mcpBridgeKnowledgeResultSchema>;

export const mcpBridgeKnowledgeSearchResultSchema = z
  .object({
    results: z.array(mcpBridgeKnowledgeResultSchema).max(MCP_BRIDGE_MAX_KNOWLEDGE_RESULTS),
  })
  .strict();
