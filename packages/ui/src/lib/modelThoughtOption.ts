import type { OrvletConfigOption } from "@orvlet/shared";
import type { ModelSelectionView } from "@orvlet/services";

/** Read the thought archive from the `ModelConfigOptionSpecs` registry. */
export function resolveModelThoughtOption(params: {
  modelSelectionView: ModelSelectionView;
  providerId: string;
  modelId: string;
  currentValue?: string;
  formatLevelName?: (level: string) => string;
}): OrvletConfigOption | null {
  const provider = params.modelSelectionView.providers.find(
    (candidate) => candidate.providerId === params.providerId,
  );
  const model = provider?.models.find((candidate) => candidate.modelId === params.modelId);
  const reasoning = model?.config.optionSpecs.reasoningLevel;
  if (!reasoning || reasoning.values.length === 0) return null;

  return {
    id: "thought_level",
    name: "Thought Level",
    category: "thought_level",
    type: "select",
    // No default reasoning archive; an empty string means the model is selected but the user has not yet chosen reasoning.
    currentValue:
      params.currentValue && reasoning.values.includes(params.currentValue)
        ? params.currentValue
        : "",
    options: reasoning.values.map((level) => ({
      value: level,
      name: params.formatLevelName?.(level) ?? level,
    })),
  };
}

/**
 * Display-only option for a selected model that declares no reasoning level at all: the
 * composer shows it as the fixed "Model default" state (specs/composer-controls.md). It is
 * never submitted as a reasoning choice.
 */
export function fixedModelDefaultThoughtOption(): OrvletConfigOption {
  return {
    id: "thought_level",
    name: "Thought Level",
    category: "thought_level",
    type: "select",
    currentValue: "default",
    options: [{ value: "default", name: "default" }],
  };
}
