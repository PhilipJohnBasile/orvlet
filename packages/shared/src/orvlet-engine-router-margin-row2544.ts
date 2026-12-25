/**
 * The Orvlet Engine router's free-memory margin (row 2544, specs/orvlet-engine-router-memory-margin-row-2544.md).
 * Before a new model loads, the router unloads the least recently used idle, unpinned models until the
 * load leaves at least this much of the admission budget free. Zero (or absent) disables the margin.
 */
import { z } from "zod";

export const ORVLET_ENGINE_ROUTER_MARGIN_LIMITS = {
  minBytes: 0,
  maxBytes: 1024 * 1024 * 1024 * 1024,
} as const;

export const orvletEngineFreeMemoryMarginBytesSchema = z
  .number()
  .int()
  .min(ORVLET_ENGINE_ROUTER_MARGIN_LIMITS.minBytes)
  .max(ORVLET_ENGINE_ROUTER_MARGIN_LIMITS.maxBytes);
