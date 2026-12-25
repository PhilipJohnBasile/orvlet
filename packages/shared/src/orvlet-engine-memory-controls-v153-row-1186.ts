/** Limits for the bundled Orvlet Engine's process-wide memory controls (row 1186). */
import { z } from "zod";

export const ORVLET_ENGINE_MEMORY_LIMITS = {
  minLimitBytes: 256 * 1024 * 1024,
  maxLimitBytes: 1024 * 1024 * 1024 * 1024,
  defaultCacheLimitBytes: 256 * 1024 * 1024,
} as const;

/** MLX memory/wired limits must leave room for the engine to make progress. */
export const orvletEngineMemoryLimitBytesSchema = z
  .number()
  .int()
  .min(ORVLET_ENGINE_MEMORY_LIMITS.minLimitBytes)
  .max(ORVLET_ENGINE_MEMORY_LIMITS.maxLimitBytes);

/** MLX allows 0 to disable its reusable buffer cache. */
export const orvletEngineCacheLimitBytesSchema = z
  .number()
  .int()
  .min(0)
  .max(ORVLET_ENGINE_MEMORY_LIMITS.maxLimitBytes);

export const orvletEngineWiredLimitBytesSchema = orvletEngineMemoryLimitBytesSchema;
