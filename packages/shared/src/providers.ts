import { z } from "zod";

/**
 * The single source of truth for the agent provider id.
 *
 * `OrvletProvider` and every schema that validates a provider value come from here, so adding or
 * removing a provider is one edit instead of a copy at every call site. This module depends on zod
 * only (it is a leaf), so validation and the protocol packages can use it without a cycle.
 */
const ORVLET_PROVIDERS = ["orvlet"] as const;

export const orvletProviderSchema = z.enum(ORVLET_PROVIDERS);

export type OrvletProvider = (typeof ORVLET_PROVIDERS)[number];
