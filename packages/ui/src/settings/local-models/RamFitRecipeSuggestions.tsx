import type { OrvletEngineModel } from "@orvlet/shared";
import type { OrvletEnginePreset } from "@orvlet/shared/orvlet-engine-runtime";
import { Button } from "@/components/ui/button.js";
import { ramFitRecipe } from "./ramFitRecipe.js";

export function RamFitRecipeSuggestions({
  models,
  memoryTotalBytes,
  disabled,
  onReview,
}: {
  models: readonly OrvletEngineModel[] | null;
  memoryTotalBytes?: number;
  disabled: boolean;
  onReview: (preset: OrvletEnginePreset) => void;
}) {
  const recipe = ramFitRecipe(models ?? [], memoryTotalBytes);
  return (
    <section
      className="space-y-2 border-t border-border pt-3"
      aria-label="RAM-fit recipe"
    >
      <h3 className="text-ui-lg font-medium text-foreground">RAM-fit recipe</h3>
      {recipe ? (
        <>
          <p className="max-w-[70ch] text-ui-sm tabular-nums text-foreground-subtle">
            {recipe.ramTierGB} GB RAM tier · <span className="font-mono">{recipe.model.id}</span>
            {recipe.model.quantization ? ` · ${recipe.model.quantization}` : ""} ·{" "}
            {recipe.preset.contextTokens} context · 16-bit KV cache
          </p>
          <p className="max-w-[70ch] text-ui-xs text-foreground-subtle">{recipe.fit.explanation}</p>
          <p className="max-w-[70ch] text-ui-xs text-foreground-subtle">
            Largest reported installed weights with a comfortable fit at this context. Quality and
            speed have not been measured. Review the draft before saving; changed settings need a
            new fit estimate.
          </p>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={disabled}
            onClick={() => onReview(recipe.preset)}
          >
            Review RAM-fit recipe
          </Button>
        </>
      ) : (
        <p className="max-w-[70ch] text-ui-sm text-foreground-subtle">
          {models === null
            ? "List the models on this Mac to get a recipe."
            : !memoryTotalBytes || !Number.isFinite(memoryTotalBytes) || memoryTotalBytes <= 0
              ? "This Mac's memory is unavailable, so no recipe can be recommended."
              : "No installed chat model has a known comfortable fit at a 4K context."}
        </p>
      )}
    </section>
  );
}
