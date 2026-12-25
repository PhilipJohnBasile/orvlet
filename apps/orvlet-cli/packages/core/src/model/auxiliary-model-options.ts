import type { Model, ModelOptions } from "@orvlet/contracts";

const AUXILIARY_MAX_OUTPUT_TOKENS = 5_000;

/**
 * Auxiliary calls uniformly use the minimum items from the open archive and cap the output budget; the archive order comes from Model Config,
 * rather than following the convention implied by the disabled/off naming.
 */
export function auxiliaryModelOptions(model: Model): Required<ModelOptions> {
  return {
    reasoningLevel: model.optionSpecs.reasoningLevel.values[0]!,
    maxOutputTokens: Math.min(AUXILIARY_MAX_OUTPUT_TOKENS, model.optionSpecs.maxOutputTokens.max),
  };
}
