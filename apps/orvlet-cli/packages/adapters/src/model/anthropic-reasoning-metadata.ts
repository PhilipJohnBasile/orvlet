import type { ModelReasoningContentBlock } from "@orvlet/contracts";
import { isQwenModelId } from "./qwen-wire-compat.js";

type ReasoningTransformOptions = {
  providerKind?: "openai" | "anthropic" | "openai-compatible" | "gateway" | "custom";
  modelId?: string;
};
type ReasoningProviderOptions =
  | { providerOptions: Record<string, unknown> }
  | Record<string, never>;

export function providerOptionsForReasoningBlock(
  block: ModelReasoningContentBlock,
  options: ReasoningTransformOptions,
): ReasoningProviderOptions {
  const providerOptions = objectProviderOptions(block.providerOptions);
  if (options.providerKind !== "anthropic") {
    if (
      options.providerKind === "openai-compatible" &&
      block.text.length > 0 &&
      isQwenModelId(options.modelId)
    ) {
      const existingCompat = objectProviderOptions(providerOptions.openaiCompatible);
      return {
        providerOptions: {
          ...providerOptions,
          openaiCompatible: {
            ...existingCompat,
            reasoning_content: block.text,
            reasoning: block.text,
          },
        },
      };
    }
    return block.providerOptions ? { providerOptions: block.providerOptions } : {};
  }

  if (hasAnthropicReasoningMetadata(block.providerOptions)) {
    return { providerOptions: block.providerOptions };
  }

  // Treating "no signature" as directly equivalent to "uncompatible" will leave the same model in history.
  // Unsigned thinking is silently removed by the provider before serialization. Cross-model isolation at the level of back-to-back reasoning requests.
  // History normalization decision: keep unsigned blocks here, using the empty signature supported by the serializer.
  return {
    providerOptions: {
      ...providerOptions,
      anthropic: {
        ...anthropicProviderOptions(block.providerOptions),
        signature: "",
      },
    },
  };
}

function hasAnthropicReasoningMetadata(
  providerOptions: unknown,
): providerOptions is Record<string, unknown> {
  const anthropicOptions = anthropicProviderOptions(providerOptions);
  return (
    typeof anthropicOptions.signature === "string" ||
    typeof anthropicOptions.redactedData === "string"
  );
}

function objectProviderOptions(providerOptions: unknown): Record<string, unknown> {
  if (!providerOptions || typeof providerOptions !== "object" || Array.isArray(providerOptions)) {
    return {};
  }

  return providerOptions as Record<string, unknown>;
}

function anthropicProviderOptions(providerOptions: unknown): Record<string, unknown> {
  if (!providerOptions || typeof providerOptions !== "object" || Array.isArray(providerOptions)) {
    return {};
  }

  const anthropicOptions = (providerOptions as Record<string, unknown>).anthropic;
  if (
    !anthropicOptions ||
    typeof anthropicOptions !== "object" ||
    Array.isArray(anthropicOptions)
  ) {
    return {};
  }

  return anthropicOptions as Record<string, unknown>;
}
