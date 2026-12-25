// Magic keywords in the composer (specs/magic-keywords.md): which keywords the draft contains, the
// chip text for each, and the submission with their effect applied. Pure functions; only the model
// selection of a submission ever changes (mode and plan are copied unchanged).
import {
  applyMagicKeywordEffect,
  combineMagicKeywordEffects,
  describeReasoningLevel,
  findMagicKeywords,
  type MagicKeyword,
  type MagicKeywordModelInfo,
} from "@orvlet/shared/magic-keywords";
import { formatModelDisplayName } from "@orvlet/shared";
import type { ModelSelectionView } from "@orvlet/services";
import type { ComposerSubmissionConfig } from "@/v4/composer/composerSubmissionConfig.js";

export interface MagicKeywordChip {
  keywordId: string;
  word: string;
  /** "High reasoning · Local/small-model" */
  effect: string;
  /** Why part of the effect will not apply, if it will not. */
  note?: string;
}

export function magicKeywordModelInfos(view: ModelSelectionView | null | undefined): MagicKeywordModelInfo[] {
  if (!view) return [];
  return view.providers.flatMap((provider) =>
    provider.models.map((model) => {
      const config = model.config as {
        enabled?: boolean;
        optionSpecs?: { reasoningLevel?: { values?: readonly string[] } | null } | null;
      };
      const values = config.optionSpecs?.reasoningLevel?.values;
      return {
        providerId: String(provider.providerId),
        modelId: String(model.modelId),
        enabled: config.enabled !== false,
        reasoningLevels: Array.isArray(values) ? values : [],
      };
    }),
  );
}

function modelLabel(providerId: string, modelId: string): string {
  return `${providerId}/${formatModelDisplayName(modelId)}`;
}

/** Keywords in the draft that are not ignored; a message starting with a / command has none. */
export function activeMagicKeywords(
  text: string,
  keywords: readonly MagicKeyword[] | undefined,
  ignoredIds: ReadonlySet<string>,
): MagicKeyword[] {
  if (!keywords?.length || text.trimStart().startsWith("/")) return [];
  return findMagicKeywords(text, keywords).filter((keyword) => !ignoredIds.has(keyword.id));
}

export function buildMagicKeywordChips(
  matches: readonly MagicKeyword[],
  models: readonly MagicKeywordModelInfo[],
  selection: ComposerSubmissionConfig["modelSelection"] | undefined,
): MagicKeywordChip[] {
  const effect = combineMagicKeywordEffects(matches);
  const skipped = selection ? applyMagicKeywordEffect(selection, effect, models).skipped : [];
  return matches.map((keyword) => {
    const parts: string[] = [];
    if (keyword.reasoningLevel) parts.push(describeReasoningLevel(keyword.reasoningLevel));
    if (keyword.model) parts.push(modelLabel(keyword.model.providerId, keyword.model.modelId));
    if (keyword.instruction) {
      const short = keyword.instruction.length > 60 ? `${keyword.instruction.slice(0, 59)}…` : keyword.instruction;
      parts.push(`adds “${short}”`);
    }
    const notes = skipped
      .filter((skip) => skip.keywordId === keyword.id)
      .map((skip) =>
        skip.field === "model"
          ? `${keyword.model ? modelLabel(keyword.model.providerId, keyword.model.modelId) : "The model"} is not configured`
          : `${describeReasoningLevel(keyword.reasoningLevel ?? "")} is not offered by ${formatModelDisplayName(skip.modelId)}`,
      );
    return {
      keywordId: keyword.id,
      word: keyword.word,
      effect: parts.join(" · "),
      ...(notes.length > 0 ? { note: notes.join("; ") } : {}),
    };
  });
}

/** The submission with the keywords' model and reasoning applied; everything else unchanged. */
export function applyMagicKeywordsToSubmission(
  submission: ComposerSubmissionConfig,
  matches: readonly MagicKeyword[],
  models: readonly MagicKeywordModelInfo[],
): ComposerSubmissionConfig {
  if (matches.length === 0 || !submission.modelSelection) return submission;
  const { selection, applied } = applyMagicKeywordEffect(
    submission.modelSelection,
    combineMagicKeywordEffects(matches),
    models,
  );
  const level = selection.options?.reasoningLevel;
  if (!applied || !level) return submission;
  return Object.freeze({
    mode: submission.mode,
    planEnabled: submission.planEnabled,
    modelSelection: Object.freeze({
      providerId: selection.providerId,
      modelId: selection.modelId,
      options: Object.freeze({ reasoningLevel: level }),
    }),
  });
}
