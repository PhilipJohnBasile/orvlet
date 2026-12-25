import { ModelSelectionFacade, type ProviderRegistryFacadeSource } from "@orvlet/provider";
import { resolveLegacyReasoningLevel } from "./legacy-reasoning-level.js";

/** Shared identity classification between host and management Worker; the analysis remains the responsibility of the pure Provider Facade. */
export function createNodeModelSelectionFacade(
  source: ProviderRegistryFacadeSource,
): ModelSelectionFacade {
  return new ModelSelectionFacade(source, resolveLegacyReasoningLevel);
}
