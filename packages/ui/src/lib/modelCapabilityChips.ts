import type { ModelConfigObject } from "@orvlet/provider";
import { formatContextWindowTokens } from "@/lib/tokenNumberFormat.js";

/** Capability facts a model surface can show, whether reported by an endpoint or taken from saved configuration. */
export interface ModelCapabilityFacts {
  readonly contextWindow?: number;
  readonly maxContextWindow?: number;
  readonly supportsToolCall?: boolean;
  readonly supportsImage?: boolean;
  readonly supportsReasoning?: boolean;
}

export type ModelCapabilityChip =
  | { readonly kind: "context"; readonly context: string; readonly max?: string }
  | { readonly kind: "tools" }
  | { readonly kind: "vision" }
  | { readonly kind: "reasoning" };

/** One ordered chip list shared by the model discovery dialog and the provider model list. */
export function listModelCapabilityChips(facts: ModelCapabilityFacts): ModelCapabilityChip[] {
  const chips: ModelCapabilityChip[] = [];
  if (facts.contextWindow !== undefined && facts.contextWindow > 0) {
    const max =
      facts.maxContextWindow !== undefined && facts.maxContextWindow > facts.contextWindow
        ? formatContextWindowTokens(facts.maxContextWindow)
        : undefined;
    chips.push({
      kind: "context",
      context: formatContextWindowTokens(facts.contextWindow),
      ...(max ? { max } : {}),
    });
  }
  if (facts.supportsToolCall === true) chips.push({ kind: "tools" });
  if (facts.supportsImage === true) chips.push({ kind: "vision" });
  if (facts.supportsReasoning === true) chips.push({ kind: "reasoning" });
  return chips;
}

const NON_REASONING_LEVELS = new Set(["default", "disabled"]);

/** Reads capability facts from a resolved model configuration. */
export function modelConfigCapabilityFacts(config: ModelConfigObject | undefined): ModelCapabilityFacts {
  const properties = config?.properties;
  const levels = config?.optionSpecs?.reasoningLevel?.values ?? [];
  return {
    ...(properties?.contextWindow != null ? { contextWindow: properties.contextWindow } : {}),
    ...(properties?.supportsToolCall != null ? { supportsToolCall: properties.supportsToolCall } : {}),
    ...(properties?.inputFormat?.supportsImage != null
      ? { supportsImage: properties.inputFormat.supportsImage }
      : {}),
    supportsReasoning: levels.some((level) => !NON_REASONING_LEVELS.has(level)),
  };
}
