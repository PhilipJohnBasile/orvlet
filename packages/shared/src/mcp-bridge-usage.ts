// The `usage.read` bridge result (specs/mcp-server-mode.md, "Usage"), split from mcp-bridge.ts
// for file size: bounded local-usage counts and provider-reported rate limits, sized to stay
// within one bridge line.
import { z } from "zod";
import { PROVIDER_RATE_LIMIT_MAX_WINDOWS, providerRateLimitWindowSchema } from "./provider-rate-limits.js";
import { APP_USAGE_RANGES } from "./usage-stats.js";

export const MCP_BRIDGE_MAX_USAGE_MODELS = 20;
export const MCP_BRIDGE_MAX_USAGE_PROVIDERS = 16;

const usageCount = z.number().finite().nonnegative();
const usageCost = z.number().finite().nonnegative().nullable().optional();

/** One model's local usage in the requested range; counted on this Mac, never estimated from a provider. */
export const mcpBridgeUsageModelSchema = z
  .object({
    model: z.string().max(512),
    totalTokens: usageCount,
    inputTokens: usageCount,
    outputTokens: usageCount,
    requestCount: usageCount,
    costUsd: usageCost,
  })
  .strict();
export type McpBridgeUsageModel = z.infer<typeof mcpBridgeUsageModelSchema>;

/** One provider's last reported rate limits. Carries no credential reference. */
export const mcpBridgeRateLimitProviderSchema = z
  .object({
    provider: z.string().max(256),
    observedAt: z.string().max(64),
    httpStatus: z.number().int(),
    windows: z.array(providerRateLimitWindowSchema).max(PROVIDER_RATE_LIMIT_MAX_WINDOWS),
    retryAfterAt: z.string().max(64).optional(),
  })
  .strict();
export type McpBridgeRateLimitProvider = z.infer<typeof mcpBridgeRateLimitProviderSchema>;

export const mcpBridgeUsageReadResultSchema = z
  .object({
    range: z.enum(APP_USAGE_RANGES),
    generatedAt: z.number().int().nonnegative(),
    summary: z
      .object({
        totalTokens: usageCount,
        inputTokens: usageCount,
        outputTokens: usageCount,
        reasoningTokens: usageCount,
        cacheCreationTokens: usageCount,
        cacheReadTokens: usageCount,
        totalSessions: usageCount,
        totalTurns: usageCount,
        toolCallCount: usageCount,
        costUsd: usageCost,
        unpricedTokens: usageCount.optional(),
      })
      .strict(),
    models: z.array(mcpBridgeUsageModelSchema).max(MCP_BRIDGE_MAX_USAGE_MODELS),
    rateLimits: z
      .object({ providers: z.array(mcpBridgeRateLimitProviderSchema).max(MCP_BRIDGE_MAX_USAGE_PROVIDERS) })
      .strict()
      .optional(),
    rateLimitsNote: z.string().max(300).optional(),
  })
  .strict();
