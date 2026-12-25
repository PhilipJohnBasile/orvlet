import { orvletEngineLoadOptionsSchema } from "@orvlet/shared/orvlet-engine-runtime";
import { advancedLoadInputError } from "./engineAdvancedLoadModel.js";
/** Maximum memory for an Orvlet Engine load (row 2483, specs/orvlet-engine-memory-budget-row2483.md): fits the context to the typed limit. */
import { fitContextToMemoryBudget, kvCacheBytesPerToken, ORVLET_ENGINE_OVERHEAD_BYTES } from "@orvlet/shared/local-model-fit";
import type { OrvletEngineModel } from "@orvlet/shared/orvlet-engine";
import { engineLoadRequest, installedDraftDeclaration, type EngineLoadChoices } from "./engineRuntimeShared.js";

const GIB = 1024 ** 3;

/** What Load sends, with the context fitted to the Maximum memory choice; `refusal` when even a short context does not fit. Pure. */
export function engineLoadRequestWithBudget(
  model: OrvletEngineModel,
  choices: EngineLoadChoices,
  models: readonly OrvletEngineModel[] = [],
): ReturnType<typeof engineLoadRequest> & { refusal?: string } {
  const selectedDraft = models.find((entry) => entry.id === choices.draftModel);
  const declared = installedDraftDeclaration(selectedDraft);
  const assistant = declared?.selectionField === "mtpAssistant";
  const normalized = assistant ? { ...choices, draftModel: "", mtpExplicit: true, mtpDepth: choices.mtpDepth ?? 1 } : choices;
  const request = engineLoadRequest(model, normalized, models);
  if (declared) {
    const mlx = (format: string) => format === "mlx" || format === "safetensors";
    if (!selectedDraft || selectedDraft.id === model.id || !mlx(model.format) || !mlx(selectedDraft.format)) {
      return { ...request, refusal: "This draft package needs a different local MLX target." };
    }
    if (choices.kvBits !== 16 || choices.kvCacheMode || choices.kvKeyBits !== undefined ||
        choices.kvValueBits !== undefined || choices.kvValueMode || choices.pagedKVCache ||
        (choices.parallel ?? 1) > 1 || (choices.weightBits ?? 16) !== 16 ||
        choices.selfSpeculation || (!assistant && choices.mtpDepth !== undefined)) {
      return { ...request, refusal: "This draft package needs the default 16-bit cache, one request at a time and stored weight precision. Turn off conflicting speculation or cache options." };
    }
    if (assistant) request.options = { ...request.options, mtpAssistant: selectedDraft.id };
  }
  if (model.format === "gguf" && choices.kvValueMode === "turbo-quant") {
    return { ...request, refusal: "TurboQuant values require an MLX load. Select affine values for GGUF." };
  }
  const inputError = advancedLoadInputError(choices, model.format === "gguf");
  if (inputError) return { ...request, refusal: inputError };
  const checked = orvletEngineLoadOptionsSchema.safeParse(request.options);
  if (!checked.success) return { ...request, refusal: checked.error.issues[0]?.message ?? "Check the load options." };
  const typed = choices.maxMemoryGiB?.trim();
  if (!typed) return request;
  const limit = Number(typed);
  if (!Number.isFinite(limit) || limit <= 0 || limit > 4096) return { ...request, refusal: "Maximum memory must be a number of GB greater than 0." };
  const perToken16 = model.kvBytesPerToken
    ?? kvCacheBytesPerToken({ ...(model.layers ? { layers: model.layers } : {}), ...(model.kvHeads ? { kvHeads: model.kvHeads } : {}), ...(model.headSize ? { keyLength: model.headSize } : {}) });
  const explicitKV = choices.kvKeyBits !== undefined || choices.kvValueBits !== undefined || choices.kvValueMode !== undefined;
  const kvBits = model.format === "gguf" || explicitKV ? 16 : choices.kvBits;
  const fit = fitContextToMemoryBudget({
    budgetBytes: limit * GIB,
    weightsBytes: model.sizeBytes + (selectedDraft && (request.options.draftModel || request.options.mtpAssistant) ? selectedDraft.sizeBytes : 0),
    ...(perToken16 ? { kvCacheBytesPerToken: (perToken16 * kvBits) / 16 } : {}),
    overheadBytes: ORVLET_ENGINE_OVERHEAD_BYTES,
    ...(request.contextTokens ?? model.contextTokens ? { maxContextTokens: request.contextTokens ?? model.contextTokens! } : {}),
  });
  if (!fit.ok) return { ...request, refusal: `${fit.reason} Raise the limit or choose a smaller model.` };
  if (fit.contextTokens === undefined) return { ...request, note: request.note ?? `This model's KV cache size is unknown, so the context was not fitted to the ${limit} GB limit; weights and overhead fit.` };
  const note = fit.limitedBy === "budget" ? `Context fitted to ${fit.contextTokens.toLocaleString("en-US")} tokens by the ${limit} GB limit (about ${(fit.requiredBytes / GIB).toFixed(2)} GB).` : request.note;
  return { ...request, contextTokens: fit.contextTokens, ...(note ? { note } : {}) };
}
