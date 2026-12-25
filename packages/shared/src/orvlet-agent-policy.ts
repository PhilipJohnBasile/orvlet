import type { CommandAgentSource } from "./command-types.js";
import { orvletProviderSchema } from "./providers.js";
import type { OrvletProvider } from "./orvlet-task-types-core.js";

export const ORVLET_AGENT_PROVIDER = "orvlet" satisfies OrvletProvider;
export const ORVLET_AGENT_PROVIDER_LABEL = "Orvlet Agent";
export const ORVLET_COMMAND_AGENT_SOURCE = "orvletAgent" satisfies CommandAgentSource;

/** Accepts the pre-rename spelling as well, normalising it to the current provider id. */
export const orvletAgentProviderSchema = orvletProviderSchema;

export const ORVLET_COMMAND_AGENT_SOURCES = [
  ORVLET_COMMAND_AGENT_SOURCE,
] as const satisfies readonly CommandAgentSource[];

export function normalizeAgentProviderToOrvletAgent(
  _provider?: OrvletProvider | null,
): OrvletProvider {
  return ORVLET_AGENT_PROVIDER;
}

export function isOrvletAgentProvider(
  provider: OrvletProvider | null | undefined,
): provider is typeof ORVLET_AGENT_PROVIDER {
  return provider === ORVLET_AGENT_PROVIDER;
}
