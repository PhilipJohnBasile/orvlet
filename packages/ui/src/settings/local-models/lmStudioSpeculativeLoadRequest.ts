import type { LmStudioSpeculativeLoadOptions } from "@orvlet/shared/lmStudioSpeculativeLoad";

export type LmStudioSpeculativeLoadIntent = {
  readonly baseUrl: string;
  readonly model: string;
  readonly speculative: LmStudioSpeculativeLoadOptions;
};

export function buildLmStudioSpeculativeLoadIntent(input: {
  readonly baseUrl: string;
  readonly model: string;
  readonly mode: "choose" | "mtp" | "simple";
  readonly draftModel: string;
  readonly modelOptions: readonly string[];
  readonly maxTokens: string;
  readonly minTokens: string;
  readonly minContinueProbability: string;
}): { readonly ok: true; readonly request: LmStudioSpeculativeLoadIntent } | { readonly ok: false; readonly error: string } {
  const { mode, draftModel } = input;
  if (mode === "choose") return { ok: false, error: "Choose Draft MTP or Draft Simple." };
  if (mode === "simple" && (!draftModel || !input.modelOptions.includes(draftModel))) {
    return { ok: false, error: "Choose a draft model already listed by this LM Studio server." };
  }
  if (mode === "simple" && draftModel === input.model) {
    return { ok: false, error: "Choose a different model for Draft Simple." };
  }

  const maxTokens = optionalPositiveInteger(input.maxTokens, "Maximum draft tokens");
  const minTokens = optionalPositiveInteger(input.minTokens, "Minimum draft tokens");
  const minContinueProbability = optionalProbability(input.minContinueProbability);
  const error = [maxTokens, minTokens, minContinueProbability].find((value) => value.error)?.error;
  if (error) return { ok: false, error };
  if (maxTokens.value !== undefined && minTokens.value !== undefined && minTokens.value > maxTokens.value) {
    return { ok: false, error: "Minimum draft tokens cannot exceed maximum draft tokens." };
  }

  const settings = {
    ...(maxTokens.value === undefined ? {} : { maxTokens: maxTokens.value }),
    ...(minTokens.value === undefined ? {} : { minTokens: minTokens.value }),
    ...(minContinueProbability.value === undefined ? {} : { minContinueProbability: minContinueProbability.value }),
  };
  const speculative: LmStudioSpeculativeLoadOptions = mode === "simple"
    ? { mode: "simple", draftModel, ...settings }
    : { mode: "mtp", ...settings };

  return {
    ok: true,
    request: {
      baseUrl: input.baseUrl,
      model: input.model,
      speculative,
    },
  };
}

function optionalPositiveInteger(value: string, label: string): { value?: number; error?: string } {
  if (!value.trim()) return {};
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? { value: parsed } : { error: `${label} must be a positive whole number.` };
}

function optionalProbability(value: string): { value?: number; error?: string } {
  if (!value.trim()) return {};
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 1
    ? { value: parsed }
    : { error: "Minimum continue probability must be between 0 and 1." };
}
