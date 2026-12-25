/**
 * "Fits this Mac" badge (specs/provider-neutral-models.md, "Local models page"): green, yellow or
 * red from the model's reported size (plus a KV cache estimate when its shape is known) against
 * this Mac's physical memory. Without a reported size it says so and shows no color.
 */
import {
  estimateModelFit,
  ollamaDefaultContextTokens,
  type ModelFitInput,
  type ModelFitLevel,
} from "@orvlet/shared";

const LABELS: Record<ModelFitLevel, string> = {
  fits: "Fits this Mac",
  tight: "Tight fit",
  "too-large": "Too large for this Mac",
  unknown: "Fit unknown",
};

const TEXT_CLASSES: Record<ModelFitLevel, string> = {
  fits: "text-success",
  tight: "text-warning",
  "too-large": "text-destructive",
  unknown: "text-foreground-subtlest",
};

export function ModelFitBadge({ fit }: { fit: ModelFitInput }) {
  const estimate = estimateModelFit(fit);
  return (
    <span
      className={`inline-flex shrink-0 items-center text-ui-sm font-medium ${TEXT_CLASSES[estimate.level]}`}
      title={estimate.explanation}
      aria-label={`${LABELS[estimate.level]}. ${estimate.explanation}`}
      data-testid="model-fit-badge"
      data-fit={estimate.level}
    >
      {LABELS[estimate.level]}
    </span>
  );
}

/** Fit input from a discovered or listed model; `loadedBytes` only when the runtime measured it. */
export function modelFitInput(
  model: {
    readonly loaded?: boolean;
    readonly memoryBytes?: number;
    readonly sizeBytes?: number;
    readonly modelMemoryBytes?: number;
    readonly kvCacheBytesPerToken?: number;
    readonly contextWindow?: number;
    readonly defaultServingContext?: { readonly tokens?: number; readonly runtimeVersion?: string };
  },
  totalMemoryBytes: number | undefined,
): ModelFitInput {
  const loadedBytes = model.loaded ? (model.memoryBytes ?? model.modelMemoryBytes) : undefined;
  const weightsBytes = model.sizeBytes ?? (model.loaded ? undefined : model.modelMemoryBytes);
  const context = fitContext(model, totalMemoryBytes);
  return {
    ...(loadedBytes !== undefined ? { loadedBytes } : {}),
    ...(weightsBytes !== undefined ? { weightsBytes } : {}),
    ...(model.kvCacheBytesPerToken !== undefined ? { kvCacheBytesPerToken: model.kvCacheBytesPerToken } : {}),
    ...(context.tokens !== undefined ? { contextTokens: context.tokens } : {}),
    ...(context.note ? { contextNote: context.note } : {}),
    ...(totalMemoryBytes !== undefined ? { totalMemoryBytes } : {}),
  };
}

/**
 * The context the KV cache estimate assumes. An unloaded Ollama model without its own num_ctx is
 * served with Ollama's default context, not its trained maximum (`contextWindow` then).
 */
function fitContext(
  model: {
    readonly contextWindow?: number;
    readonly defaultServingContext?: { readonly tokens?: number; readonly runtimeVersion?: string };
  },
  totalMemoryBytes: number | undefined,
): { readonly tokens?: number; readonly note?: string } {
  const serverDefault = model.defaultServingContext;
  if (!serverDefault) return { tokens: model.contextWindow };
  const measured = serverDefault.tokens;
  const assumed =
    measured ??
    ollamaDefaultContextTokens({
      ...(serverDefault.runtimeVersion !== undefined ? { version: serverDefault.runtimeVersion } : {}),
      ...(totalMemoryBytes !== undefined ? { totalMemoryBytes } : {}),
    });
  const tokens = model.contextWindow !== undefined ? Math.min(assumed, model.contextWindow) : assumed;
  return {
    tokens,
    note:
      measured !== undefined
        ? "Ollama's default context on this server, as a loaded model shows; the model sets no num_ctx"
        : "Ollama's documented default context for this Mac, since the model sets no num_ctx; OLLAMA_CONTEXT_LENGTH changes it",
  };
}
